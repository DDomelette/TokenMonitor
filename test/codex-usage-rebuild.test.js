// Task 4: transactional shadow rebuild tests.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { zstdCompressSync } = require('node:zlib');
const { readLocalLog, rolloutIdentity } = require('../src/main/providers/codex/locallog');
const zstdTest = typeof zstdCompressSync === 'function' ? test : test.skip;

const {
  CODEX_ARCHIVE_MIGRATION_KEY,
  buildCodexShadow,
  replaceCodexSnapshot,
  rebuildCodexUsage
} = require('../src/main/providers/codex/rebuild');
const {
  liveStoreConfigPath,
  readStoreProjection,
  verifyCodexArchiveUsage
} = require('../scripts/verify-codex-archive-usage');

const NOW_MS = Date.UTC(2026, 7, 13, 12, 0, 0);
const UUID_ACTIVE = '019fe62f-0000-7000-8000-000000000001';
const UUID_ARCHIVE = '019fe62f-0000-7000-8000-000000000002';

function tokenLine({ ts, input = 0, cached = 0, output = 0, reasoning = 0, total = 0 }) {
  return JSON.stringify({
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        last_token_usage: {
          input_tokens: input,
          cached_input_tokens: cached,
          output_tokens: output,
          reasoning_output_tokens: reasoning,
          total_tokens: total
        }
      }
    },
    timestamp: ts
  });
}

function usageLine(opts) {
  return tokenLine(opts) + '\n';
}

function localDayKey(dateStr) {
  const date = new Date(dateStr);
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function makeTempRoots() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-usage-rebuild-'));
  const sessions = path.join(base, 'sessions');
  const archived = path.join(base, 'archived_sessions');
  fs.mkdirSync(sessions, { recursive: true });
  fs.mkdirSync(archived, { recursive: true });
  return { base, sessions, archived };
}

const EVENTS = {
  A: { ts: '2026-08-09T10:00:00.000Z', input: 10, cached: 1, output: 2, reasoning: 3, total: 16 },
  B: { ts: '2026-08-10T10:00:00.000Z', input: 20, cached: 2, output: 3, reasoning: 4, total: 29 },
  C: { ts: '2026-08-10T11:00:00.000Z', input: 30, cached: 3, output: 4, reasoning: 5, total: 42 },
  OLD: { ts: '2026-07-20T10:00:00.000Z', input: 40, cached: 4, output: 5, reasoning: 6, total: 55 }
};

// ---------------------------------------------------------------------------
// Step 1: full-rebuild dedupe.
// ---------------------------------------------------------------------------

test('buildCodexShadow rebuilds both roots counting each event once', async () => {
  const { base, sessions, archived } = makeTempRoots();
  try {
    const activeContent = usageLine(EVENTS.A) + usageLine(EVENTS.B) + usageLine(EVENTS.A) + usageLine(EVENTS.OLD);
    const archiveContent = usageLine(EVENTS.B) + usageLine(EVENTS.C);
    const activeFile = path.join(sessions, `rollout-2026-08-09T10-00-00-${UUID_ACTIVE}.jsonl`);
    const archiveFile = path.join(archived, `rollout-2026-08-10T10-00-00-${UUID_ARCHIVE}.jsonl`);
    fs.writeFileSync(activeFile, activeContent);
    fs.writeFileSync(archiveFile, archiveContent);

    const shadow = await buildCodexShadow({
      activeRoot: sessions,
      archiveRoot: archived,
      nowMs: NOW_MS,
      maxBytesPerScan: 1
    });

    const dayA = localDayKey(EVENTS.A.ts);
    const dayB = localDayKey(EVENTS.B.ts);
    const dayOld = localDayKey(EVENTS.OLD.ts);

    assert.deepEqual(shadow.usageDaily, {
      [`codex:${dayA}`]: { input: 10, cached: 1, output: 2, total: 16 },
      [`codex:${dayB}`]: { input: 50, cached: 5, output: 7, total: 71 },
      [`codex:${dayOld}`]: { input: 40, cached: 4, output: 5, total: 55 }
    });

    assert.equal(shadow.summary.duplicates, 2);
    assert.equal(shadow.summary.records, 4);
    assert.equal(shadow.summary.daysRebuilt, 3);
    assert.ok(shadow.summary.passes > 1, 'small byte budget should force several passes');
    assert.ok(shadow.summary.bytesRead > 0);

    // The older-than-retention date must still be present; rebuild ignores historyDays.
    assert.ok(shadow.usageDaily[`codex:${dayOld}`]);

    // Final cursors point to EOF for both identities.
    assert.equal(shadow.cursors[UUID_ACTIVE].offset, Buffer.byteLength(activeContent));
    assert.equal(shadow.cursors[UUID_ARCHIVE].offset, Buffer.byteLength(archiveContent));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Step 2: static idempotence.
// ---------------------------------------------------------------------------

test('buildCodexShadow is deterministic across two fresh runs', async () => {
  const { base, sessions, archived } = makeTempRoots();
  try {
    fs.writeFileSync(path.join(sessions, `rollout-${UUID_ACTIVE}.jsonl`),
      usageLine(EVENTS.A) + usageLine(EVENTS.B));
    fs.writeFileSync(path.join(archived, `rollout-${UUID_ARCHIVE}.jsonl`),
      usageLine(EVENTS.C));

    const options = { activeRoot: sessions, archiveRoot: archived, nowMs: NOW_MS, maxBytesPerScan: 1 };
    const first = await buildCodexShadow(options);
    const second = await buildCodexShadow(options);

    assert.deepEqual(first, second);
    // No timing field should be added to the summary.
    assert.deepEqual(
      Object.keys(first.summary).sort(),
      ['bytesRead', 'daysRebuilt', 'duplicates', 'earliestDate', 'passes', 'records']
    );
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Step 3: Codex-only snapshot replacement.
// ---------------------------------------------------------------------------

function makeCloneStore(seed) {
  let backing = JSON.parse(JSON.stringify(seed));
  let writes = 0;
  return {
    get(key) { return key.split('.').reduce((value, part) => value?.[part], backing); },
    get writes() { return writes; },
    get backing() { return backing; },
    get store() { return JSON.parse(JSON.stringify(backing)); },
    set store(value) {
      writes += 1;
      backing = JSON.parse(JSON.stringify(value));
    }
  };
}

zstdTest('Codex 两个目录的压缩和普通日志跨批次去重，恢复普通文件后按解压前的逻辑位置续读', async t => {
  const { base, sessions, archived } = makeTempRoots();
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const active = 'rollout-' + UUID_ACTIVE + '.jsonl';
  const archive = 'rollout-' + UUID_ARCHIVE + '.jsonl';
  const plain = usageLine(EVENTS.A) + usageLine(EVENTS.B);
  // 超长行之后仍能解析跨解压块的多字节 JSON。
  const old = 'x'.repeat(327679) + '\n' + JSON.stringify({
    note: '测试'.repeat(12000), ...JSON.parse(usageLine(EVENTS.OLD))
  }) + '\n';
  const zipped = zstdCompressSync(old);
  fs.writeFileSync(path.join(sessions, active), plain);
  fs.writeFileSync(path.join(archived, active + '.zst'), zstdCompressSync(plain));
  fs.writeFileSync(path.join(sessions, archive + '.zst'), zipped);
  const day = 'codex:' + localDayKey(EVENTS.OLD.ts);
  const store = makeCloneStore({
    providers: { codex: { localLogRoot: sessions, archivedLogRoot: archived } },
    usageDaily: { [day]: { input: 40, cached: 4, output: 5, total: 55 } },
    localLogMigrations: { codexArchiveUuidCursorV1: true },
    localLogCursors: { codex: { [UUID_ARCHIVE]: { offset: Buffer.byteLength(old) } } }
  });
  const options = { store, activeRoot: sessions, archiveRoot: archived, nowMs: NOW_MS, maxBytesPerScan: 1 };
  const result = await rebuildCodexUsage(options);
  assert.ok(result.passes > 1);
  assert.equal(result.compressedFiles, 2);
  assert.equal(result.duplicates, 2);
  assert.equal(result.records, 3);
  assert.equal(result.daysRebuilt, 3);
  assert.equal(store.get('usageDaily')[day].total, 55);
  assert.equal(store.get('usageDaily')['codex:' + localDayKey(EVENTS.B.ts)].total, 29);
  const cursors = store.get('localLogCursors.codex');
  assert.equal(Object.keys(cursors).length, 2);
  assert.equal(cursors[UUID_ARCHIVE].offset, Buffer.byteLength(old));
  assert.equal(rolloutIdentity('rollout-legacy.jsonl.zst'), 'rollout-legacy.jsonl');
  assert.deepEqual(await rebuildCodexUsage(options), result);
  assert.deepEqual(fs.readFileSync(path.join(sessions, archive + '.zst')), zipped);
  assert.equal(fs.existsSync(path.join(sessions, archive)), false);
  fs.unlinkSync(path.join(sessions, archive + '.zst'));
  fs.writeFileSync(path.join(archived, archive), old + usageLine(EVENTS.C));
  assert.equal((await readLocalLog({ store }, { nowMs: NOW_MS })).records.length, 1);
  assert.equal((await readLocalLog({ store }, { nowMs: NOW_MS })).records.length, 0);
  assert.equal(store.get('usageDaily')['codex:' + localDayKey(EVENTS.B.ts)].total, 71);
});

test('压缩帧检查可跨任意读取边界，必须读完末块、校验和及后续帧', () => {
  const { createFrameValidator } = require('../src/main/providers/codex/compressed');
  // 构造块边界，校验和内容由原生解码器负责。第一帧含原始块和 RLE 末块。
  const magic = [0x28, 0xb5, 0x2f, 0xfd];
  const first = Buffer.from([...magic, 0x24, 6, 16, 0, 0, 65, 66, 35, 0, 0, 67, 0, 0, 0, 0]);
  const second = Buffer.from([...magic, 0x20, 0, 1, 0, 0]);
  const both = Buffer.concat([first, second]);
  function check(bytes, size) {
    const frame = createFrameValidator();
    for (const value of bytes) frame.check(Buffer.from([value]));
    frame.finish(size);
  }
  check(both, 6);
  assert.throws(() => check(both, 5), /Incomplete/);
  for (let length = 0; length < both.length; length++) {
    if (length === first.length) continue;
    assert.throws(() => check(both.subarray(0, length), 6), /Incomplete/);
  }
});

zstdTest('Codex 流式压缩未声明原始长度时，截断末块仍须拒绝整次提交', async t => {
  const { base, sessions, archived } = makeTempRoots();
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const file = path.join(archived, 'rollout-stream.jsonl.zst');
  const compressor = require('node:zlib').createZstdCompress();
  const chunks = [];
  compressor.on('data', chunk => chunks.push(chunk));
  const done = require('node:events').once(compressor, 'end');
  for (let i = 0; i < 1500; i++) compressor.write(usageLine({ ...EVENTS.A, total: i + 1 }));
  compressor.end(usageLine(EVENTS.B));
  await done;
  const data = Buffer.concat(chunks);
  assert.equal(data[4] & 0xe0, 0, '流式帧头应省略原始长度');
  const store = makeCloneStore({});
  const sync = () => rebuildCodexUsage({ store, activeRoot: sessions, archiveRoot: archived, nowMs: NOW_MS });
  // 部分 Node 版本会再写入一个 9 字节的空帧，同时验证截断数据块和截断流尾。
  for (const cut of [12, 1]) {
    fs.writeFileSync(file, data.subarray(0, -cut));
    await assert.rejects(sync(), { code: 'CODEX_ZSTD_INVALID' });
  }
  assert.equal(store.writes, 0);
  fs.writeFileSync(file, data);
  assert.equal((await sync()).records, 1501);
  assert.equal(store.writes, 1);
});

zstdTest('Codex 压缩归档损坏或截断时整次重建不提交', async t => {
  const { base, sessions, archived } = makeTempRoots();
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const store = makeCloneStore({ usageDaily: { 'codex:2026-08-09': { total: 16 } } });
  fs.writeFileSync(path.join(sessions, 'rollout-a.jsonl'), usageLine(EVENTS.A));
  for (const data of [Buffer.from('bad header'), zstdCompressSync(usageLine(EVENTS.B)).subarray(0, -1)]) {
    fs.writeFileSync(path.join(archived, 'rollout-b.jsonl.zst'), data);
    await assert.rejects(rebuildCodexUsage({ store, activeRoot: sessions, archiveRoot: archived, nowMs: NOW_MS }),
      { code: 'CODEX_ZSTD_INVALID' });
    assert.equal(store.writes, 0);
  }
});

test('replaceCodexSnapshot swaps only codex rows in a single store assignment', () => {
  assert.equal(CODEX_ARCHIVE_MIGRATION_KEY, 'localLogMigrations.codexArchiveUuidCursorV1');

  const legacyCursor = { '/legacy/path/rollout-1.jsonl': { offset: 500 } };
  const kimiCursor = { '/kimi/path.jsonl': { offset: 12 } };
  const seed = {
    usageDaily: {
      'codex:2026-08-09': { input: 1, cached: 2, output: 3, total: 6 },
      'codex:2026-08-10': { input: 9, cached: 8, output: 7, total: 24 },
      'deepseek:2026-08-09': { input: 100, cached: 0, output: 0, total: 100, models: [] },
      'kimi:2026-08-09': { input: 50, cached: 0, output: 0, total: 50 }
    },
    localLogCursors: { codex: legacyCursor, kimi: kimiCursor },
    localLogMigrations: { kimiSomeMigration: true, codexArchiveUuidCursorV1: false },
    settings: { theme: 'dark' },
    providers: { deepseek: { apiKey: 'secret-api-key' }, kimi: { some: 'value' } },
    data: { historyDays: 7 }
  };

  const store = makeCloneStore(seed);
  const uuidCursor = {
    [UUID_ACTIVE]: {
      offset: 99,
      mtimeMs: 1,
      size: 99,
      headBytes: 0,
      headFingerprint: null,
      lastEventFingerprint: null
    }
  };
  const shadow = {
    usageDaily: {
      'codex:2026-08-11': { input: 11, cached: 12, output: 13, total: 36 },
      'codex:2026-08-12': { input: 21, cached: 22, output: 23, total: 66 }
    },
    cursors: uuidCursor,
    summary: { daysRebuilt: 2, earliestDate: '2026-08-11', passes: 1, records: 2, duplicates: 0, bytesRead: 123 }
  };

  replaceCodexSnapshot(store, shadow);

  assert.equal(store.writes, 1);

  const result = store.backing;
  assert.equal(result.usageDaily['codex:2026-08-09'], undefined);
  assert.equal(result.usageDaily['codex:2026-08-10'], undefined);
  assert.deepEqual(result.usageDaily, {
    'deepseek:2026-08-09': seed.usageDaily['deepseek:2026-08-09'],
    'kimi:2026-08-09': seed.usageDaily['kimi:2026-08-09'],
    'codex:2026-08-11': shadow.usageDaily['codex:2026-08-11'],
    'codex:2026-08-12': shadow.usageDaily['codex:2026-08-12']
  });
  assert.deepEqual(result.localLogCursors.codex, uuidCursor);
  assert.deepEqual(result.localLogCursors.kimi, kimiCursor);
  assert.equal(result.localLogMigrations.codexArchiveUuidCursorV1, true);
  assert.equal(result.localLogMigrations.kimiSomeMigration, true);
  assert.deepEqual(result.settings, { theme: 'dark' });
  assert.deepEqual(result.providers.deepseek, { apiKey: 'secret-api-key' });
  assert.deepEqual(result.providers.kimi, { some: 'value' });
  assert.deepEqual(result.data, { historyDays: 7 });
});

// ---------------------------------------------------------------------------
// Step 4: scan/commit failure behavior.
// ---------------------------------------------------------------------------

function makeThrowingStore(seed) {
  const backing = JSON.parse(JSON.stringify(seed));
  const original = JSON.parse(JSON.stringify(seed));
  return {
    backing,
    original,
    get store() { return backing; },
    set store(value) { throw new Error('commit exploded'); }
  };
}

test('a failing scan never invokes the store setter', async () => {
  const seed = { usageDaily: { 'deepseek:2026-08-09': { input: 1, cached: 0, output: 0, total: 1 } } };
  const store = makeCloneStore(seed);
  let calls = 0;
  const scanBatch = async () => {
    calls += 1;
    if (calls === 1) return { records: [], complete: false, bytesRead: 10 };
    throw new Error('scan exploded');
  };

  await assert.rejects(
    rebuildCodexUsage({ store, activeRoot: '/a', archiveRoot: '/b', nowMs: NOW_MS, maxPasses: 100, scanBatch }),
    /scan exploded/
  );

  assert.equal(store.writes, 0);
  assert.deepEqual(store.backing, seed);
});

test('a throwing store setter leaves the original snapshot untouched', async () => {
  const { base, sessions, archived } = makeTempRoots();
  try {
    fs.writeFileSync(path.join(sessions, `rollout-${UUID_ACTIVE}.jsonl`), usageLine(EVENTS.A));

    const seed = { usageDaily: { 'deepseek:2026-08-09': { input: 1, cached: 0, output: 0, total: 1 } } };
    const store = makeThrowingStore(seed);

    await assert.rejects(
      rebuildCodexUsage({ store, activeRoot: sessions, archiveRoot: archived, nowMs: NOW_MS, maxBytesPerScan: 4096 }),
      /commit exploded/
    );

    assert.deepEqual(store.backing, store.original);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('rebuild failure message leaks no rollout content or private path', async () => {
  const { base, sessions, archived } = makeTempRoots();
  try {
    const secretMarker = 987654321;
    fs.writeFileSync(path.join(sessions, `rollout-${UUID_ACTIVE}.jsonl`),
      usageLine({ ts: EVENTS.A.ts, input: 1, total: secretMarker }));

    const store = makeThrowingStore({ usageDaily: {} });

    await assert.rejects(
      rebuildCodexUsage({ store, activeRoot: sessions, archiveRoot: archived, nowMs: NOW_MS, maxBytesPerScan: 4096 }),
      (error) => {
        assert.ok(!error.message.includes(String(secretMarker)), 'must not leak rollout content');
        assert.ok(!error.message.includes(base), 'must not leak the full private path');
        return true;
      }
    );
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('buildCodexShadow throws LOCAL_LOG_RESCAN_INCOMPLETE with safe counters when exhausted', async () => {
  const scanBatch = async () => ({ records: [], complete: false, bytesRead: 7 });

  await assert.rejects(
    buildCodexShadow({ activeRoot: '/a', archiveRoot: '/b', nowMs: NOW_MS, maxPasses: 2, scanBatch }),
    (error) => {
      assert.equal(error.code, 'LOCAL_LOG_RESCAN_INCOMPLETE');
      assert.equal(error.passes, 2);
      assert.equal(error.bytesRead, 14);
      assert.ok(!error.message.includes('/a'));
      assert.ok(!error.message.includes('/b'));
      return true;
    }
  );
});

// ---------------------------------------------------------------------------
// Task 7: read-only local acceptance verifier.
// ---------------------------------------------------------------------------

function makeHostileStoreProjection(usageDaily) {
  const projection = { usageDaily };
  Object.defineProperty(projection, 'store', {
    enumerable: false,
    set() { throw new Error('STORE_MUTATION'); }
  });
  projection.set = () => { throw new Error('STORE_MUTATION'); };
  projection.delete = () => { throw new Error('STORE_MUTATION'); };
  return projection;
}

test('verifyCodexArchiveUsage is read-only and returns exact totals', async () => {
  const { base, sessions, archived } = makeTempRoots();
  try {
    fs.writeFileSync(path.join(sessions, `rollout-${UUID_ACTIVE}.jsonl`), usageLine(EVENTS.A));
    fs.writeFileSync(path.join(archived, `rollout-${UUID_ARCHIVE}.jsonl`),
      usageLine(EVENTS.B) + usageLine(EVENTS.C));

    const dayA = localDayKey(EVENTS.A.ts);
    const dayB = localDayKey(EVENTS.B.ts);
    const hostile = makeHostileStoreProjection({
      [`codex:${dayA}`]: { total: 16 },
      [`codex:${dayB}`]: { total: 71 }
    });

    const result = await verifyCodexArchiveUsage({
      activeRoot: sessions,
      archiveRoot: archived,
      nowMs: NOW_MS,
      storeProjection: hostile
    });

    assert.equal(result.files, 2);
    assert.equal(result.uniqueEvents, 3);
    assert.equal(result.duplicateEvents, 0);
    assert.equal(result.daily[`codex:${dayA}`].total, 16);
    assert.equal(result.daily[`codex:${dayB}`].total, 71);

    assert.equal(result.comparedStoreDaily[dayA].match, true);
    assert.equal(result.comparedStoreDaily[dayB].match, true);
    assert.equal(result.comparedStoreDaily[dayB].total, 71);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('verifyCodexArchiveUsage flags mismatch without mutating the projection', async () => {
  const { base, sessions, archived } = makeTempRoots();
  try {
    fs.writeFileSync(path.join(sessions, `rollout-${UUID_ACTIVE}.jsonl`), usageLine(EVENTS.A));

    const dayA = localDayKey(EVENTS.A.ts);
    const hostile = makeHostileStoreProjection({ [`codex:${dayA}`]: { total: 999 } });

    const result = await verifyCodexArchiveUsage({
      activeRoot: sessions,
      archiveRoot: archived,
      nowMs: NOW_MS,
      storeProjection: hostile,
      date: dayA
    });

    assert.equal(result.comparedStoreDaily[dayA].match, false);
    assert.equal(result.comparedStoreDaily[dayA].total, 16);
    assert.equal(result.comparedStoreDaily[dayA].storeTotal, 999);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('verifyCodexArchiveUsage reports physical rollout files when one identity exists in both roots', async () => {
  const { base, sessions, archived } = makeTempRoots();
  try {
    const name = `rollout-${UUID_ACTIVE}.jsonl`;
    const line = usageLine(EVENTS.A);
    fs.writeFileSync(path.join(sessions, name), line);
    fs.writeFileSync(path.join(archived, name), line);

    const result = await verifyCodexArchiveUsage({
      activeRoot: sessions,
      archiveRoot: archived,
      nowMs: NOW_MS
    });

    assert.equal(result.files, 2);
    assert.equal(result.uniqueEvents, 1);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('readStoreProjection rejects the live encrypted config before reading it', () => {
  assert.throws(
    () => readStoreProjection(liveStoreConfigPath()),
    (error) => error && error.code === 'LIVE_STORE_PROJECTION_FORBIDDEN'
  );
});

test('readStoreProjection never reads an encryption key', () => {
  assert.throws(
    () => readStoreProjection(path.join(os.tmpdir(), '.key')),
    (error) => error && error.code === 'STORE_PROJECTION_KEY_FORBIDDEN'
  );
});

test('empty active and archive roots cannot erase a previously recorded day', async (t) => {
  const { base, sessions, archived } = makeTempRoots();
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const seed = { usageDaily: { 'codex:2026-08-09': { total: 555 } } };
  const store = makeCloneStore(seed);
  await assert.rejects(rebuildCodexUsage({ store, activeRoot: sessions, archiveRoot: archived, nowMs: NOW_MS }),
    { code: 'LOCAL_LOG_SOURCE_INCOMPLETE' });
  assert.equal(store.writes, 0);
  assert.deepEqual(store.backing, seed);
});

test('Codex 来源齐全时允许修正旧版会话重放，缺失旧日时仍保护全部统计', async t => {
  const { base, sessions, archived } = makeTempRoots();
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const first = path.join(sessions, `rollout-${UUID_ACTIVE}.jsonl`);
  const second = path.join(archived, `rollout-${UUID_ARCHIVE}.jsonl`);
  fs.writeFileSync(first, usageLine(EVENTS.B));
  const store = makeCloneStore({ usageDaily: { 'kimi:2026-08-09': { total: 1 } } });
  const sync = () => rebuildCodexUsage({ store, activeRoot: sessions, archiveRoot: archived, nowMs: NOW_MS });
  await sync();
  const daily = store.backing.usageDaily;
  daily['codex:2026-08-09'] = { input: 10, cached: 1, output: 2, total: 16 };
  daily['codex:2026-08-10'] = { input: 40, cached: 4, output: 6, total: 58 };
  const before = structuredClone(store.backing);
  await assert.rejects(sync(), { code: 'LOCAL_LOG_SOURCE_INCOMPLETE', coverage: { missingDays: 1 } });
  assert.deepEqual(store.backing, before);
  fs.writeFileSync(second, usageLine(EVENTS.A));
  const result = await sync();
  assert.equal(result.reducedDays, 1);
  assert.equal(result.daysRebuilt, 2);
  assert.equal(store.backing.usageDaily['codex:2026-08-10'].total, 29);
  assert.equal(store.backing.usageDaily['kimi:2026-08-09'].total, 1);
  assert.equal((await sync()).reducedDays, undefined);
});

test('Codex 离线会话保留 UUID 位置，恢复后不会重放，文件截断和空扫描仍拒绝提交', async t => {
  const { readLocalLog } = require('../src/main/providers/codex/locallog');
  const { base, sessions, archived } = makeTempRoots();
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const first = path.join(sessions, `rollout-${UUID_ACTIVE}.jsonl`);
  const second = path.join(archived, `rollout-${UUID_ARCHIVE}.jsonl`);
  fs.writeFileSync(first, usageLine(EVENTS.B));
  fs.writeFileSync(second, usageLine(EVENTS.C));
  const store = makeCloneStore({ providers: { codex: { localLogRoot: sessions, archivedLogRoot: archived } } });
  const sync = () => rebuildCodexUsage({ store, activeRoot: sessions, archiveRoot: archived, nowMs: NOW_MS });
  const poll = () => readLocalLog({ store }, { nowMs: NOW_MS });
  await sync();
  fs.unlinkSync(first);
  await poll();
  await assert.rejects(sync(), { code: 'LOCAL_LOG_SOURCE_INCOMPLETE', coverage: { missingFiles: 1 } });
  assert.equal(store.backing.usageDaily['codex:2026-08-10'].total, 71);
  fs.writeFileSync(first, usageLine(EVENTS.B));
  assert.equal((await poll()).records.length, 0);
  assert.equal((await sync()).daysRebuilt, 1);
  const before = structuredClone(store.backing);
  fs.writeFileSync(first, '');
  await assert.rejects(sync(), { code: 'LOCAL_LOG_SOURCE_INCOMPLETE', coverage: { shortenedFiles: 1 } });
  assert.equal((await poll()).shortenedFiles, 1);
  assert.deepEqual(store.backing, before);
  fs.writeFileSync(first, usageLine(EVENTS.B));
  assert.equal((await poll()).records.length, 0);
  assert.equal(store.backing.usageDaily['codex:2026-08-10'].total, 71);
  const restored = structuredClone(store.backing);
  fs.unlinkSync(first);
  fs.unlinkSync(second);
  await assert.rejects(sync(), { code: 'LOCAL_LOG_SOURCE_INCOMPLETE', coverage: { missingDays: 1, missingFiles: 2 } });
  assert.deepEqual(store.backing, restored);
});
