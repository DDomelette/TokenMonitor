// 本地文件聚合(usageDaily/usageDailyCost)与 push 聚合(usageDailyPush/usageDailyCostPush)
// 的合并纯函数层。展示层、token-speed、MCP 投影统一从这里读 dsh 有效值。
const { snapshotReader } = require('./log-state');
const { filterUsageDaily } = require('./usage-retention');

const { COVERAGE_KEY, removeOverlap } = require('./dsh-coverage');
const PUSH_USAGE_KEY = 'usageDailyPush';
const PUSH_COST_KEY = 'usageDailyCostPush';
const DSH_PREFIX = 'dsh:';

function emptyDailyRow() { return { input: 0, cached: 0, output: 0, total: 0 }; }

function mergeDshKeys(localDaily, pushDaily) {
  const merged = JSON.parse(JSON.stringify(localDaily && typeof localDaily === 'object' ? localDaily : {}));
  Object.keys(pushDaily && typeof pushDaily === 'object' ? pushDaily : {}).forEach((key) => {
    if (!key.startsWith(DSH_PREFIX)) return;
    const prev = merged[key] || emptyDailyRow();
    const add = pushDaily[key] || emptyDailyRow();
    merged[key] = {
      input: (Number(prev.input) || 0) + (Number(add.input) || 0),
      cached: (Number(prev.cached) || 0) + (Number(add.cached) || 0),
      output: (Number(prev.output) || 0) + (Number(add.output) || 0),
      total: (Number(prev.total) || 0) + (Number(add.total) || 0)
    };
  });
  return merged;
}

function mergeDshCosts(localCost, pushCost) {
  const merged = JSON.parse(JSON.stringify(localCost && typeof localCost === 'object' ? localCost : {}));
  Object.keys(pushCost && typeof pushCost === 'object' ? pushCost : {}).forEach((key) => {
    if (!key.startsWith(DSH_PREFIX)) return;
    merged[key] = Number(merged[key] || 0) + Number(pushCost[key] || 0);
  });
  return merged;
}

function readStore(store, key) {
  return (store && typeof store.get === 'function') ? store.get(key) : undefined;
}

function effectiveUsageDaily(source, historyDays, nowMs) {
  const store = snapshotReader(source);
  const local = readStore(store, 'usageDaily') || {};
  const push = readStore(store, PUSH_USAGE_KEY) || {};
  const merged = removeOverlap(mergeDshKeys(local, push), local, push, readStore(store, COVERAGE_KEY));
  return filterUsageDaily(merged, historyDays, nowMs);
}

function effectiveUsageDailyCost(source, historyDays, nowMs) {
  const store = snapshotReader(source);
  const local = readStore(store, 'usageDailyCost') || {};
  const push = readStore(store, PUSH_COST_KEY) || {};
  const merged = removeOverlap(mergeDshCosts(local, push), local, push, readStore(store, COVERAGE_KEY), true);
  return filterUsageDaily(merged, historyDays, nowMs);
}

function effectiveDshDayTotal(source, dayKey) {
  const store = snapshotReader(source);
  const key = DSH_PREFIX + dayKey;
  const local = readStore(store, 'usageDaily')?.[key];
  const push = readStore(store, PUSH_USAGE_KEY)?.[key];
  const overlap = local && push && readStore(store, COVERAGE_KEY)?.[key]?.overlap;
  return Math.max(0, (Number(local?.total) || 0) + (Number(push?.total) || 0) - (overlap?.total || 0));
}

module.exports = {
  PUSH_USAGE_KEY, PUSH_COST_KEY,
  mergeDshKeys, mergeDshCosts,
  effectiveUsageDaily, effectiveUsageDailyCost,
  effectiveDshDayTotal
};
