const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// 纯 node 环境 mock electron(ipcMain + BrowserWindow),使 src/main/ipc.js 可被加载与调用。
function createFakeIpcMain() {
  const on = new Map();
  const handle = new Map();
  return {
    on(channel, callback) {
      on.set(channel, callback);
    },
    handle(channel, callback) {
      handle.set(channel, callback);
    },
    removeListener(channel, callback) {
      if (on.get(channel) === callback) on.delete(channel);
    },
    removeHandler(channel) {
      handle.delete(channel);
    },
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

const preloadSource = fs.readFileSync(path.resolve(__dirname, '../src/preload/preload.js'), 'utf8');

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
    data,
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

function makeProvider(id, readLocalLog) {
  return { id, displayName: id, capabilities: { localLog: true }, readLocalLog };
}

let pollAllCalls = 0;
let rebaselineCalls = 0;
let kimiReadCalls = 0;
let codexProvider;
let kimiProvider;
let codexRuntime;

function buildDeps(overrides) {
  return Object.assign({
    store: makeFakeStore({}),
    registry: {
      get(id) {
        if (id === 'codex') return codexProvider;
        if (id === 'kimi') return kimiProvider;
        return null;
      }
    },
    scheduler: {
      pollAll: async () => { pollAllCalls += 1; },
      getState: () => ({}),
      getSnapshot: () => []
    },
    tokenSpeedRuntime: { rebaselineAll: () => { rebaselineCalls += 1; } },
    codexUsageRuntime: codexRuntime,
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
    sendMainWindowBounds() {},
    buildCurvePoints() { return { token: [], cost: [] }; }
  }, overrides);
}

function freshHarness() {
  pollAllCalls = 0;
  rebaselineCalls = 0;
  kimiReadCalls = 0;
  codexRuntime = {
    rebuildCalls: [],
    rebuild(opts) {
      this.rebuildCalls.push(opts);
      if (opts && typeof opts.onProgress === 'function') {
        opts.onProgress({ stage: 'codex', detail: 'shadow-rebuild' });
      }
      return Promise.resolve({
        daysRebuilt: 2,
        earliestDate: '2026-07-01',
        passes: 3,
        records: 100,
        bytesRead: 5000
      });
    }
  };
  codexProvider = makeProvider('codex', async () => ({ records: [], complete: true, bytesRead: 0 }));
  kimiProvider = makeProvider('kimi', async () => {
    kimiReadCalls += 1;
    return { records: [], complete: true, bytesRead: 0 };
  });
}

test('sync:history 经运行时重建 Codex、经通用重扫重建 Kimi,并刷新仪表盘', async () => {
  freshHarness();
  const deps = buildDeps();
  setupIPC(deps);

  const progress = [];
  const handler = fakeIpc.handleMap.get('sync:history');
  assert.ok(handler, 'sync:history handler registered');

  const summary = await handler({
    sender: {
      send: (channel, payload) => {
        if (channel === 'sync:progress') progress.push(payload);
      }
    }
  });

  // Codex 走运行时,而不是通用 rescanLocalLogs
  assert.equal(codexRuntime.rebuildCalls.length, 1);
  assert.equal(typeof codexRuntime.rebuildCalls[0].onProgress, 'function');
  assert.deepEqual(summary.codex, {
    daysRebuilt: 2,
    earliestDate: '2026-07-01',
    passes: 3,
    records: 100,
    bytesRead: 5000
  });

  // Kimi 走通用 rescanLocalLogs(provider.readLocalLog 被调用)
  assert.equal(kimiReadCalls, 1);
  assert.ok(summary.kimi && typeof summary.kimi.daysRebuilt === 'number');

  // 进度回调到达 sync:progress
  assert.ok(progress.some((p) => p.stage === 'codex'));
  assert.ok(progress.some((p) => p.stage === 'kimi'));

  // 两者完成后运行 pollAll,并保留 token-speed rebaseline
  assert.equal(pollAllCalls, 1);
  assert.equal(rebaselineCalls, 1);
});

test('sync:history 未注入 Codex 运行时回退到通用重扫', async () => {
  freshHarness();
  let codexReadCalls = 0;
  codexProvider = makeProvider('codex', async () => {
    codexReadCalls += 1;
    return { records: [], complete: true, bytesRead: 0 };
  });
  const deps = buildDeps();
  delete deps.codexUsageRuntime;

  setupIPC(deps);
  const handler = fakeIpc.handleMap.get('sync:history');
  const summary = await handler({ sender: { send: () => {} } });

  assert.equal(codexReadCalls, 1);
  assert.ok(summary.codex && typeof summary.codex.daysRebuilt === 'number');
  assert.ok(summary.kimi && typeof summary.kimi.daysRebuilt === 'number');
});

test('concurrent history requests share a scan and each receive progress', async () => {
  freshHarness();
  setupIPC(buildDeps());
  const handler = fakeIpc.handleMap.get('sync:history');
  const events = [[], []];
  const results = await Promise.all(events.map(list => handler({
    sender: { send: (channel, payload) => { if (channel === 'sync:progress') list.push(payload.stage); } }
  })));
  assert.equal(kimiReadCalls, 1);
  assert.equal(pollAllCalls, 1);
  assert.deepEqual(results[0], results[1]);
  assert.ok(events.every(list => list.includes('kimi')));
});

test('preload exposes history and progress channels', () => {
  assert.match(preloadSource, /'sync:history'/);
  assert.match(preloadSource, /'sync:progress'/);
});

test('sync:history returns a retention hint for older history and broadcasts even with an empty poll', async () => {
  freshHarness();
  codexRuntime.rebuild = async () => ({ daysRebuilt: 1, earliestDate: '2020-01-01' });
  const broadcasts = [];
  setupIPC(buildDeps({
    store: makeFakeStore({ data: { historyDays: 7 } }),
    broadcast: (...args) => broadcasts.push(args)
  }));
  const result = await fakeIpc.handleMap.get('sync:history')({ sender: { send() {} } });
  assert.equal(result.retentionHint.earliestDate, '2020-01-01');
  assert.ok(result.retentionHint.suggestedDays > 7);
  assert.deepEqual(broadcasts, [['providers:changed', [], { providerId: '__all__', channel: 'all' }]]);
  assert.equal(pollAllCalls, 1);
});
test('sync:history 单路失败不阻断其它平台，并将提示返回设置页', async () => {
  freshHarness();
  codexRuntime.rebuild = async () => {
    const error = new Error('Codex usage migration failed');
    error.code = 'LOCAL_LOG_RESCAN_INCOMPLETE';
    throw error;
  };
  setupIPC(buildDeps());
  const summary = await fakeIpc.handleMap.get('sync:history')({ sender: { send() {} } });
  assert.equal(summary.codex.skipped, true);
  assert.equal(summary.codex.reason, 'failed');
  assert.ok(Array.isArray(summary.warnings));
  assert.match(summary.warnings.join('\n'), /Codex/);
  assert.ok(summary.kimi && typeof summary.kimi.daysRebuilt === 'number');
  assert.equal(pollAllCalls, 1);
});

test('sync:history 跳过不可用的 WSL Kimi 日志源，保留历史并增量追加本机数据', async () => {
  freshHarness();
  let incrementalCalls = 0;
  kimiProvider = makeProvider('kimi', async (ctx, options) => {
    if (options && options.retainAll) {
      const error = new Error('WSL 日志目录暂不可用');
      error.code = 'WSL_LOG_ROOT_UNAVAILABLE';
      error.wslDistros = ['Ubuntu-24.04'];
      throw error;
    }
    incrementalCalls += 1;
    if (incrementalCalls === 1) return { records: [{ provider: 'kimi' }], complete: false, bytesRead: 64 };
    return { records: [], complete: true, bytesRead: 0 };
  });
  setupIPC(buildDeps());
  const summary = await fakeIpc.handleMap.get('sync:history')({ sender: { send() {} } });
  assert.equal(incrementalCalls, 2);
  assert.equal(summary.kimi.skipped, true);
  assert.equal(summary.kimi.reason, 'wsl-unavailable');
  assert.deepEqual(summary.kimi.wslDistros, ['Ubuntu-24.04']);
  assert.equal(summary.kimi.incremental.records, 1);
  assert.equal(summary.kimi.incremental.passes, 2);
  assert.match(summary.warnings.join('\n'), /WSL/);
  assert.match(summary.warnings.join('\n'), /Ubuntu-24\.04/);
  assert.match(summary.warnings.join('\n'), /已跳过/);
  assert.equal(pollAllCalls, 1);
});

test('manual history honors the same active DSH push lease as the scheduler', async () => {
  freshHarness();
  const dsh = require('../src/main/providers/dsh');
  const { deriveDshRootId } = require('../src/main/core/dsh-collection-mode');
  const { effectiveDshDayTotal } = require('../src/main/core/dsh-usage-merge');
  const root = path.resolve(__dirname, 'test-telemetry');
  const store = makeFakeStore({
    providers: { dsh: { telemetryRoot: root } },
    ingest: { dsh: { sources: { a: { rootId: deriveDshRootId(root), lastIngestAt: Date.now() } } } },
    usageDailyPush: { 'dsh:2026-08-14': { total: 42 } }
  });
  let reads = 0;
  const provider = { ...dsh, readLocalLog() { reads++; throw new Error('unexpected replay'); } };
  const deps = buildDeps({ store, registry: { get: id => id === 'dsh' ? provider : null } });
  setupIPC(deps);
  const summary = await fakeIpc.handleMap.get('sync:history')({ sender: { send() {} } });
  assert.equal(summary.dsh.reason, 'push');
  assert.equal(reads, 0);
  assert.equal(effectiveDshDayTotal(store, '2026-08-14'), 42);
});
