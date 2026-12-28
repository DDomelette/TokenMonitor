const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHistorySyncService } = require('../src/main/core/history-sync-service');

const now = Date.UTC(2026, 7, 14, 2);
const day = '2026-08-14';
const sources = {
  codex: {
    file: 'rollout-test.jsonl',
    event: i => ({ type: 'event_msg', timestamp: new Date(now + i).toISOString(),
      payload: { type: 'token_count', info: { last_token_usage: { total_tokens: i } } } })
  },
  dsh: {
    file: 'usage-' + day + '.jsonl',
    event: i => ({ v: 1, time: now + i, sessionId: 's1', model: 'deepseek-v4-pro',
      inputTokens: i, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 })
  },
  kimi: {
    file: 'wire.jsonl',
    event: i => ({ type: 'usage.record', time: now + i, usage: { inputOther: i } })
  }
};

for (const [id, source] of Object.entries(sources)) {
  test(id + ' 重建拒绝截断来源后，自动轮询不能重放已记账前缀，恢复后只追加新行', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-prefix-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const file = path.join(root, source.file);
    const line = i => JSON.stringify(source.event(i)) + '\n';
    const data = {
      providers: { [id]: { localLogRoot: root, telemetryRoot: root } },
      localLogMigrations: { codexArchiveUuidCursorV1: true, kimiTotalIncludesCached: true }
    };
    const store = {
      store: data,
      get(key) { return key.split('.').reduce((obj, part) => obj?.[part], this.store); },
      set(key, value) { this.store[key] = value; }
    };
    const provider = require('../src/main/providers/' + id);
    const poll = () => provider.readLocalLog({ store }, { nowMs: now + 100 });
    fs.writeFileSync(file, line(1) + line(2));
    await poll();
    const previous = structuredClone(store.store);
    fs.writeFileSync(file, line(1));
    const sync = createHistorySyncService({
      store, registry: { get: name => name === id ? provider : null },
      scheduler: { pollAll: poll }
    });
    const summary = await sync();
    assert.equal(summary[id].errorCode, 'LOCAL_LOG_SOURCE_INCOMPLETE');
    assert.deepEqual(store.store.usageDaily, previous.usageDaily);
    assert.deepEqual(store.store.usageDailyCost, previous.usageDailyCost);
    assert.deepEqual(store.store.localLogCursors, previous.localLogCursors);
    fs.writeFileSync(file, line(1) + line(2) + line(3));
    assert.equal((await poll()).records.length, 1);
    assert.equal(store.store.usageDaily[id + ':' + day].total, 6);
    assert.equal((await poll()).records.length, 0);
  });
}
