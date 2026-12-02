import forge from 'node-forge';

const AIRTEL_BASE_URL = 'https://openapi.airtel.africa';
const STATUS_CHECK_DELAY_MS = 3 * 60 * 1000;
const STATUS_RECHECK_DELAY_MS = 5 * 60 * 1000;
const MIN_DONATION_AMOUNT = 1000;
const MAX_DONATION_AMOUNT = 50000000;

function jsonResponse(body, status = 200, headers = {}) {
  const responseHeaders = new Headers(headers);
  responseHeaders.set('Content-Type', 'application/json; charset=utf-8');
  responseHeaders.set('Cache-Control', 'no-store');
  return new Response(JSON.stringify(body), { status, headers: responseHeaders });
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

async function readProviderJson(response) {
  const text = await response.text();
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Airtel returned invalid JSON (HTTP ${response.status}).`);
  }
}

function normalizePhone(value) {
  let digits = String(value || '').replace(/\D/g, '');
  if (digits.startsWith('256')) digits = digits.slice(3);
  if (digits.startsWith('0')) digits = digits.slice(1);
  return /^7\d{8}$/.test(digits) ? digits : null;
}

function validEmail(value) {
  if (!value) return null;
  const email = String(value).trim().toLowerCase();
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : false;
}

function toBinary(bytes) {
  return String.fromCharCode(...bytes);
}

function toBase64(bytes) {
  return forge.util.encode64(toBinary(bytes));
}

export function createAirtelSignature(payload, publicKeyValue) {
  const publicKeyPem = publicKeyValue.includes('-----BEGIN')
    ? publicKeyValue
    : `-----BEGIN PUBLIC KEY-----\n${publicKeyValue.replace(/\s/g, '').match(/.{1,64}/g).join('\n')}\n-----END PUBLIC KEY-----`;
  const publicKey = forge.pki.publicKeyFromPem(publicKeyPem);
  const aesKey = crypto.getRandomValues(new Uint8Array(32));
  const iv = crypto.getRandomValues(new Uint8Array(16));
  const keyBinary = toBinary(aesKey);
  const ivBinary = toBinary(iv);
  const cipher = forge.cipher.createCipher('AES-CBC', keyBinary);

  cipher.start({ iv: ivBinary });
  cipher.update(forge.util.createBuffer(JSON.stringify(payload), 'utf8'));
  if (!cipher.finish()) throw new Error('Unable to encrypt the Airtel payment request.');

  const encryptedKeyAndIv = publicKey.encrypt(
    `${toBase64(aesKey)}:${toBase64(iv)}`,
    'RSAES-PKCS1-V1_5'
  );
  return {
    signature: forge.util.encode64(cipher.output.getBytes()),
    key: forge.util.encode64(encryptedKeyAndIv)
  };
}

async function fingerprint(secret, value) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const digest = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function getAirtelToken(env, fetchImpl) {
  const response = await fetchImpl(`${AIRTEL_BASE_URL}/auth/oauth2/token`, {
    method: 'POST',
    headers: { Accept: '*/*', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: env.AIRTEL_CLIENT_ID,
      client_secret: env.AIRTEL_CLIENT_SECRET,
      grant_type: 'client_credentials'
    })
  });
  const data = await readProviderJson(response);
  if (!response.ok || !data?.access_token) {
    throw new Error(`Airtel authorization failed (HTTP ${response.status}).`);
  }
  return data.access_token;
}

async function getAirtelPublicKey(token, fetchImpl) {
  const response = await fetchImpl(`${AIRTEL_BASE_URL}/v1/rsa/encryption-keys`, {
    headers: {
      Accept: '*/*',
      Authorization: `Bearer ${token}`,
      'X-Country': 'UG',
      'X-Currency': 'UGX'
    }
  });
  const data = await readProviderJson(response);
  if (!response.ok || data?.status?.success === false || !data?.data?.key) {
    throw new Error(`Airtel encryption key request failed (HTTP ${response.status}).`);
  }
  return data.data.key;
}

async function countRecentAttempts(env, phoneHash, ipHash) {
  const { results = [] } = await env.DB.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN phone_hash = ? THEN 1 ELSE 0 END), 0) AS phone_count,
      COALESCE(SUM(CASE WHEN ip_hash = ? THEN 1 ELSE 0 END), 0) AS ip_count
    FROM airtel_payment_transactions
    WHERE created_at >= datetime('now', '-1 hour')
  `).bind(phoneHash, ipHash).all();
  return results[0] || { phone_count: 0, ip_count: 0 };
}

async function findByIdempotencyKey(env, key) {
  const { results = [] } = await env.DB.prepare(
    'SELECT id, status, submitted_at_ms FROM airtel_payment_transactions WHERE idempotency_key = ? LIMIT 1'
  ).bind(key).all();
  return results[0] || null;
}

function publicPaymentState(row) {
  if (row.status === 'successful') {
    return { reference: row.id, status: 'successful', message: 'Airtel confirmed your donation.' };
  }
  if (row.status === 'failed') {
    return { reference: row.id, status: 'failed', message: 'Airtel did not complete this payment.' };
  }
  const submittedAt = Number(row.submitted_at_ms || Date.now());
  const retryAfterSeconds = Math.max(
    0,
    Math.ceil((submittedAt + STATUS_CHECK_DELAY_MS - Date.now()) / 1000)
  );
  return {
    reference: row.id,
    status: 'pending',
    retryAfterSeconds,
    message: retryAfterSeconds
      ? 'Approve the Airtel prompt on your phone. You can check the result after three minutes.'
      : 'Approve the Airtel prompt on your phone, then check the payment status.'
  };
}

async function updatePaymentAndDonation(env, id, status, providerStatus = null, submittedAtMs = null) {
  const note = `Airtel payment reference: ${id}`;
  await env.DB.batch([
    env.DB.prepare(`
      UPDATE airtel_payment_transactions
      SET status = ?, provider_status = ?, submitted_at_ms = COALESCE(?, submitted_at_ms),
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status IN ('initiating', 'pending')
    `).bind(status, providerStatus, submittedAtMs, id),
    env.DB.prepare(`
      INSERT INTO donations (
        donor_name, donor_email, amount, method, status, notes, currency, donation_type, donation_date
      )
      SELECT donor_name, donor_email, amount, 'mobile_money',
        CASE WHEN status = 'successful' THEN 'Received' ELSE 'Pending' END,
        ?, 'UGX', donation_type, CURRENT_TIMESTAMP
      FROM airtel_payment_transactions
      WHERE id = ? AND donation_id IS NULL AND status IN ('pending', 'successful')
    `).bind(note, id),
    env.DB.prepare(`
      UPDATE airtel_payment_transactions
      SET donation_id = (
        SELECT id FROM donations WHERE notes = ? ORDER BY id DESC LIMIT 1
      ), updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND donation_id IS NULL
    `).bind(note, id),
    env.DB.prepare(`
      UPDATE donations
      SET status = CASE
        WHEN (SELECT status FROM airtel_payment_transactions WHERE id = ?) = 'successful' THEN 'Received'
        WHEN (SELECT status FROM airtel_payment_transactions WHERE id = ?) = 'failed' THEN 'Declined'
        ELSE 'Pending'
      END, updated_at = CURRENT_TIMESTAMP
      WHERE id = (SELECT donation_id FROM airtel_payment_transactions WHERE id = ?)
    `).bind(id, id, id),
    env.DB.prepare(`
      UPDATE airtel_payment_transactions
      SET donor_name = NULL, donor_email = NULL, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND (donation_id IS NOT NULL OR status = 'failed')
    `).bind(id)
  ]);
}

function mapProviderStatus(providerStatus) {
  if (providerStatus === 'TS') return 'successful';
  if (['TF', 'TE'].includes(providerStatus)) return 'failed';
  return 'pending';
}

async function startPayment(request, env, fetchImpl, encryptPayload) {
  if (!env.AIRTEL_CLIENT_ID || !env.AIRTEL_CLIENT_SECRET || !env.JWT_SECRET) {
    return jsonResponse({ message: 'Airtel payments are not configured yet.' }, 503);
  }

  const body = await readJson(request);
  const amount = Number(body?.amount);
  const phone = normalizePhone(body?.phone);
  const donorName = typeof body?.name === 'string' ? body.name.trim().slice(0, 100) : '';
  const donorEmail = validEmail(body?.email);
  const donationType = body?.donationType === 'monthly' ? 'monthly' : 'one-time';
  const idempotencyKey = request.headers.get('Idempotency-Key') || '';

  if (!Number.isSafeInteger(amount) || amount < MIN_DONATION_AMOUNT || amount > MAX_DONATION_AMOUNT) {
    return jsonResponse({ message: 'Enter a donation amount between UGX 1,000 and UGX 50,000,000.' }, 400);
  }
  if (!phone) return jsonResponse({ message: 'Enter a valid Uganda Airtel Money phone number.' }, 400);
  if (donorEmail === false) return jsonResponse({ message: 'Enter a valid email address or leave it blank.' }, 400);
  if (typeof body?.name === 'string' && body.name.trim().length > 100) {
    return jsonResponse({ message: 'Name must be 100 characters or fewer.' }, 400);
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) {
    return jsonResponse({ message: 'Payment request is missing a valid idempotency key. Please try again.' }, 400);
  }

  try {
    const existing = await findByIdempotencyKey(env, idempotencyKey);
    if (existing) return jsonResponse(publicPaymentState(existing), existing.status === 'failed' ? 409 : 202);

    const clientIp = request.headers.get('cf-connecting-ip') || '';
    if (!clientIp) return jsonResponse({ message: 'Unable to verify this payment request. Please try again.' }, 400);
    const [phoneHash, ipHash] = await Promise.all([
      fingerprint(env.AIRTEL_CLIENT_SECRET, phone),
      fingerprint(env.AIRTEL_CLIENT_SECRET, clientIp)
    ]);
    const attempts = await countRecentAttempts(env, phoneHash, ipHash);
    if (Number(attempts.phone_count) >= 3 || Number(attempts.ip_count) >= 8) {
      return jsonResponse(
        { message: 'Too many payment prompts were requested. Please wait an hour before trying again.' },
        429,
        { 'Retry-After': '3600' }
      );
    }

    const id = crypto.randomUUID();
    await env.DB.prepare(`
      INSERT INTO airtel_payment_transactions (
        id, idempotency_key, donor_name, donor_email, amount, donation_type,
        phone_hash, ip_hash, status, submitted_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'initiating', ?)
    `).bind(
      id,
      idempotencyKey,
      donorName || 'Anonymous supporter',
      donorEmail || null,
      amount,
      donationType,
      phoneHash,
      ipHash,
      Date.now()
    ).run();

    let paymentRequestSent = false;
    try {
      const token = await getAirtelToken(env, fetchImpl);
      const publicKey = await getAirtelPublicKey(token, fetchImpl);
      const payload = {
        reference: `KCH donation ${id}`,
        subscriber: { country: 'UG', currency: 'UGX', msisdn: phone },
        transaction: {
          amount,
          country: 'UG',
          currency: 'UGX',
          id
        }
      };
      const encrypted = encryptPayload(payload, publicKey);
      paymentRequestSent = true;
      const response = await fetchImpl(`${AIRTEL_BASE_URL}/merchant/v2/payments/`, {
        method: 'POST',
        headers: {
          Accept: '*/*',
          'Content-Type': 'application/json',
          'X-Country': 'UG',
          'X-Currency': 'UGX',
          Authorization: `Bearer ${token}`,
          'x-signature': encrypted.signature,
          'x-key': encrypted.key
        },
        body: JSON.stringify(payload)
      });
      const data = await readProviderJson(response);
      if (!response.ok || data?.status?.success === false) {
        await updatePaymentAndDonation(env, id, 'failed', String(response.status));
        return jsonResponse(
          { message: 'Airtel could not start this payment. Check the phone number and try again.' },
          502
        );
      }

      const submittedAtMs = Date.now();
      await updatePaymentAndDonation(env, id, 'pending', 'REQUESTED', submittedAtMs);
      return jsonResponse(publicPaymentState({
        id,
        status: 'pending',
        submitted_at_ms: submittedAtMs
      }), 202);
    } catch (error) {
      console.error('Airtel payment initiation failed:', error.message);
      if (paymentRequestSent) {
        const submittedAtMs = Date.now();
        await updatePaymentAndDonation(env, id, 'pending', 'UNKNOWN', submittedAtMs);
        return jsonResponse({
          reference: id,
          status: 'pending',
          retryAfterSeconds: Math.ceil(STATUS_CHECK_DELAY_MS / 1000),
          message: 'Airtel’s response was unclear. Do not start another payment; check this request after three minutes.'
        }, 202);
      }
      await updatePaymentAndDonation(env, id, 'failed', 'NOT_SUBMITTED');
      return jsonResponse({ message: 'Airtel could not prepare this payment. Please try again later.' }, 502);
    }
  } catch (error) {
    console.error('Airtel payment setup failed:', error.message);
    return jsonResponse({ message: 'Unable to start an Airtel payment right now.' }, 503);
  }
}

async function checkPaymentStatus(id, env, fetchImpl) {
  let payment;
  try {
    const { results = [] } = await env.DB.prepare(`
      SELECT id, status, submitted_at_ms
      FROM airtel_payment_transactions
      WHERE id = ?
      LIMIT 1
    `).bind(id).all();
    payment = results[0];
  } catch (error) {
    console.error('Airtel payment record lookup failed:', error.message);
    return jsonResponse({ message: 'Airtel payment records are not available right now.' }, 503);
  }
  if (!payment) return jsonResponse({ message: 'Payment reference not found.' }, 404);
  if (payment.status === 'successful' || payment.status === 'failed') {
    return jsonResponse(publicPaymentState(payment));
  }

  const state = publicPaymentState(payment);
  if (state.retryAfterSeconds > 0) return jsonResponse(state);
  if (!env.AIRTEL_CLIENT_ID || !env.AIRTEL_CLIENT_SECRET) {
    return jsonResponse({ message: 'Airtel payment status is not configured.' }, 503);
  }

  try {
    const token = await getAirtelToken(env, fetchImpl);
    const response = await fetchImpl(
      `${AIRTEL_BASE_URL}/standard/v1/payments/${encodeURIComponent(id)}`,
      {
        headers: {
          Accept: '*/*',
          'X-Country': 'UG',
          'X-Currency': 'UGX',
          Authorization: `Bearer ${token}`
        }
      }
    );
    const data = await readProviderJson(response);
    if (!response.ok) {
      console.error('Airtel status request failed:', response.status);
      return jsonResponse({ message: 'Airtel could not confirm the payment status. Please try again.' }, 502);
    }

    const providerStatus = data?.data?.transaction?.status;
    const status = mapProviderStatus(providerStatus);
    await updatePaymentAndDonation(env, id, status, providerStatus || 'UNKNOWN');
    const updated = { id, status, submitted_at_ms: payment.submitted_at_ms };
    return jsonResponse(publicPaymentState(updated));
  } catch (error) {
    console.error('Airtel payment status check failed:', error.message);
    return jsonResponse({ message: 'Airtel could not confirm the payment status. Please try again.' }, 502);
  }
}

export async function syncPendingAirtelPayments(env, fetchImpl = fetch) {
  if (!env.DB || !env.AIRTEL_CLIENT_ID || !env.AIRTEL_CLIENT_SECRET) return;

  let pendingPayments;
  try {
    const { results = [] } = await env.DB.prepare(`
      SELECT id
      FROM airtel_payment_transactions
      WHERE status = 'pending'
        AND submitted_at_ms <= ?
        AND (last_status_check_ms IS NULL OR last_status_check_ms <= ?)
      ORDER BY COALESCE(last_status_check_ms, 0) ASC, submitted_at_ms ASC
      LIMIT 20
    `).bind(
      Date.now() - STATUS_CHECK_DELAY_MS,
      Date.now() - STATUS_RECHECK_DELAY_MS
    ).all();
    pendingPayments = results;
  } catch (error) {
    console.error('Airtel scheduled payment lookup failed:', error.message);
    return;
  }
  if (!pendingPayments.length) return;

  try {
    const token = await getAirtelToken(env, fetchImpl);
    for (const payment of pendingPayments) {
      try {
        const checkedAt = Date.now();
        await env.DB.prepare(`
          UPDATE airtel_payment_transactions
          SET last_status_check_ms = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND status = 'pending'
        `).bind(checkedAt, payment.id).run();
        const response = await fetchImpl(
          `${AIRTEL_BASE_URL}/standard/v1/payments/${encodeURIComponent(payment.id)}`,
          {
            headers: {
              Accept: '*/*',
              'X-Country': 'UG',
              'X-Currency': 'UGX',
              Authorization: `Bearer ${token}`
            }
          }
        );
        const data = await readProviderJson(response);
        if (!response.ok) {
          console.error('Airtel scheduled status request failed:', response.status);
          continue;
        }

        const providerStatus = data?.data?.transaction?.status;
        const status = mapProviderStatus(providerStatus);
        await updatePaymentAndDonation(env, payment.id, status, providerStatus || 'UNKNOWN');
      } catch (error) {
        console.error('Airtel scheduled status check failed:', error.message);
      }
    }
  } catch (error) {
    console.error('Airtel scheduled authorization failed:', error.message);
  }
}

export function createAirtelPaymentHandler({ fetchImpl = fetch, encryptPayload = createAirtelSignature } = {}) {
  return async function handleAirtelPaymentRequest(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === '/api/payments/airtel/config') {
      if (request.method !== 'GET') return jsonResponse({ message: 'Method not allowed' }, 405);
      let configured = Boolean(env.AIRTEL_CLIENT_ID && env.AIRTEL_CLIENT_SECRET && env.JWT_SECRET && env.DB);
      if (configured) {
        try {
          await env.DB.prepare('SELECT 1 FROM airtel_payment_transactions LIMIT 1').all();
        } catch {
          configured = false;
        }
      }
      return jsonResponse({
        available: configured,
        currency: 'UGX',
        message: configured ? null : 'Airtel payments are not configured yet.'
      });
    }
    if (pathname === '/api/payments/airtel/start') {
      if (request.method !== 'POST') return jsonResponse({ message: 'Method not allowed' }, 405);
      return startPayment(request, env, fetchImpl, encryptPayload);
    }
    const statusMatch = pathname.match(/^\/api\/payments\/airtel\/status\/([0-9a-f-]{36})$/i);
    if (statusMatch) {
      if (request.method !== 'GET') return jsonResponse({ message: 'Method not allowed' }, 405);
      return checkPaymentStatus(statusMatch[1], env, fetchImpl);
    }
    return null;
  };
}
