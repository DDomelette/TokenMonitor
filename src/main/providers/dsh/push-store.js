// 把 ingest 记录写入 push 聚合存储。与 batch 注册表/source 状态在同一快照提交,
// 避免 "已记账但未确认" 或 "已确认但未记账" 的中间状态。
const { rollupDshRecords } = require('./usage-records');
const {
  PUSH_USAGE_KEY, PUSH_COST_KEY, mergeDshKeys, mergeDshCosts
} = require('../../core/dsh-usage-merge');
const { COVERAGE_KEY, recordCoverage } = require('../../core/dsh-coverage');
const { filterUsageDaily } = require('../../core/usage-retention');

const { snapshotReader } = require('../../core/log-state');

function commitDshPushRecords(target, records, options = {}) {
  const store = snapshotReader(target);
  const diagnostics = options.diagnostics || {};
  const nowMs = options.nowMs === undefined ? Date.now() : options.nowMs;
  const retainAll = options.retainAll === true;
  const extraWrites = { ...options.extraWrites };

  const rolled = rollupDshRecords(records, diagnostics, nowMs);
  const historyDays = store && typeof store.get === 'function' ? store.get('data.historyDays') : undefined;
  const usageDailyAdd = retainAll ? rolled.usageDaily : filterUsageDaily(rolled.usageDaily, historyDays, nowMs);
  const usageDailyCostAdd = retainAll ? rolled.usageDailyCost : filterUsageDaily(rolled.usageDailyCost, historyDays, nowMs);
  if (options.rootId) {
    extraWrites[COVERAGE_KEY] = recordCoverage(store.get(COVERAGE_KEY), 'push', options.rootId, records, usageDailyAdd);
  }
  const usageDaily = mergeDshKeys(store.get('usageDailyPush'), usageDailyAdd);
  const usageDailyCost = mergeDshCosts(store.get('usageDailyCostPush'), usageDailyCostAdd);

  const writes = {
    [PUSH_USAGE_KEY]: usageDaily,
    [PUSH_COST_KEY]: usageDailyCost,
    ...extraWrites
  };
  if (store.commit) store.commit(writes);
  else store.set(writes);
  return { records, usageDaily, usageDailyCost };
}

module.exports = { commitDshPushRecords };
