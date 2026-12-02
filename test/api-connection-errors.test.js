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
