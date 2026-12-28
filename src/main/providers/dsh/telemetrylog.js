const { snapshotReader } = require('../../core/log-state');
// DSH usage 遥测文件解析 + 根目录解析。
const os = require('os');
const path = require('path');
const {
  scanCandidateBatch,
  walkFiles,
  incrementDiagnostic
} = require('../../core/locallog');
const { parseTelemetryLine, rollupDshRecords } = require('./usage-records');
const { mergeDailyUsage } = require('../../core/daily-usage');

const { COVERAGE_KEY, recordCoverage } = require('../../core/dsh-coverage');
const { deriveDshRootId } = require('../../core/dsh-collection-mode');

// $DSH_HOME/telemetry/usage-YYYY-MM-DD.jsonl
const DEFAULT_ROOT = () => path.join(os.homedir(), '.dsh', 'telemetry');
// 校验月(01-12)与日(01-31),拒绝 usage-2026-13-99.jsonl 之类非法日期名。
const MATCH = /^usage-\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\.jsonl$/;
const CURSOR_KEY = 'localLogCursors.dsh';

// 遥测根目录优先级:设置项 providers.dsh.telemetryRoot > DSH_HOME 环境变量 > ~/.dsh/telemetry。
// 与 DSH 生产者 resolveDshHome 对齐:支持 ~ / ~/ / ~\ 前缀展开并 resolve 为绝对路径,
// 否则用户按 DSH 文档设 DSH_HOME=~/dsh 或相对路径时,两边指向不同目录、静默无数据。
function expandHomePath(value) {
  if (value === '~') return os.homedir();
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(os.homedir(), value.slice(2));
  return value;
}

function resolveTelemetryRoot(store, env) {
  const custom = store && typeof store.get === 'function' ? store.get('providers.dsh.telemetryRoot') : undefined;
  if (typeof custom === 'string' && custom.trim()) return path.resolve(expandHomePath(custom.trim()));
  const dshHome = env && typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : '';
  if (dshHome) return path.resolve(expandHomePath(dshHome), 'telemetry');
  return DEFAULT_ROOT();
}

function cloneStoreValue(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

// Deep-compare cursor maps (file identity keys, stable JSON serialization).
// This identifies cursor advancement that must be persisted after a scan.
function cursorsChanged(stored, next) {
  return JSON.stringify(stored || {}) !== JSON.stringify(next || {});
}

// 游标、双通道交集与本地账本必须同步落盘。
function commitTelemetryScanState(store, usageDaily, usageDailyCost, cursors, coverage) {
  const changes = { usageDaily, usageDailyCost, [CURSOR_KEY]: cursors, [COVERAGE_KEY]: coverage };
  if (store.commit) return store.commit(changes);
  const prior = Object.fromEntries(Object.keys(changes).map(key => [key, store.get(key) || {}]));
  try {
    store.set(changes);
  } catch (error) {
    try { store.set(prior); } catch (_) { /* 保留原始错误 */ }
    throw error;
  }
}

// 扫描单根目录下的 usage-*.jsonl:稳定身份 = 完整路径。
// 增量路径不做内容指纹去重:usageDaily/usageDailyCost 与游标随单次原子提交
// 同单元落盘,"游标落后于数据"的重放态不可达;而 attempt 级行可能字节完全相同
// (同毫秒、同会话、同模型、同四桶的双 attempt),按 lastEventFingerprint 去重会
// 误杀真实的第二行导致漏计。seenFingerprints 分支仅供显式重建(全量去重)使用。
async function scanTelemetryBatch({ store, root, parseLine, diagnostics, nowMs, chunkBytes, maxBytesPerScan, yieldToLoop, seenFingerprints }) {
  const cursors = cloneStoreValue((store && store.get(CURSOR_KEY)) || {});
  const files = await walkFiles(root, MATCH);
  const candidates = files.map((filePath) => ({
    identity: filePath,
    filePath: filePath,
    cursor: cursors[filePath] || { offset: 0, mtimeMs: 0 }
  }));

  const result = await scanCandidateBatch({
    candidates,
    preserveOffsets: true,
    parseLine,
    onRecord({ record, cursor, records }) {
      if (record && record.eventFingerprint) {
        let emit = true;
        if (seenFingerprints) {
          if (seenFingerprints.has(record.eventFingerprint)) {
            incrementDiagnostic(diagnostics, 'duplicateEvent');
            emit = false;
          } else {
            seenFingerprints.add(record.eventFingerprint);
          }
        }
        if (emit) records.push(Object.assign({ provider: 'dsh' }, record));
      }
      return cursor;
    },
    resetCursor(cursor, stat) {
      return { offset: 0, mtimeMs: stat.mtimeMs };
    },
    setCursor(candidate, cursor) {
      cursors[candidate.identity] = cursor;
    },
    diagnostics,
    nowMs,
    chunkBytes,
    maxBytesPerScan,
    yieldToLoop
  });

  return Object.assign({}, result, { cursors });
}

// 异步增量扫描遥测文件:返回 ScanBatch({ records, complete, bytesRead });
// 并按日聚合增量合并进 store 键 'usageDaily' 与 'usageDailyCost'(仅 dsh 前缀)。
async function readLocalLog(ctx, opts) {
  const store = ctx && ctx.store;
  const diagnostics = opts && opts.diagnostics;
  const requestedNowMs = opts && opts.nowMs;
  const parsedNowMs = Number(requestedNowMs);
  const nowMs = requestedNowMs !== null
    && requestedNowMs !== undefined
    && Number.isFinite(parsedNowMs)
    ? parsedNowMs
    : Date.now();
  const initial = snapshotReader(store);
  const root = resolveTelemetryRoot(initial, process.env);
  // Persist only new records or cursor advancement; empty scans do not rewrite the store.
  const storedCursors = (initial && initial.get(CURSOR_KEY)) || {};
  const batch = await scanTelemetryBatch({
    store: initial,
    root,
    parseLine: parseTelemetryLine,
    diagnostics,
    nowMs,
    chunkBytes: opts && opts.chunkBytes,
    maxBytesPerScan: opts && opts.maxBytesPerScan,
    yieldToLoop: opts && opts.yieldToLoop,
    seenFingerprints: opts && opts.seenFingerprints
  });
  const records = batch.records;
  if (!records.length && !cursorsChanged(storedCursors, batch.cursors)) return batch;
  // 扫描期间其他平台可能已经写入。重新取一份快照后同步合并并提交。
  const latest = snapshotReader(store);
  let coverage = latest.get(COVERAGE_KEY) || {};
  let usageDaily = latest.get('usageDaily') || {};
  const usageDailyCost = { ...latest.get('usageDailyCost') };
  if (records.length) {
    const historyDays = latest.get('data.historyDays');
    const { filterUsageDaily } = require('../../core/usage-retention');
    const rolledAll = rollupDshRecords(records, diagnostics, nowMs);
    const daily = opts && opts.retainAll
      ? rolledAll.usageDaily
      : filterUsageDaily(rolledAll.usageDaily, historyDays, nowMs);
    coverage = recordCoverage(coverage, 'local', deriveDshRootId(root), records, daily);
    usageDaily = mergeDailyUsage(usageDaily, daily);

    const costDaily = opts && opts.retainAll
      ? rolledAll.usageDailyCost
      : filterUsageDaily(rolledAll.usageDailyCost, historyDays, nowMs);
    Object.keys(costDaily).forEach((key) => {
      usageDailyCost[key] = Number(usageDailyCost[key] || 0) + Number(costDaily[key]);
    });
  }
  commitTelemetryScanState(latest, usageDaily, usageDailyCost, batch.cursors || {}, coverage);
  return batch;
}

module.exports = {
  parseTelemetryLine,
  resolveTelemetryRoot,
  readLocalLog,
  scanTelemetryBatch,
  DEFAULT_ROOT,
  MATCH,
  CURSOR_KEY
};
