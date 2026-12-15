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
