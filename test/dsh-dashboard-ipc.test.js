const test = require('node:test');
const assert = require('node:assert/strict');

// 纯 node 环境 mock electron(与 history-sync-ipc.test.js 相同的模式),使 src/main/ipc.js 可加载。
function createFakeIpcMain() {
  const on = new Map();
  const handle = new Map();
  return {
    on(channel, callback) { on.set(channel, callback); },
    handle(channel, callback) { handle.set(channel, callback); },
    removeListener(channel, callback) { if (on.get(channel) === callback) on.delete(channel); },
    removeHandler(channel) { handle.delete(channel); },
    get handleMap() { return handle; },
    get onMap() { return on; }
  };
}

const fakeIpc = createFakeIpcMain();
const electronPath = require.resolve('electron');
require.cache[electronPath] = {
  id: electronPath,
  filename: electronPath,
  loaded: true,
  exports: {
    ipcMain: fakeIpc,
    BrowserWindow: { fromWebContents: () => null }
  }
};

const setupIPC = require('../src/main/ipc');

test('heatmap totals and chart details exclude Harness while its own view retains local and push records', async () => {
  const store = makeFakeStore({
    usageDaily: {
      'deepseek:2026-09-14': { total: 590, cached: 580, models: [{ model: 'deepseek-chat', tokens: 590 }] },
      'dsh:2026-09-14': { total: 900, cached: 890 },
      'codex:2026-09-14': { total: 8 },
      'kimi:2026-09-14': { total: 2 }
    },
    usageDailyPush: { 'dsh:2026-09-14': { total: 40, cached: 40 } }
  });
  setupIPC(buildDeps({ store }));
  const handler = fakeIpc.handleMap.get('get:heatmap');
  for (const provider of ['all', undefined]) {
    const result = await handler(null, { provider, year: 2026 });
    assert.equal(result.days['2026-09-14'], 600);
    assert.equal(result.details.byProvider.dsh, undefined);
    assert.equal(result.details.cachedByProvider.dsh, undefined);
    assert.equal(result.details.cachedByProvider.deepseek['2026-09-14'], 580);
    assert.equal(Object.values(result.details.byProvider).reduce((sum, days) => sum + days['2026-09-14'], 0), 600);
  }
  const harness = await handler(null, { provider: 'dsh', year: 2026 });
  assert.equal(harness.days['2026-09-14'], 940);
  assert.equal(harness.details.cachedByProvider.dsh['2026-09-14'], 930);
  assert.equal(store.get('usageDaily')['dsh:2026-09-14'].total, 900);
});

function getPath(obj, key) {
  return key.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}
function setPath(obj, key, value) {
  const parts = key.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (cur[parts[i]] == null || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
}
function makeFakeStore(initial) {
  const data = JSON.parse(JSON.stringify(initial || {}));
  return {
    get(k) { return getPath(data, k); },
    set(k, v) { setPath(data, k, v); },
    delete(k) {
      const parts = k.split('.');
      let cur = data;
      for (let i = 0; i < parts.length - 1; i += 1) {
        if (cur[parts[i]] == null) return;
        cur = cur[parts[i]];
      }
      delete cur[parts[parts.length - 1]];
    }
  };
}

function buildDeps(overrides) {
  return Object.assign({
    store: makeFakeStore({
      usageDaily: {
        'dsh:2026-08-12': { total: 300 },
        'dsh:2026-08-14': { total: 500 },
        'dsh:2026-08-13': { total: 200 },
        'deepseek:2026-08-13': { total: 9999 }
      },
      usageDailyCost: {
        'dsh:2026-08-12': 0.3,
        'dsh:2026-08-14': 0.5,
        'dsh:2026-08-13': 0.2,
        'deepseek:2026-08-13': 9
      }
    }),
    registry: { get: () => null, list: () => [] },
    scheduler: { getState: () => ({}), getSnapshot: () => [] },
    tokenSpeedRuntime: null,
    codexUsageRuntime: null,
    diagnostics: { start() {}, copy() {}, openGuide() {} },
    getDiagnosticsWindow: () => null,
    createDiagnosticsWindow: () => {},
    getDiagnosticsTheme: () => ({}),
    getMainWindow: () => null,
    getSettingsWindow: () => null,
    getLoginWindow: () => null,
    getEdgeDock: () => null,
    createMainWindow() {},
    createLoginWindow() {},
    createSessionWindow() {},
    createSettingsWindow() {},
    getMcpRuntime: () => null,
    runtime: {},
    resizeState: {},
    broadcastSettings() {},
    broadcastSessionState() {},
    applySetting() {},
    persistMainWindowBounds() {},
    normalizeMainBounds() {},
    sendMainWindowBounds() {}
  }, overrides);
}

test('get:dashboard for dsh builds dsh-prefixed token/cost dailies without duplicating chart data', async () => {
  setupIPC(buildDeps());
  const handler = fakeIpc.handleMap.get('get:dashboard');
  assert.ok(handler, 'get:dashboard handler registered');

  const payload = await handler(null, 'dsh');

  assert.equal(payload.providerId, 'dsh');
  assert.deepEqual(payload.stats.tokenDaily.map((d) => d.date), ['2026-08-12', '2026-08-13', '2026-08-14']);
  assert.deepEqual(payload.stats.costDaily.map((d) => d.date), ['2026-08-12', '2026-08-13', '2026-08-14']);
  assert.deepEqual(payload.stats.costDaily.map((d) => d.total), [0.3, 0.2, 0.5]);
  assert.deepEqual(payload.stats.aggregate, { token: 1000, cost: 1 });
  assert.equal('curveCost' in payload, false);
  assert.equal('curveToken' in payload, false);
  // 非 dsh 前缀不影响 dsh 输出
  assert.equal(payload.stats.tokenDaily.some((d) => d.total === 9999), false);
});

test('get:dashboard for dsh with empty store yields empty lists', async () => {
  setupIPC(buildDeps({ store: makeFakeStore({}) }));
  const handler = fakeIpc.handleMap.get('get:dashboard');
  const payload = await handler(null, 'dsh');
  assert.deepEqual(payload.stats.tokenDaily, []);
  assert.deepEqual(payload.stats.costDaily, []);
});

test('get:dashboard keeps the deepseek branch unchanged (no stats without usage)', async () => {
  setupIPC(buildDeps());
  const handler = fakeIpc.handleMap.get('get:dashboard');
  const payload = await handler(null, 'deepseek');
  assert.equal(payload.providerId, 'deepseek');
  assert.equal(payload.balance, null);
  assert.equal(payload.stats, undefined);
});
