const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadApiClient(protocol) {
  const context = vm.createContext({
    window: { location: { protocol, origin: 'https://kasanjachildrenhome.org' } },
    localStorage: { getItem: () => null }
  });
  const source = fs.readFileSync(path.join(__dirname, '../js/api.js'), 'utf8');
  vm.runInContext(source, context);
  return context;
}

test('local-file API failures explain how to reach the backend', () => {
  const context = loadApiClient('file:');
  const message = vm.runInContext(
    "explainApiConnectionError(new TypeError('Failed to fetch')).message",
    context
  );

  assert.match(message, /Run `npm start` and open http:\/\/localhost:3000/);
  assert.match(message, /https:\/\/kasanjachildrenhome\.org/);
});

test('hosted API failures keep their original error', () => {
  const context = loadApiClient('https:');
  const unchanged = vm.runInContext(
    "(() => { const error = new TypeError('Failed to fetch'); return explainApiConnectionError(error) === error; })()",
    context
  );

  assert.equal(unchanged, true);
});

test('list API responses accept standard rows, results, and data envelopes', () => {
  const context = loadApiClient('https:');
  const normalized = vm.runInContext(
    "JSON.stringify([readApiList({ results: [1] }, 'item'), readApiList({ rows: [2] }, 'item'), readApiList({ data: [3] }, 'item')])",
    context
  );
  assert.equal(normalized, '[[1],[2],[3]]');

  assert.throws(
    () => vm.runInContext("readApiList({ message: 'not a list' }, 'item')", context),
    /invalid item list/
  );
});

test('API requests bypass browser caches', async () => {
  const requests = [];
  const context = loadApiClient('https:');
  context.fetch = async (...args) => {
    requests.push(args);
    return { text: async () => '[]', status: 200, ok: true };
  };

  await vm.runInContext("apiCall('/messages')", context);
  assert.equal(requests[0][1].cache, 'no-store');
});
