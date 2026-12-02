const test = require('node:test');
const assert = require('node:assert/strict');

async function loadAuthHandler() {
  const { createAuthHandler } = await import('../worker-auth.mjs');
  return createAuthHandler({
    bcrypt: {
      async compare(password, hash) {
        return password === hash;
      },
      async hash(password) {
        return `hashed:${password}`;
      }
    },
    jwt: {
      sign(payload) {
        return `token:${payload.id}`;
      },
      verify(token) {
        if (token !== 'valid-token') throw new Error('Invalid token');
        return { id: 1, email: 'donor@example.com', role: 'donor', name: 'Donor' };
      }
    }
  });
}

function createDatabase({ users = [], insertId = 1 } = {}) {
  const statements = [];
  return {
    statements,
    prepare(sql) {
      return {
        bind(...values) {
          statements.push({ sql, values });
          return {
            async all() {
              return { results: users };
            },
            async run() {
              return { meta: { last_row_id: insertId } };
            }
          };
        }
      };
    }
  };
}

test('Worker auth returns current legal versions as JSON', async () => {
  const handle = await loadAuthHandler();
  const response = await handle(new Request('https://example.test/api/auth/legal'), {});

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.deepEqual(await response.json(), {
    termsVersion: '2026-12-01',
    privacyVersion: '2026-12-01',
    cookiePolicyVersion: '2026-12-01'
  });
});

test('Worker auth returns login JSON and sets the HttpOnly cookie', async () => {
  const database = createDatabase({
    users: [{ id: 7, email: 'donor@example.com', password_hash: 'secret', role: 'donor', name: 'Donor' }]
  });
  const handle = await loadAuthHandler();
  const response = await handle(new Request('https://example.test/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'DONOR@example.com', password: 'secret', rememberMe: true })
  }), { DB: database, JWT_SECRET: 'test-secret' });

  assert.equal(response.status, 200);
  assert.match(response.headers.get('set-cookie'), /HttpOnly/);
  assert.deepEqual((await response.json()).user, {
    id: 7, email: 'donor@example.com', role: 'donor', name: 'Donor'
  });
  assert.deepEqual(database.statements[0].values, ['donor@example.com']);
});

test('Worker auth returns a JSON error when the login database query fails', async () => {
  const handle = await loadAuthHandler();
  const response = await handle(new Request('https://example.test/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'donor@example.com', password: 'secret' })
  }), {
    JWT_SECRET: 'test-secret',
    DB: {
      prepare() {
        throw new Error('Database unavailable');
      }
    }
  });

  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { message: 'Unable to process login right now.' });
});

test('Worker auth signup persists a user and returns auto-login JSON', async () => {
  const database = createDatabase({ insertId: 9 });
  const handle = await loadAuthHandler();
  const response = await handle(new Request('https://example.test/api/auth/signup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      firstName: 'New',
      lastName: 'Donor',
      email: ' NEW@example.com ',
      password: 'long-password',
      joinAs: 'donor',
      acceptedTerms: true,
      termsVersion: '2026-12-01',
      privacyVersion: '2026-12-01'
    })
  }), { DB: database, JWT_SECRET: 'test-secret' });

  assert.equal(response.status, 201);
  assert.match(response.headers.get('set-cookie'), /HttpOnly/);
  const result = await response.json();
  assert.equal(result.user.id, 9);
  assert.equal(result.user.email, 'new@example.com');
  assert.equal(result.user.name, 'New Donor');
  assert.equal(database.statements.length, 2);
});
