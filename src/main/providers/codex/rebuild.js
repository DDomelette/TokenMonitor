const { incompleteSource, cursorGaps } = require('../../core/log-state');
// Codex 归档日志用量的事务性影子重建。
// 先在独立内存影子 store 中联合扫描活动/归档两个目录,得到完整 codex:* 日汇总与
// UUID 游标,再通过一次 `store.store = nextStore` 提交,绝不分步写入。
const { rollupDaily } = require('../../core/locallog');
const { mergeDailyUsage } = require('../../core/daily-usage');
const { scanCodexLogBatch, rolloutIdentity } = require('./locallog');

const CODEX_ARCHIVE_MIGRATION_KEY = 'localLogMigrations.codexArchiveUuidCursorV1';
const CODEX_MIGRATION_FIELD = 'codexArchiveUuidCursorV1';
const CURSOR_KEY = 'localLogCursors.codex';
const USAGE_DAILY_KEY = 'usageDaily';
const CODEX_PREFIX = 'codex:';
const MAX_CODEX_REBUILD_PASSES = 10000;
// 大型历史重建减少目录重复枚举。每次文件读取仍限于小块，块之间让出事件循环。
const REBUILD_SCAN_BYTES = 32 * 1024 * 1024;

function positiveInteger(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}

// 最小内存影子 store:平铺点号键,get/set 只按完整键读写,供扫描器复用。
function makeShadowStore(initial) {
  const data = Object.assign({}, initial);
  return {
    get(key) { return data[key]; },
    set(key, value) { data[key] = value; },
    data
  };
}

function buildSummary(usageDaily, passes, records, diagnostics, bytesRead) {
  const dayRe = /^codex:(\d{4}-\d{2}-\d{2})$/;
  let daysRebuilt = 0;
  let earliestDate = null;
  Object.keys(usageDaily || {}).forEach((key) => {
    const match = dayRe.exec(key);
    if (match) {
      daysRebuilt += 1;
      if (!earliestDate || match[1] < earliestDate) earliestDate = match[1];
    }
  });
  return {
    daysRebuilt,
    earliestDate,
    passes,
    records,
    duplicates: (diagnostics && diagnostics.duplicateEvent) || 0,
    bytesRead
  };
}

// 联合扫描活动/归档目录,在影子 store 上完成全量事件级去重重建。
// 返回 { usageDaily, cursors, summary },全程不接触真实 store。
async function buildCodexShadow({
  activeRoot,
  archiveRoot,
  nowMs,
  chunkBytes,
  maxBytesPerScan = REBUILD_SCAN_BYTES,
  maxPasses,
  scanBatch,
  onProgress
}) {
  const shadow = makeShadowStore({
    [USAGE_DAILY_KEY]: {},
    [CURSOR_KEY]: {},
    [CODEX_ARCHIVE_MIGRATION_KEY]: true,
    'providers.codex.localLogRoot': activeRoot,
    'providers.codex.archivedLogRoot': archiveRoot
  });

  const scan = scanBatch || scanCodexLogBatch;
  const limit = positiveInteger(maxPasses, MAX_CODEX_REBUILD_PASSES);
  const seenFingerprints = new Set();
  const diagnostics = {};

  let passes = 0;
  let records = 0;
  let bytesRead = 0;
  let compressedFiles = 0;
  let complete = false;

  // 归档按文件汇总，不将全部解压后的事件留在最后一批中。
  function aggregate(rows) {
    records += rows.length;
    if (rows.length) shadow.set(
      USAGE_DAILY_KEY,
      mergeDailyUsage(shadow.get(USAGE_DAILY_KEY), rollupDaily(rows, diagnostics, nowMs))
    );
  }

  while (passes < limit) {
    passes += 1;
    const before = records;
    const batch = await scan({
      store: shadow,
      mode: 'uuid',
      diagnostics,
      nowMs,
      chunkBytes,
      maxBytesPerScan,
      seenFingerprints,
      includeCompressed: true,
      onCompressedFile(count, rows) {
        aggregate(rows);
        compressedFiles = count;
        onProgress?.({ stage: 'codex', detail: '已读取 ' + count + ' 个压缩日志' });
      }
    });
    aggregate(batch?.records || []);
    bytesRead += Number(batch && batch.bytesRead) || 0;

    complete = !!(batch && batch.complete);
    if (typeof onProgress === 'function') {
      onProgress({ stage: 'codex', detail: 'pass ' + passes + ', +' + (records - before), passes, records, bytesRead, complete });
    }
    if (complete) break;
  }

  if (!complete) {
    const error = new Error('Codex local log rebuild incomplete');
    error.code = 'LOCAL_LOG_RESCAN_INCOMPLETE';
    error.providerId = 'codex';
    error.passes = passes;
    error.records = records;
    error.bytesRead = bytesRead;
    throw error;
  }

  const usageDaily = shadow.get(USAGE_DAILY_KEY) || {};
  const cursors = shadow.get(CURSOR_KEY) || {};
  return {
    usageDaily,
    cursors,
    summary: { ...buildSummary(usageDaily, passes, records, diagnostics, bytesRead),
      ...(compressedFiles ? { compressedFiles } : {}) }
  };
}

function cloneStoreData(value) {
  if (value === undefined || value === null) return {};
  return JSON.parse(JSON.stringify(value));
}

// 提交影子重建:读取提交瞬间的最新 store.store,只替换 codex:* 与 Codex 游标/
// 迁移标记,其它行原样保留,并通过一次 `store.store = nextStore` 原子写入。
function replaceCodexSnapshot(store, shadow, verifyCoverage = false) {
  const nextStore = cloneStoreData(store && store.store);

  const usageDaily = nextStore[USAGE_DAILY_KEY]
    && typeof nextStore[USAGE_DAILY_KEY] === 'object'
    ? nextStore[USAGE_DAILY_KEY]
    : {};
  let reducedDays = 0;
  if (verifyCoverage) {
    const gaps = cursorGaps(nextStore.localLogCursors?.codex, shadow.cursors, { identity: rolloutIdentity });
    let missingDays = 0;
    for (const [key, saved] of Object.entries(usageDaily)) {
      if (!key.startsWith(CODEX_PREFIX)) continue;
      if (!Object.hasOwn(shadow.usageDaily, key)) missingDays++;
      else if (shadow.usageDaily[key].total < saved?.total) reducedDays++;
    }
    // 覆盖完整时允许去重重算下调旧值。真正缺失的日期、文件或截断仍阻止整次提交。
    if (missingDays || gaps.missingFiles || gaps.shortenedFiles || gaps.deferredFiles) {
      throw incompleteSource('codex', { missingDays, ...gaps });
    }
  }
  Object.keys(usageDaily).forEach((key) => {
    if (key.indexOf(CODEX_PREFIX) === 0) delete usageDaily[key];
  });
  Object.keys((shadow && shadow.usageDaily) || {}).forEach((key) => {
    usageDaily[key] = shadow.usageDaily[key];
  });
  nextStore[USAGE_DAILY_KEY] = usageDaily;

  const localLogCursors = nextStore.localLogCursors
    && typeof nextStore.localLogCursors === 'object'
    ? nextStore.localLogCursors
    : {};
  localLogCursors.codex = (shadow && shadow.cursors) || {};
  nextStore.localLogCursors = localLogCursors;

  const localLogMigrations = nextStore.localLogMigrations
    && typeof nextStore.localLogMigrations === 'object'
    ? nextStore.localLogMigrations
    : {};
  localLogMigrations[CODEX_MIGRATION_FIELD] = true;
  nextStore.localLogMigrations = localLogMigrations;

  store.store = nextStore;
  return reducedDays ? { ...shadow.summary, reducedDays } : shadow.summary;
}

// 构建影子状态后提交,返回 summary。
async function rebuildCodexUsage({ store, ...buildOptions }) {
  const days = store.get?.('data.historyDays');
  const shadow = await buildCodexShadow(buildOptions);
  if (days !== store.get?.('data.historyDays')) {
    throw Object.assign(new Error('同步期间保留天数已变更，请重新同步'), { code: 'RETENTION_CHANGED' });
  }
  return replaceCodexSnapshot(store, shadow, true);
}

module.exports = {
  CODEX_ARCHIVE_MIGRATION_KEY,
  MAX_CODEX_REBUILD_PASSES,
  buildCodexShadow,
  replaceCodexSnapshot,
  rebuildCodexUsage
};
