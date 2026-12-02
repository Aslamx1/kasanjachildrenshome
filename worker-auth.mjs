const TERMS_VERSION = '2026-12-01';
const PRIVACY_VERSION = '2026-12-01';
const COOKIE_VERSION = '2026-12-01';
const AUTH_COOKIE = 'kch_auth';
const CONSENT_COOKIE = 'kch_cookie_consent';

function jsonResponse(body, status = 200, headers = {}) {
  const responseHeaders = new Headers(headers);
  responseHeaders.set('Content-Type', 'application/json; charset=utf-8');
  responseHeaders.set('Cache-Control', 'no-store');
  return new Response(JSON.stringify(body), { status, headers: responseHeaders });
}

function getToken(request) {
  const authorization = request.headers.get('authorization') || '';
  const bearer = authorization.match(/^Bearer\s+(.+)$/i)?.[1];
  if (bearer) return bearer;

  const cookie = request.headers.get('cookie') || '';
  for (const part of cookie.split(';')) {
    const [name, ...value] = part.trim().split('=');
    if (name !== AUTH_COOKIE) continue;
    try {
      return decodeURIComponent(value.join('='));
    } catch {
      return value.join('=');
    }
  }
  return null;
}

function authCookie(token, maxAge) {
  const cookie = [`${AUTH_COOKIE}=${encodeURIComponent(token)}`, 'HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/'];
  if (maxAge) cookie.push(`Max-Age=${maxAge}`);
  return cookie.join('; ');
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

export function createAuthHandler({ bcrypt, jwt }) {
  return async function handleAuthRequest(request, env) {
    const { pathname } = new URL(request.url);
    if (!pathname.startsWith('/api/auth/')) return null;

    if (pathname === '/api/auth/legal' && request.method === 'GET') {
      return jsonResponse({
        termsVersion: TERMS_VERSION,
        privacyVersion: PRIVACY_VERSION,
        cookiePolicyVersion: COOKIE_VERSION
      });
    }

    if (pathname === '/api/auth/login' && request.method === 'POST') {
      const body = await readJson(request);
      const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
      const password = typeof body?.password === 'string' ? body.password : '';
      if (!email || !password) return jsonResponse({ message: 'Email and password required' }, 400);

      let results = [];
      try {
        ({ results = [] } = await env.DB.prepare(
          'SELECT * FROM users WHERE email = ?'
        ).bind(email).all());
      } catch (error) {
        console.error('Worker auth login query failed:', error);
        return jsonResponse({ message: 'Unable to process login right now.' }, 500);
      }
      const user = results[0];
      if (!user || !await bcrypt.compare(password, user.password_hash)) {
        return jsonResponse({ message: 'Invalid credentials' }, 401);
      }

      if (!env.JWT_SECRET) {
        return jsonResponse({ message: 'Authentication is not configured.' }, 503);
      }

      const rememberMe = body.rememberMe === true;
      const token = jwt.sign(
        { id: user.id, email: user.email, role: user.role, name: user.name },
        env.JWT_SECRET,
        { expiresIn: rememberMe ? '30d' : (env.JWT_EXPIRE || '7d') }
      );
      return jsonResponse({
        message: 'Login successful',
        token,
        user: { id: user.id, email: user.email, role: user.role, name: user.name }
      }, 200, {
        'Set-Cookie': authCookie(token, rememberMe ? 30 * 24 * 60 * 60 : undefined)
      });
    }

    if (pathname === '/api/auth/signup' && request.method === 'POST') {
      const body = await readJson(request);
      const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
      const password = typeof body?.password === 'string' ? body.password : '';
      const name = typeof body?.name === 'string'
        ? body.name.trim()
        : `${typeof body?.firstName === 'string' ? body.firstName : ''} ${typeof body?.lastName === 'string' ? body.lastName : ''}`.trim();

      if (!email || !password || !name) {
        return jsonResponse({ message: 'Email, password, and name required' }, 400);
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return jsonResponse({ message: 'Please enter a valid email address.' }, 400);
      }
      if (password.length < 8) return jsonResponse({ message: 'Password must be at least 8 characters' }, 400);
      if (body.acceptedTerms !== true) {
        return jsonResponse({ message: 'You must agree to the Terms of Service and Privacy Policy to create an account.' }, 400);
      }
      if (body.termsVersion !== TERMS_VERSION || body.privacyVersion !== PRIVACY_VERSION) {
        return jsonResponse({ message: 'The legal documents have changed. Please review the current versions and try again.' }, 409);
      }

      const role = body.joinAs || 'donor';
      if (!['donor', 'volunteer'].includes(role)) {
        return jsonResponse({ message: 'Invalid account type' }, 400);
      }
      if (!env.JWT_SECRET) return jsonResponse({ message: 'Authentication is not configured.' }, 503);

      const passwordHash = await bcrypt.hash(password, 10);
      let result;
      try {
        result = await env.DB.prepare(
          "INSERT INTO users (email, password_hash, name, role, status, created_at) VALUES (?, ?, ?, ?, 'active', CURRENT_TIMESTAMP)"
        ).bind(email, passwordHash, name, role).run();
      } catch (error) {
        if (/UNIQUE constraint failed/i.test(error.message || '')) {
          return jsonResponse({ message: 'Email already exists' }, 409);
        }
        console.error('Worker auth signup insert failed:', error);
        return jsonResponse({ message: 'Unable to create the account right now.' }, 500);
      }

      const userId = result.meta?.last_row_id;
      const ipAddress = (request.headers.get('cf-connecting-ip') ||
        request.headers.get('x-forwarded-for') || '').split(',')[0].trim().slice(0, 64) || null;
      const userAgent = request.headers.get('user-agent')?.slice(0, 255) || null;
      try {
        await env.DB.prepare(
          'INSERT INTO legal_consents (user_id, email, terms_version, privacy_version, ip_address, user_agent, accepted_at) VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)'
        ).bind(userId, email, TERMS_VERSION, PRIVACY_VERSION, ipAddress, userAgent).run();
      } catch (error) {
        console.warn('Could not persist legal consent record:', error.message);
      }

      const acceptedAt = new Date().toISOString();
      const token = jwt.sign(
        { id: userId, email, role, name },
        env.JWT_SECRET,
        { expiresIn: env.JWT_EXPIRE || '7d' }
      );
      return jsonResponse({
        message: 'Account created successfully',
        token,
        user: { id: userId, email, role, name },
        termsAccepted: true,
        termsVersion: TERMS_VERSION,
        privacyVersion: PRIVACY_VERSION,
        acceptedAt
      }, 201, { 'Set-Cookie': authCookie(token, 7 * 24 * 60 * 60) });
    }

    if (pathname === '/api/auth/me' && request.method === 'GET') {
      const token = getToken(request);
      if (!token) return jsonResponse({ message: 'No token provided' }, 401);
      if (!env.JWT_SECRET) return jsonResponse({ message: 'Authentication is not configured.' }, 503);
      try {
        return jsonResponse({ user: jwt.verify(token, env.JWT_SECRET) });
      } catch {
        return jsonResponse({ message: 'Invalid token' }, 401);
      }
    }

    if (pathname === '/api/auth/logout' && request.method === 'POST') {
      return jsonResponse({ message: 'Logged out successfully' }, 200, {
        'Set-Cookie': `${AUTH_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`
      });
    }

    if (pathname === '/api/auth/cookie-consent' && request.method === 'POST') {
      const body = await readJson(request) || {};
      const consent = {
        necessary: true,
        functional: body.functional === true,
        analytics: body.analytics === true,
        version: COOKIE_VERSION,
        updatedAt: new Date().toISOString()
      };
      return jsonResponse({ saved: true, consent }, 200, {
        'Set-Cookie': `${CONSENT_COOKIE}=${encodeURIComponent(JSON.stringify(consent))}; Secure; SameSite=Lax; Path=/; Max-Age=${180 * 24 * 60 * 60}`
      });
    }

    return null;
  };
}
