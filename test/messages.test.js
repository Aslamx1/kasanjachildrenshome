const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

const jwtSecret = 'messages-route-test-secret';
const threads = [{
  id: 7,
  owner_user_id: 1,
  subject: 'School update',
  status: 'open',
  created_at: '2026-01-01 10:00:00',
  updated_at: '2026-01-01 10:00:00',
  participant_id: 1,
  participant_name: 'Supporter',
  participant_role: 'donor',
  last_message: 'Hello',
  last_message_at: '2026-01-01 10:00:00',
  unread_count: 1
}];
const messages = [{
  id: 1,
  thread_id: 7,
  sender_id: 1,
  body: 'Hello',
  created_at: '2026-01-01 10:00:00',
  read_at: null,
  sender_name: 'Supporter',
  sender_role: 'donor'
}];

const database = {
  prepare(sql) {
    return {
      bind(...values) {
        return {
          async all() {
            if (sql.includes('AS user_count')) return { results: [] };
            if (sql.includes('FROM sponsorships LEFT JOIN')) return { results: [] };
            if (sql.includes('SELECT * FROM `')) return { results: [] };
            if (sql.includes('AS participant_id')) {
              const [userId, isAdmin] = values;
              return {
                results: threads.filter(thread => isAdmin || thread.owner_user_id === userId)
              };
            }
            if (sql.includes('SELECT t.id, t.owner_user_id')) {
              const [threadId, isAdmin, userId] = values;
              return {
                results: threads.filter(thread =>
                  String(thread.id) === String(threadId) &&
                  (isAdmin || thread.owner_user_id === userId)
                )
              };
            }
            if (sql.includes('SELECT m.id, m.sender_id')) {
              return { results: messages.filter(message => String(message.thread_id) === String(values[0])) };
            }
            throw new Error(`Unexpected messages test query: ${sql}`);
          },
          async run() {
            if (!sql.includes('UPDATE messages SET read_at')) {
              throw new Error(`Unexpected messages test mutation: ${sql}`);
            }
            const [threadId, userId] = values;
            let changes = 0;
            messages.forEach(message => {
              if (String(message.thread_id) === String(threadId) && message.sender_id !== userId && !message.read_at) {
                message.read_at = '2026-01-01 10:01:00';
                changes += 1;
              }
            });
            return { meta: { changes } };
          }
        };
      }
    };
  }
};

globalThis.__KCH_RUNTIME__ = { DB: database, JWT_SECRET: jwtSecret };
const { createApp } = require('../server/app');
const server = createApp().listen(0);
const baseUrl = new Promise(resolve => {
  server.once('listening', () => resolve(`http://127.0.0.1:${server.address().port}`));
});

function authHeader(id, role) {
  return { Authorization: `Bearer ${jwt.sign({ id, role }, jwtSecret)}` };
}

test('message access requires authentication and an eligible role', async () => {
  const url = `${await baseUrl}/api/messages`;
  const anonymous = await fetch(url);
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.headers.get('cache-control'), 'no-store');

  const engineer = await fetch(url, { headers: authHeader(4, 'engineer') });
  assert.equal(engineer.status, 403);
});

test('message threads stay private to their owner while admins can read them', async () => {
  const url = `${await baseUrl}/api/messages`;
  const supporterList = await fetch(url, { headers: authHeader(2, 'donor') });
  assert.deepEqual(await supporterList.json(), []);

  const nonOwner = await fetch(`${url}/7`, { headers: authHeader(2, 'donor') });
  assert.equal(nonOwner.status, 404);

  const adminList = await fetch(url, { headers: authHeader(9, 'admin') });
  assert.equal((await adminList.json()).length, 1);

  const adminThread = await fetch(`${url}/7`, { headers: authHeader(9, 'admin') });
  assert.equal(adminThread.status, 200);
  const result = await adminThread.json();
  assert.equal(result.thread.owner_user_id, 1);
  assert.equal(result.messages.length, 1);
  assert.ok(messages[0].read_at);
});

test('admin list routes return array payloads for every managed resource', async () => {
  const resources = [
    'campaigns', 'sponsorships', 'peer_fundraising', 'events', 'volunteers',
    'inventory', 'logistics', 'budget', 'blog_posts', 'gallery',
    'correspondence', 'grants'
  ];
  const headers = authHeader(9, 'admin');

  for (const resource of resources) {
    const response = await fetch(`${await baseUrl}/api/admin-data/${resource}`, { headers });
    assert.equal(response.status, 200, `${resource} should load`);
    assert.ok(Array.isArray(await response.json()), `${resource} should return an array`);
  }

  const roles = await fetch(`${await baseUrl}/api/admin-data/roles`, { headers });
  assert.equal(roles.status, 200);
  assert.ok(Array.isArray(await roles.json()));
});

test.after(async () => {
  await new Promise(resolve => server.close(resolve));
});
