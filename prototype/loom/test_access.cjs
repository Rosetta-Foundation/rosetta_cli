const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

function viewer(status, hash = '', stored = 'old', script = 'app.js') {
  const elements = new Map();
  const listeners = {};
  const requests = [];
  let reloads = 0;
  const storage = new Map(stored ? [['loom', stored]] : []);
  const element = (id) => {
    if (!elements.has(id))
      elements.set(id, {
        classList: { add() {}, remove() {} },
        close() {},
        querySelector: (key) => element(id + key),
        replaceChildren() {
          this.textContent = '';
        },
      });
    return elements.get(id);
  };
  const context = vm.createContext({
    document: { getElementById: element, addEventListener() {} },
    window: {
      addEventListener(name, callback) {
        listeners[name] = callback;
      },
    },
    location: {
      hash,
      pathname: '/',
      reload() {
        reloads++;
      },
    },
    history: {
      replaceState() {
        context.location.hash = '';
      },
    },
    sessionStorage: {
      setItem: (k, v) => storage.set(k, v),
      getItem: (k) => storage.get(k),
      removeItem: (k) => storage.delete(k),
    },
    setInterval() {},
    AbortSignal,
    async fetch(url) {
      requests.push(url);
      const code = url === '/unlock' && hash === '#fresh' ? 200 : status;
      return { ok: code === 200, status: code, text: async () => 'renewed' };
    },
  });
  for (const file of ['access.js', script]) {
    vm.runInContext(readFileSync(join(__dirname, file), 'utf8'), context);
  }
  return {
    storage,
    element,
    requests,
    context,
    listeners,
    reloads: () => reloads,
  };
}

const settled = () => new Promise((resolve) => setImmediate(resolve));
test('stale tab clears private data, status time and unusable controls', async () => {
  const page = viewer(403);
  for (const key of ['rows', 'paper', 'more', 'clock'])
    page.element(key).textContent = 'private';
  await settled();
  assert.equal(page.storage.has('loom'), false);
  assert.equal(page.element('liveText').textContent, 'Locked');
  assert.equal(page.element('reload').disabled, true);
  assert.equal(page.element('board').hidden, true);
  for (const key of ['rows', 'paper', 'more', 'clock'])
    assert.equal(page.element(key).textContent, '');
  assert.deepEqual(page.requests, ['/api/rooms']);
});
test('a transient source outage retains authorization and retries', async () => {
  const page = viewer(503, '#fresh');
  await settled();
  assert.equal(page.context.location.hash, '');
  assert.equal(page.storage.get('loom'), 'renewed');
  assert.equal(page.element('liveText').textContent, 'Offline');
  assert.equal(page.element('reload').disabled, false);
  await page.element('reload').onclick();
  assert.deepEqual(page.requests, ['/unlock', '/api/rooms', '/api/rooms']);
});
test('rejected launch never falls back to old access and a new ticket can reload', async () => {
  const page = viewer(403, '#spent');
  await settled();
  assert.deepEqual(page.requests, ['/unlock']);
  assert.equal(page.storage.has('loom'), false);
  page.context.location.hash = '#anchor';
  page.listeners.hashchange();
  assert.equal(page.reloads(), 0);
  page.context.location.hash = '#' + 'x'.repeat(43);
  page.listeners.hashchange();
  assert.equal(page.reloads(), 1);
});
test('opening a bare address does not request room data', async () => {
  const page = viewer(403, '', null);
  await settled();
  assert.deepEqual(page.requests, []);
  assert.equal(page.element('liveText').textContent, 'Locked');
});
test('Bridge drops stale session and hides local tools', async () => {
  const page = viewer(403, '', 'old', 'bridge.js');
  await settled();
  assert.equal(page.element('deck').hidden, true);
  assert.equal(page.storage.has('loom'), false);
  assert.deepEqual(page.requests, ['/api/tools']);
});

test('appearance follows the device until overridden and forgets a cleared choice', () => {
  const changes = {};
  const menu = {
    value: 'system',
    options: ['system', 'midnight', 'daylight'].map((value) => ({ value })),
    addEventListener(_, fn) {
      changes.menu = fn;
    },
  };
  const media = {
    matches: false,
    addEventListener(_, fn) {
      changes.media = fn;
    },
  };
  const dataset = {};
  const settings = new Map();
  vm.runInNewContext(readFileSync(join(__dirname, 'access.js'), 'utf8'), {
    document: { querySelector: () => menu, documentElement: { dataset } },
    window: { matchMedia: () => media, addEventListener() {} },
    localStorage: {
      getItem: (k) => settings.get(k),
      setItem: (k, v) => settings.set(k, v),
      removeItem: (k) => settings.delete(k),
    },
  });
  assert.equal(dataset.riTheme, 'daylight');
  media.matches = true;
  changes.media();
  assert.equal(dataset.riTheme, 'midnight');
  menu.value = 'daylight';
  changes.menu();
  changes.media();
  assert.equal(dataset.riTheme, 'daylight');
  assert.equal(settings.get('rosetta-viewer-appearance'), 'daylight');
  menu.value = 'system';
  changes.menu();
  assert.equal(dataset.riTheme, 'midnight');
  assert.equal(settings.size, 0);
});
