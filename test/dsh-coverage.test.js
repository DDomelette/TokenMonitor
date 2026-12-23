const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const dsh = require('../src/main/providers/dsh');
const { createIngestApply } = require('../src/main/providers/dsh/ingest/apply');
const { deriveDshRootId, shouldPollDshLocalLog } = require('../src/main/core/dsh-collection-mode');
const { effectiveDshDayTotal, effectiveUsageDaily, effectiveUsageDailyCost } = require('../src/main/core/dsh-usage-merge');
const { rescanLocalLogs } = require('../src/main/core/history-sync');
const { sanitizeSettings } = require('../src/main/core/settings-security');
const day = '2026-08-14';
const key = 'dsh:' + day;
const nowMs = Date.parse(day + 'T04:00:00Z');
const row = { v: 1, time: nowMs, sessionId: 's1', model: 'deepseek-v4-pro', inputTokens: 40, outputTokens: 2 };

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-coverage-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let snapshot = { providers: { dsh: { telemetryRoot: root } }, data: { historyDays: 30 } };
  const io = { reads: 0, writes: 0 };
  const store = {
    get store() { io.reads++; return structuredClone(snapshot); },
    set store(value) { io.writes++; snapshot = value; },
    get(k) { io.reads++; return k.split('.').reduce((obj, part) => obj?.[part], snapshot); }
  };
  const apply = createIngestApply({ store, now: () => nowMs });
  const push = (rows, id = 'a', dir = root) => apply.handle({
    sourceId: 'host', rootId: deriveDshRootId(dir), sentAt: nowMs, rows, batchId: 'sha256:' + id.repeat(64)
  });
  const local = async (rows) => {
    fs.appendFileSync(path.join(root, 'usage-' + day + '.jsonl'), rows.map(r => JSON.stringify(r) + '\n').join(''));
    return dsh.readLocalLog({ store }, { nowMs });
  };
  const rebuild = () => rescanLocalLogs({
    store, providerId: 'dsh',
    readLocalLog: shadow => dsh.readLocalLog({ store: shadow }, { retainAll: true, nowMs })
  });
  return { root, store, push, local, rebuild, io };
}

test('push lease expiry, retry and full rebuild preserve the same roots multiplicity and cost', async t => {
  const { root, store, push, local, rebuild } = fixture(t);
  await push([row]);
  const cost = effectiveUsageDailyCost(store)[key];
  assert.ok(cost > 0);
  assert.equal(shouldPollDshLocalLog(store, root, nowMs), false);
  assert.equal(shouldPollDshLocalLog(store, root, nowMs + 600001), true);
  await local([row]);
  assert.equal(effectiveDshDayTotal(store, day), 42);
  assert.equal(effectiveUsageDailyCost(store)[key], cost);
  await local([row]);
  assert.equal(effectiveUsageDaily(store)[key].total, 84);
  await push([row], 'b');
  assert.equal((await push([row], 'b')).duplicates, 1);
  await rebuild();
  await rebuild();
  assert.equal(effectiveDshDayTotal(store, day), 84);
  assert.equal(effectiveUsageDailyCost(store)[key], 2 * cost);
  assert.equal(sanitizeSettings(store.store).dshCoverage, undefined);
});

test('local first, distinct roots, partial overlap and different attempts stay distinct', async t => {
  const { root, store, push, local } = fixture(t);
  await local([row, row]);
  await push([row, { ...row, sessionId: 's2' }]);
  await push([row], 'c', root + '-another');
  assert.equal(effectiveDshDayTotal(store, day), 168);
  assert.deepEqual(effectiveUsageDaily(store)[key], { input: 160, output: 8, cached: 0, total: 168 });
});

test('push and dashboard each read one snapshot, idle telemetry does not write', async t => {
  const { store, push, local, io } = fixture(t);
  await push([row]);
  assert.deepEqual(io, { reads: 1, writes: 1 });
  assert.equal(effectiveDshDayTotal(store, day), 42);
  assert.deepEqual(io, { reads: 2, writes: 1 });
  await local([row]);
  assert.deepEqual(io, { reads: 4, writes: 2 });
  await dsh.readLocalLog({ store }, { nowMs });
  assert.deepEqual(io, { reads: 5, writes: 2 });
});
