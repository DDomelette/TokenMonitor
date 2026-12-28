const { COVERAGE_KEY: DSH_COVERAGE, forLocalRebuild } = require('./dsh-coverage');
const { commitLogState, assertDayCoverage, assertCursorCoverage, incompleteSource } = require('./log-state');
// 历史用量同步:DeepSeek 逐月全量回填 + 本机日志全量重扫。
// 纯逻辑模块,依赖全部注入,便于 node --test 直测。
const { retentionStartDay } = require('./usage-retention');
const { beijingDateParts } = require('./beijing-calendar');
const { isDeepStrictEqual } = require('node:util');

const MAX_MONTHS = 36;
// 连续空月停止阈值:12,容忍使用量稀疏的长间隔(曾有 5/6 月空、4 月有数据的真实案例)
const EMPTY_STREAK_STOP = 12;
const MONTH_GAP_MS = 300;
const MAX_SCAN_PASSES = 10000;
// 全量同步自己的月份标记:不能用 backfill 的 providers.deepseek.fetchedMonths——
// backfill 抓取时 persistDaily 会按保留窗口丢弃旧日数据,月份却照标"已抓",
// 信任它会让被丢弃的月份永远不再抓(数据永久缺失)。
const SYNCED_MONTHS_KEY = 'providers.deepseek.syncedMonths';
// 本标记自身也有同样陷阱:保留窗口清理会删日数据但不删标记(2026-08 真实案例:
// 标记 2023-09 起全齐,数据只剩 7 月,重同步全部跳过)。因此"有数据月份"标记
// 必须与 usageDaily 实际数据共存才可信;真正抓过且无数据的月份单独记在这里。
const EMPTY_MONTHS_KEY = 'providers.deepseek.syncedEmptyMonths';
// 粒度再细一层:月份可能被"部分清理"(如 7 月 1-12 日删了、13 日起还在),
// "标记+有数据"会让整月可信被跳过,窗口内的空洞永久显示 0(真实案例二)。
// 这里记录每月同步时的窗口起点(无窗口时为 'FULL'):可信 = 覆盖起点不晚于
// 当前窗口对该月的需求起点;无记录的老标记用"该月现存最早日"兜底推断。
const COST_COVERAGE_KEY = 'providers.deepseek.syncedCostCoverage';
const COVERAGE_KEY = 'providers.deepseek.syncedCoverage';

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function monthKey(y, m) {
  return y + '-' + String(m).padStart(2, '0');
}

async function fetchMonthWithRetry(fetchMonth, year, month) {
  try {
    return await fetchMonth(year, month);
  } catch (e) {
    return fetchMonth(year, month);
  }
}

// 从当月起逐月向前回填:连续 12 空月停止,硬上限 36 个月;
// 同名 'deepseek:<date>' 键以 API 数据直接覆盖(幂等,API 为准)。
// 跳过规则:整月落在保留窗口外 => 直接终止(不抓不标记,窗口调大后可补抓);
// 数据月:标记+数据仍在+覆盖范围满足当前窗口 => 跳过;空月:标记+覆盖满足 => 跳过;
// 其余(数据被清/部分被清/窗口调大后覆盖不足/从未抓过)=> 重新抓取。
// 每次抓取后把当月覆盖范围更新为当前窗口起点(无窗口时 'FULL')。
async function syncDeepSeekHistory(options) {
  const fetchMonth = options.fetchMonth;
  const readStore = options.readStore;
  const writeStore = options.writeStore;
  const onProgress = options.onProgress || null;
  const sleep = options.sleep || defaultSleep;
  const current = options.now ? new Date(options.now) : new Date();
  let { year, month } = beijingDateParts(current.getTime());

  const usageDaily = structuredClone(readStore('usageDaily') || {});
  const updates = {};
  const fetchCosts = options.fetchCostMonth;
  const existingCosts = fetchCosts ? { ...readStore('usageDailyCost') } : {};
  const costCoverage = fetchCosts ? { ...readStore(COST_COVERAGE_KEY) } : {};
  const costUpdates = {};
  const costMonthsFailed = [];
  let costMonthsFetched = 0;
  const syncedMonths = new Set(readStore(SYNCED_MONTHS_KEY) || []);
  const emptyMonths = new Set(readStore(EMPTY_MONTHS_KEY) || []);
  const coverage = Object.assign({}, readStore(COVERAGE_KEY) || {});
  // 保留窗口起点(北京日历日,含,与本次同步的 now 对齐);未设置保留天数时不做窗口过滤
  const cutoff = retentionStartDay(readStore('data.historyDays'), current.getTime());
  // usageDaily 中实际有数据的 deepseek 月份(抓取写入时同步更新),
  // 及每月现存最早日(无覆盖记录的老标记的兜底推断依据)
  const dataMonths = new Set();
  const monthEarliest = new Map();
  let earliestDate = null;
  Object.keys(usageDaily).forEach((k) => {
    const m = /^deepseek:(\d{4}-\d{2})-(\d{2})$/.exec(k);
    if (m) {
      dataMonths.add(m[1]);
      const day = k.slice(9);
      if (!monthEarliest.has(m[1]) || day < monthEarliest.get(m[1])) monthEarliest.set(m[1], day);
      if (!earliestDate || day < earliestDate) earliestDate = day;
    }
  });

  // 该月已知覆盖是否满足当前窗口:窗口对该月的需求起点 = max(cutoff, 月首),
  // 已知覆盖起点(显式记录,否则兜底=现存最早日)不晚于它即视为覆盖充足。
  function monthCoversWindow(key) {
    if (!cutoff) return true;
    const recorded = coverage[key];
    if (recorded === 'FULL') return true;
    const monthStart = key + '-01';
    const demand = cutoff > monthStart ? cutoff : monthStart;
    const known = recorded || monthEarliest.get(key) || null;
    return !!known && known <= demand;
  }

  let monthsFetched = 0;
  const monthsFailed = [];
  let emptyStreak = 0;

  for (let i = 0; i < MAX_MONTHS && emptyStreak < EMPTY_STREAK_STOP; i++) {
    const key = monthKey(year, month);
    if (cutoff && key < cutoff.slice(0, 7)) break;
    const trusted = (syncedMonths.has(key) && dataMonths.has(key) && monthCoversWindow(key))
      || (emptyMonths.has(key) && monthCoversWindow(key));
    // 费用独立于 Token 月标记。月初、保留期扩大或曾经只补过用量时仍需补费用。
    const costStart = costCoverage[key];
    const required = cutoff && cutoff > key + '-01' ? cutoff : key + '-01';
    const costCovered = costStart === 'FULL' || (costStart && costStart <= required);
    if (fetchCosts && (i === 0 || !costCovered)) {
      try {
        const days = await fetchMonthWithRetry(fetchCosts, year, month);
        if (!Array.isArray(days)) throw new TypeError('Invalid cost data');
        for (const day of days) {
          if (typeof day?.date !== 'string' || !day.date.startsWith(key + '-') || day.date < required) continue;
          if (!Number.isFinite(day.total) || day.total < 0) continue;
          costUpdates['deepseek:' + day.date] = day.total;
        }
        costCoverage[key] = cutoff || 'FULL';
        costMonthsFetched++;
      } catch (_) {
        costMonthsFailed.push(key);
      }
      if (onProgress) onProgress({ stage: 'deepseek', detail: key + ' 费用' });
      await sleep(MONTH_GAP_MS);
    }
    if (!trusted) {
      let daily = null;
      try {
        daily = await fetchMonthWithRetry(fetchMonth, year, month);
      } catch (e) {
        monthsFailed.push(key);
      }
      if (daily) {
        monthsFetched++;
        const days = (Array.isArray(daily) ? daily : []).filter(
          (d) => d && d.date && Math.round(Number(d.total) || 0) > 0
            && (!cutoff || d.date >= cutoff)
        );
        if (!days.length) {
          emptyStreak++;
          emptyMonths.add(key);
          syncedMonths.delete(key);
        } else {
          emptyStreak = 0;
          days.forEach((d) => {
            updates['deepseek:' + d.date] = {
              input: 0,
              cached: Math.round(Number(d.cacheHit) || 0),
              output: 0,
              total: Math.round(Number(d.total) || 0),
              models: (d.models || []).map((m) => ({ model: m.model, tokens: m.tokens }))
            };
            if (!earliestDate || d.date < earliestDate) earliestDate = d.date;
            if (!monthEarliest.has(key) || d.date < monthEarliest.get(key)) monthEarliest.set(key, d.date);
          });
          dataMonths.add(key);
          syncedMonths.add(key);
          emptyMonths.delete(key);
        }
        coverage[key] = cutoff || 'FULL';
      }
      if (onProgress) onProgress({ stage: 'deepseek', detail: key });
      await sleep(MONTH_GAP_MS);
    }
    month--;
    if (month === 0) {
      month = 12;
      year--;
    }
  }

  // 历史请求跨多个 await。仅提交本轮抓到且未被并发轮询或清理改动的日期。
  if (retentionStartDay(readStore('data.historyDays'), current.getTime()) !== cutoff) {
    throw Object.assign(new Error('同步期间保留天数已变更，请重新同步'), { code: 'RETENTION_CHANGED' });
  }
  const changes = {
    [SYNCED_MONTHS_KEY]: Array.from(syncedMonths),
    [EMPTY_MONTHS_KEY]: Array.from(emptyMonths),
    [COVERAGE_KEY]: coverage
  };
  function mergeUnchanged(storeKey, original, rows) {
    const currentRows = { ...readStore(storeKey) };
    for (const [key, row] of Object.entries(rows)) {
      if (isDeepStrictEqual(original[key], currentRows[key]) && !isDeepStrictEqual(row, currentRows[key])) {
        currentRows[key] = row;
        changes[storeKey] = currentRows;
      }
    }
  }
  mergeUnchanged('usageDaily', usageDaily, updates);
  if (fetchCosts) {
    changes[COST_COVERAGE_KEY] = costCoverage;
    mergeUnchanged('usageDailyCost', existingCosts, costUpdates);
  }
  if (options.store) commitLogState(options.store, changes);
  else for (const [key, value] of Object.entries(changes)) writeStore(key, value);
  const result = { monthsFetched, monthsFailed, earliestDate };
  if (fetchCosts) Object.assign(result, { costMonthsFetched, costMonthsFailed });
  return result;
}

// 生产入口只在临时存储上重扫。读取设置时透传，扫描中不暴露部分结果。
async function rescanLocalLogs(options) {
  const { store, providerId, readLocalLog } = options;
  const historyDays = store.get('data.historyDays');
  const cursorKey = 'localLogCursors.' + providerId;
  const staged = { usageDaily: {}, usageDailyCost: {}, [cursorKey]: {} };
  if (providerId === 'dsh') staged[DSH_COVERAGE] = forLocalRebuild(store.get(DSH_COVERAGE));
  const shadow = {
    get(key) { return Object.hasOwn(staged, key) ? staged[key] : store.get(key); },
    set(key, value) {
      if (typeof key === 'object') Object.assign(staged, key);
      else staged[key] = value;
    },
    delete(key) { delete staged[key]; }
  };
  const result = await scanLocalLogIncremental({
    ...options, readLocalLog: () => readLocalLog(shadow), rebuilding: true
  });
  if (historyDays !== store.get('data.historyDays')) {
    throw Object.assign(new Error('同步期间保留天数已变更，请重新同步'), { code: 'RETENTION_CHANGED' });
  }
  const previousCursors = structuredClone(store.get(cursorKey) || {});
  if (options.normalizeCursors) options.normalizeCursors(previousCursors);
  assertCursorCoverage(providerId, previousCursors, staged[cursorKey], { legacyOffsets: options.legacyOffsets });
  const changes = { [cursorKey]: staged[cursorKey] };
  for (const key of ['usageDaily', 'usageDailyCost']) {
    const current = store.get(key) || {};
    assertDayCoverage(providerId, current, staged[key]);
    if (key === 'usageDaily' && options.validateDaily) options.validateDaily(current, staged[key]);
    const rows = Object.entries(staged[key]).filter(([id]) => id.startsWith(providerId + ':'));
    if (rows.length) changes[key] = { ...current, ...Object.fromEntries(rows) };
  }
  if (providerId === 'dsh') changes[DSH_COVERAGE] = staged[DSH_COVERAGE];
  const migration = 'localLogMigrations.kimiTotalIncludesCached';
  if (providerId === 'kimi' && staged[migration]) changes[migration] = true;
  commitLogState(store, changes);
  const dates = Object.keys(staged.usageDaily).filter(key => key.startsWith(providerId + ':'))
    .map(key => key.slice(providerId.length + 1)).sort();
  return { daysRebuilt: dates.length, earliestDate: dates[0] || null, ...result };
}

// 增量补扫:不清空旧聚合、失败也不回滚已有数据,只把游标之后的新记录分批追加进去。
// 某个日志来源(如暂时不可用的 WSL)缺失时,历史同步可改走这里继续更新可读来源。
async function scanLocalLogIncremental(options) {
  const readLocalLog = options.readLocalLog;
  const providerId = options.providerId || 'localLog';
  const onProgress = options.onProgress || null;
  const maxPasses = options.maxPasses || MAX_SCAN_PASSES;
  let passes = 0;
  let records = 0;
  let bytesRead = 0;
  let deferredFiles = 0;
  let shortenedFiles = 0;
  let complete = false;

  while (passes < maxPasses) {
    const batch = await readLocalLog();
    const batchRecords = Array.isArray(batch) ? batch : (batch && batch.records) || [];
    passes++;
    records += batchRecords.length;
    deferredFiles = Math.max(deferredFiles, batch?.deferredFiles || 0);
    shortenedFiles = Math.max(shortenedFiles, batch?.shortenedFiles || 0);
    if (options.rebuilding && shortenedFiles) throw incompleteSource(providerId, { shortenedFiles });
    bytesRead += Array.isArray(batch) ? 0 : (Number(batch && batch.bytesRead) || 0);
    complete = !Array.isArray(batch) && !!(batch && batch.complete);
    if (onProgress) onProgress({ stage: providerId, detail: (options.rebuilding ? 'pass ' : 'incremental pass ') + passes + ', +' + batchRecords.length });
    if (complete) break;
  }

  if (!complete) {
    const error = new Error(`Local log incremental scan incomplete for ${providerId}`);
    error.code = 'LOCAL_LOG_RESCAN_INCOMPLETE';
    error.providerId = providerId;
    error.passes = passes;
    error.bytesRead = bytesRead;
    throw error;
  }
  return { passes, records, bytesRead, ...(deferredFiles ? { deferredFiles } : {}),
    ...(shortenedFiles ? { shortenedFiles } : {}) };
}

module.exports = {
  syncDeepSeekHistory,
  rescanLocalLogs,
  scanLocalLogIncremental,
  MAX_MONTHS,
  EMPTY_STREAK_STOP,
  MONTH_GAP_MS,
  MAX_SCAN_PASSES
};
