const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  readLocalLog,
  resolveKimiLogRoots,
  parseWireLine,
  DEFAULT_ROOT,
  DESKTOP_ROOT
} = require('../src/main/providers/kimi/locallog');
const kimiProvider = require('../src/main/providers/kimi');
const { createProviderChecks } = require('../src/main/core/diagnostics/checks/providers');
const { localDayStr } = require('../src/main/core/locallog');

function createStore(values = {}) {
  const data = {
    'localLogMigrations.kimiTotalIncludesCached': true,
    'data.historyDays': 365,
    ...values
  };
  return {
    data,
    get(key) { return data[key]; },
    set(key, value) { data[key] = value; }
  };
}

function writeUsage(root, now, input, cached, output) {
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'wire.jsonl'), JSON.stringify({
    type: 'usage.record',
    model: 'k3d1-agent',
    time: now,
    usage: { inputOther: input, inputCacheRead: cached, inputCacheCreation: 0, output }
  }) + '\n');
}

function defaultRootsFixture(t) {
  const tmpBase = path.join(process.cwd(), 'tmp');
  fs.mkdirSync(tmpBase, { recursive: true });
  const root = fs.mkdtempSync(path.join(tmpBase, 'kimi-desktop-roots-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const configHome = path.join(root, 'config');
  t.mock.method(os, 'homedir', () => home);
  for (const [key, value] of [['APPDATA', configHome], ['XDG_CONFIG_HOME', configHome]]) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  return {
    root,
    oldRoot: DEFAULT_ROOT(),
    desktopRoot: DESKTOP_ROOT()
  };
}

test('default Kimi roots scan CLI and current desktop logs once and remain incremental', async (t) => {
  const { oldRoot, desktopRoot } = defaultRootsFixture(t);
  const now = Date.now();
  writeUsage(oldRoot, now, 100, 20, 3);
  writeUsage(desktopRoot, now, 200, 40, 5);
  const store = createStore({
    'providers.kimi.extraLogRoots': [desktopRoot + path.sep, oldRoot]
  });

  assert.deepEqual(resolveKimiLogRoots(store), [oldRoot, desktopRoot]);
  assert.deepEqual(kimiProvider.localLogRoots({ store }), [oldRoot, desktopRoot]);
  const first = await readLocalLog({ store }, { nowMs: now });
  assert.equal(first.records.length, 2);
  assert.deepEqual(store.get('usageDaily')['kimi:' + localDayStr(now)], {
    input: 300,
    cached: 60,
    output: 8,
    total: 368
  });
  assert.equal((await readLocalLog({ store }, { nowMs: now })).records.length, 0);
});

test('custom Kimi root keeps its replacement semantics and deduplicates aliases', (t) => {
  const { root } = defaultRootsFixture(t);
  const custom = path.join(root, 'custom-sessions');
  const store = createStore({
    'providers.kimi.localLogRoot': custom,
    'providers.kimi.extraLogRoots': [custom + path.sep]
  });
  assert.deepEqual(resolveKimiLogRoots(store), [custom]);
});

test('diagnostics find and parse logs when only the current desktop root has data', async (t) => {
  const { desktopRoot } = defaultRootsFixture(t);
  const now = Date.now();
  writeUsage(desktopRoot, now, 7, 11, 2);
  const checks = createProviderChecks({
    fs,
    path,
    store: createStore(),
    parseWireLine
  });
  const sessions = await checks.find((check) => check.id === 'kimi.sessions').run();
  const sample = await checks.find((check) => check.id === 'kimi.local-log').run();
  assert.equal(sessions.status, 'pass');
  assert.equal(sessions.metadata.matchingFiles, 1);
  assert.equal(sample.status, 'pass');
  assert.equal(sample.metadata.matchingFiles, 1);
  assert.equal(sample.metadata.parsedRecords, 1);
});

function desktopConfig(root) {
  return path.resolve(root, '..', '..', '..', '..', '..', '..');
}

function setShare(config, shareDir) {
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, 'daimon-storage.json'), JSON.stringify({ version: 1, shareDir }));
}

test('desktop relocation carries offsets, ignores retired copies and refreshes diagnostics', async (t) => {
  const { root, desktopRoot, oldRoot } = defaultRootsFixture(t);
  const config = desktopConfig(desktopRoot);
  const first = path.join(root, 'first-share');
  const second = path.join(root, 'second-share');
  const now = Date.now();
  const store = createStore();
  setShare(config, first);
  const file = path.join(DESKTOP_ROOT(), 'wire.jsonl');
  writeUsage(DESKTOP_ROOT(), now, 3, 5, 7);
  await readLocalLog({ store });
  const sample = createProviderChecks({ fs, path, store }).find(c => c.id === 'kimi.local-log');
  fs.cpSync(first, second, { recursive: true });
  setShare(config, second);
  fs.writeFileSync(path.join(config, 'daimon-storage-history.json'), JSON.stringify({ roots: [{ shareDir: first }] }));
  store.set('providers.kimi.extraLogRoots', [path.dirname(file), DESKTOP_ROOT() + path.sep]);
  assert.deepEqual(kimiProvider.localLogRoots({ store }), [oldRoot, DESKTOP_ROOT()]);
  const next = path.join(DESKTOP_ROOT(), 'wire.jsonl');
  fs.appendFileSync(next, fs.readFileSync(file));
  const result = await readLocalLog({ store });
  assert.equal(result.records.length, 1);
  assert.equal(store.get('usageDaily')['kimi:' + localDayStr(now)].total, 30);
  assert.deepEqual(Object.keys(store.get('localLogCursors.kimi')), [next]);
  assert.equal((await sample.run()).metadata.parsedRecords, 2);
  assert.equal((await readLocalLog({ store })).records.length, 0);
});

test('invalid desktop metadata falls back and a readable non-usage sample is inconclusive', async (t) => {
  const { desktopRoot } = defaultRootsFixture(t);
  const config = desktopConfig(desktopRoot);
  for (const value of [null, 17, 'relative/share', '//server/share']) {
    setShare(config, value);
    assert.equal(DESKTOP_ROOT(), desktopRoot);
  }
  fs.writeFileSync(path.join(config, 'daimon-storage.json'), '{');
  fs.mkdirSync(desktopRoot, { recursive: true });
  fs.writeFileSync(path.join(desktopRoot, 'wire.jsonl'), '{"type":"message"}\n');
  const sample = createProviderChecks({ fs, path, store: createStore() }).find(c => c.id === 'kimi.local-log');
  const result = await sample.run();
  assert.equal(result.status, 'skipped');
  assert.equal(result.metadata.parsedRecords, 0);
});

test('snapshot failure cannot advance a Kimi cursor and idle scans do not write', async (t) => {
  const { desktopRoot } = defaultRootsFixture(t);
  const now = Date.now();
  writeUsage(desktopRoot, now, 3, 4, 5);
  let snapshot = { usageDaily: { 'codex:2026-01-01': { total: 1 } }, localLogCursors: { codex: {} } };
  let fail = true;
  let writes = 0;
  const store = {
    get(key) { return key.split('.').reduce((v, k) => v?.[k], snapshot); },
    get store() { return snapshot; },
    set store(next) {
      writes++;
      if (fail) throw new Error('disk full');
      snapshot = next;
    }
  };
  await assert.rejects(readLocalLog({ store }), /disk full/);
  assert.equal(snapshot.localLogCursors.kimi, undefined);
  assert.equal(Object.keys(snapshot.usageDaily).length, 1);
  fail = false;
  assert.equal((await readLocalLog({ store })).records.length, 1);
  assert.equal((await readLocalLog({ store })).records.length, 0);
  assert.equal(writes, 2);
  assert.equal(snapshot.usageDaily['kimi:' + localDayStr(now)].total, 12);
  assert.equal(snapshot.usageDaily['codex:2026-01-01'].total, 1);
});

test('scheduler drains recent desktop files first and counts only appended complete lines as live', async (t) => {
  const { desktopRoot } = defaultRootsFixture(t);
  const { startScheduler } = require('../src/main/core/scheduler');
  const now = Date.now();
  const store = createStore();
  const earlier = path.join(desktopRoot, 'a');
  const latest = path.join(desktopRoot, 'z');
  writeUsage(earlier, now, 200, 0, 0);
  writeUsage(latest, now, 100, 0, 0);
  fs.utimesSync(path.join(earlier, 'wire.jsonl'), new Date(now - 5000), new Date(now - 5000));
  const file = path.join(latest, 'wire.jsonl');
  const added = JSON.stringify({ type: 'usage.record', time: now, usage: { output: 17 } });
  const totals = [];
  let live = 0;
  const provider = {
    id: 'kimi', capabilities: { localLog: true },
    readLocalLog: ctx => readLocalLog(ctx, { maxBytesPerScan: 1, nowMs: now })
  };
  const scheduler = startScheduler({
    registry: { get: () => provider, list: () => [provider] },
    store, broadcast() {}, intervals: false,
    onUsageObservation(id, detail) {
      totals.push(store.get('usageDaily')['kimi:' + localDayStr(now)].total);
      live += detail.liveByDay?.[localDayStr(now)] || 0;
      if (totals.length === 1) fs.appendFileSync(file, added + '\n');
    }
  });
  t.after(() => scheduler.stop());
  await scheduler.poll('kimi', 'localLog');
  assert.equal(totals[0], 100);
  assert.equal(totals.at(-1), 317);
  assert.equal(live, 17);
  assert.equal(scheduler.getState('kimi').lastError, null);
  await scheduler.poll('kimi', 'localLog');
  assert.equal(totals.at(-1), 317);
});

test('a second missing file on the same day blocks a destructive rebuild', async (t) => {
  const { desktopRoot } = defaultRootsFixture(t);
  const { rescanLocalLogs } = require('../src/main/core/history-sync');
  const store = createStore();
  const now = Date.now();
  writeUsage(desktopRoot, now, 4, 0, 1);
  writeUsage(path.join(desktopRoot, 'b'), now, 1, 0, 1);
  await readLocalLog({ store });
  const before = structuredClone(store.data);
  fs.unlinkSync(path.join(desktopRoot, 'wire.jsonl'));
  await assert.rejects(rescanLocalLogs({
    providerId: 'kimi', store,
    readLocalLog: shadow => readLocalLog({ store: shadow }, { retainAll: true })
  }), { code: 'LOCAL_LOG_SOURCE_INCOMPLETE' });
  assert.deepEqual(store.data, before);
});

test('failure in the second root leaves the first root untouched and restart reads an appended tail once', async (t) => {
  const { oldRoot, desktopRoot } = defaultRootsFixture(t);
  const now = Date.now();
  const store = createStore();
  writeUsage(oldRoot, now, 1, 0, 1);
  writeUsage(desktopRoot, now, 40, 0, 0);
  const file = path.join(desktopRoot, 'wire.jsonl');
  const open = fs.promises.open;
  const fault = t.mock.method(fs.promises, 'open', (name, ...args) => {
    if (name === file) throw new Error('second root failed');
    return open(name, ...args);
  });
  await assert.rejects(readLocalLog({ store }), /second root failed/);
  assert.equal(store.get('localLogCursors.kimi'), undefined);
  assert.equal(store.get('usageDaily'), undefined);
  fault.mock.restore();
  const day = 'kimi:' + localDayStr(now);
  await readLocalLog({ store });
  assert.equal(store.get('usageDaily')[day].total, 42);
  fs.appendFileSync(file, JSON.stringify({ type: 'usage.record', time: now, usage: { inputOther: 42 } }));
  assert.equal((await readLocalLog({ store })).records.length, 0);
  fs.appendFileSync(file, '\n');
  const restart = createStore(structuredClone(store.data));
  assert.equal((await readLocalLog({ store: restart })).records.length, 1);
  assert.equal(restart.get('usageDaily')[day].total, 84);
  assert.equal((await readLocalLog({ store: restart })).records.length, 0);
});

test('offline custom disk is visible separately from quota and keeps the previous offset', async (t) => {
  const { root, desktopRoot } = defaultRootsFixture(t);
  const share = path.join(root, 'moved');
  setShare(desktopConfig(desktopRoot), share);
  writeUsage(DESKTOP_ROOT(), Date.now(), 5, 4, 3);
  const store = createStore();
  const ctx = { store, localLogBoundaries: new Map() };
  const first = await readLocalLog(ctx);
  assert.equal(first.localLogStatus.state, 'ready');
  assert.ok(first.localLogStatus.lastRecordAt);
  const before = structuredClone(store.data);
  const offline = path.join(root, 'offline');
  fs.renameSync(share, offline);
  assert.equal((await readLocalLog(ctx)).localLogStatus.state, 'unavailable');
  assert.deepEqual(store.data, before);
  fs.renameSync(offline, share);
  const back = await readLocalLog(ctx);
  assert.equal(back.localLogStatus.state, 'ready');
  assert.equal(back.records.length, 0);
});

test('a partially copied desktop log cannot replay the prefix or discard the retired cursor', async (t) => {
  const { root, desktopRoot } = defaultRootsFixture(t);
  const now = Date.now();
  const store = createStore();
  writeUsage(desktopRoot, now, 100, 20, 3);
  const file = path.join(desktopRoot, 'wire.jsonl');
  const original = fs.readFileSync(file);
  fs.appendFileSync(file, original);
  await readLocalLog({ store });
  const before = structuredClone(store.data);
  setShare(desktopConfig(desktopRoot), path.join(root, 'in-progress'));
  writeUsage(DESKTOP_ROOT(), now, 100, 20, 3);
  await assert.rejects(readLocalLog({ store }), { code: 'LOCAL_LOG_SOURCE_INCOMPLETE' });
  assert.deepEqual(store.data, before);
  fs.appendFileSync(path.join(DESKTOP_ROOT(), 'wire.jsonl'), original);
  assert.equal((await readLocalLog({ store })).records.length, 0);
  assert.equal(store.get('usageDaily')['kimi:' + localDayStr(now)].total, 246);
});

test('short migrated archives never block another desktop session or replay copied history', async t => {
  const { root, desktopRoot } = defaultRootsFixture(t);
  const now = Date.UTC(2026, 7, 9, 4);
  const store = createStore();
  const oldArchive = path.join(desktopRoot, 'archive');
  writeUsage(oldArchive, now - 5000, 10, 1, 1);
  const line = fs.readFileSync(path.join(oldArchive, 'wire.jsonl'), 'utf8');
  fs.appendFileSync(path.join(oldArchive, 'wire.jsonl'), line.repeat(4));
  writeUsage(path.join(desktopRoot, 'live'), now - 3000, 20, 0, 0);
  await readLocalLog({ store }, { nowMs: now });
  setShare(desktopConfig(desktopRoot), path.join(root, 'new-share'));
  const active = DESKTOP_ROOT();
  fs.cpSync(desktopRoot, active, { recursive: true });
  const archive = path.join(active, 'archive', 'wire.jsonl');
  fs.writeFileSync(archive, line);
  const growth = JSON.stringify({ type: 'usage.record', time: now + 100, usage: { output: 42 } }) + '\n';
  fs.appendFileSync(path.join(active, 'live', 'wire.jsonl'), growth);
  const ctx = { store, localLogBoundaries: new Map() };
  const initial = await readLocalLog(ctx, { nowMs: now });
  assert.equal(initial.localLogStatus.state, 'ready');
  assert.equal(initial.localLogStatus.deferredFiles, 1);
  assert.equal(initial.records.length, 1);
  const day = 'kimi:' + localDayStr(now);
  assert.equal(store.get('usageDaily')[day].total, 122);
  const restarted = { store: createStore(structuredClone(store.data)), localLogBoundaries: new Map() };
  const poll = () => readLocalLog(restarted, { nowMs: now + 200 });
  assert.equal((await poll()).records.length, 0);
  fs.appendFileSync(archive, line + growth);
  const resumed = await poll();
  assert.equal(resumed.records.length, 1);
  assert.equal(restarted.store.get('usageDaily')[day].total, 164);
  assert.equal((await poll()).records.length, 0);
  assert.equal(restarted.store.get('usageDaily')[day].total, 164);
});
