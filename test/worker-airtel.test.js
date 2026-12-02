const test = require('node:test');
const assert = require('node:assert/strict');
const forge = require('node-forge');
const { webcrypto } = require('node:crypto');
globalThis.crypto ||= webcrypto;

async function loadAirtelHandler(options = {}) {
  const { createAirtelPaymentHandler } = await import('../worker-airtel.mjs');
  return createAirtelPaymentHandler(options);
}

async function loadAirtelSync() {
  const { syncPendingAirtelPayments } = await import('../worker-airtel.mjs');
  return syncPendingAirtelPayments;
}

function createDatabase() {
  const state = { transactions: new Map(), donations: [] };
  let nextDonationId = 1;

  function applyBatchStatement(statement) {
    const sql = statement.sql;
    const values = statement.values;
    if (sql.includes('UPDATE airtel_payment_transactions') && sql.includes('SET status = ?')) {
      const transaction = state.transactions.get(values[3]);
      if (transaction && ['initiating', 'pending'].includes(transaction.status)) {
        transaction.status = values[0];
        transaction.provider_status = values[1];
        if (values[2] != null) transaction.submitted_at_ms = values[2];
      }
      return;
    }
    if (sql.includes('INSERT INTO donations')) {
      const transaction = state.transactions.get(values[1]);
      if (transaction && !transaction.donation_id &&
          ['pending', 'successful'].includes(transaction.status)) {
        const donation = {
          id: nextDonationId++,
          donor_name: transaction.donor_name,
          donor_email: transaction.donor_email,
          amount: transaction.amount,
          status: transaction.status === 'successful' ? 'Received' : 'Pending',
          notes: values[0]
        };
        state.donations.push(donation);
      }
      return;
    }
    if (sql.includes('SET donation_id =')) {
      const note = values[0];
      const id = values[1];
      const transaction = state.transactions.get(id);
      if (transaction && !transaction.donation_id) {
        const donation = state.donations.find(item => item.notes === note);
        if (donation) transaction.donation_id = donation.id;
      }
      return;
    }
    if (sql.includes('SET donor_name = NULL')) {
      const transaction = state.transactions.get(values[0]);
      if (transaction && (transaction.donation_id || transaction.status === 'failed')) {
        transaction.donor_name = null;
        transaction.donor_email = null;
      }
      return;
    }
    if (sql.includes('UPDATE donations')) {
      const [idForStatus, idForFailure, idForDonation] = values;
      const transaction = state.transactions.get(idForStatus);
      const donation = state.donations.find(item => item.id === transaction?.donation_id);
      if (donation) {
        const finalState = state.transactions.get(idForFailure)?.status;
        donation.status = finalState === 'successful'
          ? 'Received'
          : finalState === 'failed'
            ? 'Declined'
            : 'Pending';
      }
      return;
    }
    throw new Error(`Unexpected batch statement: ${sql}`);
  }

  return {
    state,
    prepare(sql) {
      return {
        sql,
        values: [],
        bind(...values) {
          const statement = { sql, values };
          return {
            ...statement,
            async all() {
              if (sql.includes('SELECT 1 FROM airtel_payment_transactions')) return { results: [] };
              if (sql.includes('SUM(CASE WHEN phone_hash')) {
                return { results: [{ phone_count: 0, ip_count: 0 }] };
              }
              if (sql.includes('WHERE idempotency_key =')) {
                const row = Array.from(state.transactions.values())
                  .find(item => item.idempotency_key === values[0]);
                return { results: row ? [row] : [] };
              }
              if (sql.includes("WHERE status = 'pending'")) {
                return {
                  results: Array.from(state.transactions.values())
                    .filter(item => item.status === 'pending' &&
                      item.submitted_at_ms <= values[0] &&
                      (item.last_status_check_ms == null || item.last_status_check_ms <= values[1]))
                    .sort((a, b) => (a.last_status_check_ms || 0) - (b.last_status_check_ms || 0))
                    .slice(0, 20)
                    .map(item => ({ id: item.id }))
                };
              }
              if (sql.includes('WHERE id = ?') && sql.includes('submitted_at_ms')) {
                const row = state.transactions.get(values[0]);
                return { results: row ? [row] : [] };
              }
              throw new Error(`Unexpected query: ${sql}`);
            },
            async run() {
              if (sql.includes('SET last_status_check_ms = ?')) {
                const transaction = state.transactions.get(values[1]);
                if (transaction && transaction.status === 'pending') {
                  transaction.last_status_check_ms = values[0];
                }
                return { success: true };
              }
              if (sql.includes('INSERT INTO airtel_payment_transactions')) {
                const [id, idempotency_key, donor_name, donor_email, amount, donation_type,
                  phone_hash, ip_hash, submitted_at_ms] = values;
                if (Array.from(state.transactions.values()).some(row => row.idempotency_key === idempotency_key)) {
                  throw new Error('UNIQUE constraint failed: airtel_payment_transactions.idempotency_key');
                }
                state.transactions.set(id, {
                  id, idempotency_key, donor_name, donor_email, amount, donation_type,
                  phone_hash, ip_hash, status: 'initiating', submitted_at_ms, donation_id: null
                });
                return { success: true };
              }
              throw new Error(`Unexpected command: ${sql}`);
            }
          };
        }
      };
    },
    async batch(statements) {
      statements.forEach(applyBatchStatement);
      return statements.map(() => ({ success: true }));
    }
  };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

function testEnvironment(database = createDatabase()) {
  return {
    DB: database,
    JWT_SECRET: 'test-jwt-secret',
    AIRTEL_CLIENT_ID: 'test-client-id',
    AIRTEL_CLIENT_SECRET: 'test-client-secret'
  };
}

function stubAirtelFetch(statusCode = 'TS') {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    if (String(url).endsWith('/auth/oauth2/token')) {
      return jsonResponse({ access_token: 'test-access-token' });
    }
    if (String(url).endsWith('/v1/rsa/encryption-keys')) {
      return jsonResponse({ data: { key: 'test-rsa-key' }, status: { success: true } });
    }
    if (String(url).endsWith('/merchant/v2/payments/')) {
      return jsonResponse({ status: { success: true }, data: { transaction: { status: 'SUCCESS' } } });
    }
    if (String(url).includes('/standard/v1/payments/')) {
      return jsonResponse({ data: { transaction: { status: statusCode } } });
    }
    throw new Error(`Unexpected Airtel URL: ${url}`);
  };
  return { calls, fetchImpl };
}

test('Airtel request encryption matches the documented AES-CBC and RSA PKCS#1 format', async () => {
  const { createAirtelSignature } = await import('../worker-airtel.mjs');
  const keys = forge.pki.rsa.generateKeyPair({ bits: 1024, e: 0x10001 });
  const payload = {
    reference: 'KCH test',
    subscriber: { country: 'UG', currency: 'UGX', msisdn: '712345678' },
    transaction: { amount: 25000, country: 'UG', currency: 'UGX', id: 'test-id' }
  };

  const encrypted = createAirtelSignature(payload, forge.pki.publicKeyToPem(keys.publicKey));
  const decryptedKeyAndIv = keys.privateKey.decrypt(
    forge.util.decode64(encrypted.key),
    'RSAES-PKCS1-V1_5'
  );
  const [keyBase64, ivBase64] = decryptedKeyAndIv.split(':');
  const decipher = forge.cipher.createDecipher('AES-CBC', forge.util.decode64(keyBase64));
  decipher.start({ iv: forge.util.decode64(ivBase64) });
  decipher.update(forge.util.createBuffer(forge.util.decode64(encrypted.signature)));

  assert.equal(decipher.finish(), true);
  assert.deepEqual(JSON.parse(decipher.output.toString('utf8')), payload);
});

test('Airtel checkout validates input before contacting the provider', async () => {
  const { calls, fetchImpl } = stubAirtelFetch();
  const handle = await loadAirtelHandler({ fetchImpl, encryptPayload: () => ({ signature: 's', key: 'k' }) });
  const response = await handle(new Request('https://kch.test/api/payments/airtel/start', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Idempotency-Key': '8b76a652-1be1-4ad0-9479-2f001e338bd4',
      'cf-connecting-ip': '192.0.2.1'
    },
    body: JSON.stringify({ amount: 500, phone: '+256700000000' })
  }), testEnvironment());

  assert.equal(response.status, 400);
  assert.equal(calls.length, 0);
  assert.match((await response.json()).message, /UGX 1,000/);
});

test('Airtel payment stays pending until its status API confirms success', async () => {
  const database = createDatabase();
  const { calls, fetchImpl } = stubAirtelFetch();
  const handle = await loadAirtelHandler({ fetchImpl, encryptPayload: () => ({ signature: 'signed', key: 'encrypted' }) });
  const startResponse = await handle(new Request('https://kch.test/api/payments/airtel/start', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Idempotency-Key': '8b76a652-1be1-4ad0-9479-2f001e338bd4',
      'cf-connecting-ip': '192.0.2.1'
    },
    body: JSON.stringify({
      amount: 25000,
      phone: '+256 712 345 678',
      name: 'Supporter',
      email: 'SUPPORTER@example.com',
      donationType: 'monthly'
    })
  }), testEnvironment(database));

  assert.equal(startResponse.status, 202);
  const started = await startResponse.json();
  assert.equal(started.status, 'pending');
  assert.equal(started.retryAfterSeconds, 180);
  assert.equal(database.state.donations[0].status, 'Pending');

  const paymentCall = calls.find(call => call.url.endsWith('/merchant/v2/payments/'));
  assert.ok(paymentCall);
  assert.equal(paymentCall.options.headers['x-signature'], 'signed');
  assert.equal(paymentCall.options.headers['x-key'], 'encrypted');
  assert.deepEqual(JSON.parse(paymentCall.options.body).subscriber, {
    country: 'UG',
    currency: 'UGX',
    msisdn: '712345678'
  });

  const transaction = database.state.transactions.get(started.reference);
  transaction.submitted_at_ms = Date.now() - 3 * 60 * 1000;
  const statusResponse = await handle(new Request(
    `https://kch.test/api/payments/airtel/status/${started.reference}`
  ), testEnvironment(database));

  assert.equal(statusResponse.status, 200);
  assert.equal((await statusResponse.json()).status, 'successful');
  assert.equal(database.state.transactions.get(started.reference).status, 'successful');
  assert.equal(database.state.donations[0].status, 'Received');
  assert.equal(database.state.transactions.get(started.reference).phone, undefined);
});

test('Airtel status checks respect the three-minute provider delay', async () => {
  const database = createDatabase();
  database.state.transactions.set('123e4567-e89b-42d3-a456-426614174000', {
    id: '123e4567-e89b-42d3-a456-426614174000',
    status: 'pending',
    submitted_at_ms: Date.now()
  });
  const { calls, fetchImpl } = stubAirtelFetch();
  const handle = await loadAirtelHandler({ fetchImpl });
  const response = await handle(new Request(
    'https://kch.test/api/payments/airtel/status/123e4567-e89b-42d3-a456-426614174000'
  ), testEnvironment(database));

  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.status, 'pending');
  assert.ok(result.retryAfterSeconds > 0);
  assert.equal(calls.length, 0);
});

test('scheduled Airtel checks confirm pending payments when checkout is closed', async () => {
  const database = createDatabase();
  database.state.transactions.set('123e4567-e89b-42d3-a456-426614174000', {
    id: '123e4567-e89b-42d3-a456-426614174000',
    status: 'pending',
    submitted_at_ms: Date.now() - 3 * 60 * 1000,
    donor_name: 'Supporter',
    donor_email: 'supporter@example.com',
    amount: 25000,
    donation_type: 'one-time'
  });
  const { calls, fetchImpl } = stubAirtelFetch('TS');
  const syncPendingAirtelPayments = await loadAirtelSync();

  await syncPendingAirtelPayments(testEnvironment(database), fetchImpl);

  assert.equal(calls.filter(call => call.url.includes('/standard/v1/payments/')).length, 1);
  assert.equal(database.state.transactions.get('123e4567-e89b-42d3-a456-426614174000').status, 'successful');
  assert.ok(database.state.transactions.get('123e4567-e89b-42d3-a456-426614174000').last_status_check_ms);
  assert.equal(database.state.donations[0].status, 'Received');
  assert.equal(database.state.transactions.get('123e4567-e89b-42d3-a456-426614174000').donor_name, null);
});
