const {
  beijingDayKey,
  addBeijingDays,
  isValidBeijingDayKey,
  localDayStr
} = require('./beijing-calendar');

const DAILY_KEY_PATTERN = /^([^:]+):(\d{4}-\d{2}-\d{2})$/;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function normalizeHistoryDays(value) {
  const days = Number(value);
  return Number.isInteger(days) && days > 0 ? days : null;
}

function localDayString(timestamp) {
  return localDayStr(timestamp);
}

function isValidLocalDay(day) {
  return typeof day === 'string'
    && DAY_PATTERN.test(day)
    && isValidBeijingDayKey(day);
}

function retentionStartDay(historyDays, nowMs) {
  const days = normalizeHistoryDays(historyDays);
  if (!days) return null;

  const today = beijingDayKey(nowMs === undefined ? Date.now() : nowMs);
  if (!today) return null;
  // 以北京结算日为基准按日历日回退,不经过任何操作系统时区/DST 计算。
  return addBeijingDays(today, -(days - 1));
}

function isRetainedDay(day, historyDays, nowMs) {
  if (!isValidLocalDay(day)) return false;
  const days = normalizeHistoryDays(historyDays);
  if (!days) return true;

  const now = nowMs === undefined ? Date.now() : nowMs;
  const start = retentionStartDay(days, now);
  const today = localDayString(now);
  return !!start && !!today && day >= start && day <= today;
}

function filterUsageDaily(usageDaily, historyDays, nowMs) {
  const source = usageDaily && typeof usageDaily === 'object' ? usageDaily : {};
  const days = normalizeHistoryDays(historyDays);
  const filtered = {};
  Object.keys(source).forEach((key) => {
    const match = DAILY_KEY_PATTERN.exec(key);
    if (!match) return;
    if (!isRetainedDay(match[2], days, nowMs)) return;
    filtered[key] = source[key];
  });
  return filtered;
}

const { commitLogState, snapshotReader } = require('./log-state');
const { COVERAGE_KEY } = require('./dsh-coverage');
const LOCAL_DAILY = ['usageDaily', 'usageDailyCost'];
const PUSH_DAILY = ['usageDailyPush', 'usageDailyCostPush'];

// 同一个北京日边界，同一次提交。清掉部分月份的数据后，旧同步标记不能继续声称覆盖整月。
function pruneKeys(target, keys, nowMs, requestedDays) {
  const store = snapshotReader(target);
  const days = normalizeHistoryDays(requestedDays ?? store.get('data.historyDays'));
  if (!days) return {};
  const changes = {};
  if (requestedDays !== undefined) changes['data.historyDays'] = days;
  const removed = {};
  for (const key of keys) {
    const current = store.get(key) || {};
    const kept = filterUsageDaily(current, days, nowMs);
    removed[key] = Object.keys(current).length - Object.keys(kept).length;
    if (!removed[key]) continue;
    changes[key] = kept;
    if (!LOCAL_DAILY.includes(key)) continue;
    const months = new Set(Object.keys(current)
      .filter(id => id.startsWith('deepseek:') && !Object.hasOwn(kept, id))
      .map(id => id.slice(9, 16)));
    if (!months.size) continue;
    const cost = key === 'usageDailyCost';
    const coverageKey = cost ? 'providers.deepseek.syncedCostCoverage' : 'providers.deepseek.syncedCoverage';
    const coverage = { ...store.get(coverageKey) };
    for (const month of months) coverage[month] = retentionStartDay(days, nowMs);
    changes[coverageKey] = coverage;
    const fetchedKey = cost ? 'providers.deepseek.fetchedCostMonths' : 'providers.deepseek.fetchedMonths';
    const done = store.get(fetchedKey);
    if (Array.isArray(done)) changes[fetchedKey] = done.filter(month => !months.has(month));
  }
  if (Object.keys(changes).length) {
    if (store.commit) store.commit(changes);
    else commitLogState(target, changes);
  }
  return removed;
}

function pruneUsageHistory(store, nowMs = Date.now(), requestedDays) {
  return pruneKeys(store, [...LOCAL_DAILY, ...PUSH_DAILY, COVERAGE_KEY], nowMs, requestedDays);
}

function pruneUsageDaily(store, nowMs = Date.now()) {
  return pruneKeys(store, LOCAL_DAILY, nowMs).usageDaily || 0;
}

function pruneDshPushUsage(store, nowMs = Date.now()) {
  const removed = pruneKeys(store, PUSH_DAILY, nowMs);
  return (removed.usageDailyPush || 0) + (removed.usageDailyCostPush || 0);
}

module.exports = {
  filterUsageDaily,
  isRetainedDay,
  localDayString,
  normalizeHistoryDays,
  pruneUsageHistory,
  pruneUsageDaily,
  pruneDshPushUsage,
  retentionStartDay
};
