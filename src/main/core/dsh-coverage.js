// 文件与推送可先后覆盖同一事件。保留两份原始日统计，只在展示时扣除交集。
// 每个根、每天、每种事件按出现次数配对，同一通道内完全相同的两行仍是两次请求。
const { beijingDayKey } = require('./beijing-calendar');

const COVERAGE_KEY = 'dshCoverage';
const FIELDS = ['input', 'cached', 'output', 'total'];

function recordCoverage(previous, channel, rootId, records, includedDays) {
  const next = { ...previous };
  const other = channel === 'local' ? 'push' : 'local';
  const touched = new Set();
  for (const record of records) {
    if (!record.eventFingerprint || !rootId) continue;
    const key = 'dsh:' + beijingDayKey(record.ts);
    if (!Object.hasOwn(includedDays, key)) continue;
    if (!touched.has(key)) {
      const day = previous?.[key];
      next[key] = {
        ...day,
        [channel]: { ...day?.[channel], [rootId]: { ...day?.[channel]?.[rootId] } },
        overlap: { ...day?.overlap }
      };
      touched.add(key);
    }
    const day = next[key];
    const counts = day[channel][rootId];
    const id = record.eventFingerprint;
    counts[id] = (counts[id] || 0) + 1;
    if (counts[id] > (day[other]?.[rootId]?.[id] || 0)) continue;
    for (const field of FIELDS) {
      day.overlap[field] = (day.overlap[field] || 0) + record.usage[field];
    }
    day.overlap.cost = (day.overlap.cost || 0) + record.cost;
  }
  return next;
}

function forLocalRebuild(previous) {
  const next = {};
  for (const [key, day] of Object.entries(previous || {})) {
    if (day.push) next[key] = { push: day.push };
  }
  return next;
}

// 仅在两个账本都包含这一天时扣除，兼容旧版没有事件明细的统计。
function removeOverlap(merged, local, push, coverage, cost = false) {
  for (const [key, day] of Object.entries(coverage || {})) {
    if (!day.overlap || !Object.hasOwn(local, key) || !Object.hasOwn(push, key)) continue;
    if (cost) {
      merged[key] = Math.max(0, merged[key] - (day.overlap.cost || 0));
    } else {
      for (const field of FIELDS) merged[key][field] = Math.max(0, merged[key][field] - (day.overlap[field] || 0));
    }
  }
  return merged;
}

module.exports = { COVERAGE_KEY, recordCoverage, forLocalRebuild, removeOverlap };
