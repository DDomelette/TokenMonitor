const { LABELS, SYNC_ERRORS, describeCoverage, syncErrorCode } = require('../../history-sync-status');
const { coverageCounts } = require('../../log-state');

// 历史重建与调度器的单次增量轮询是两个独立结果。诊断只读取计数，不再扫描历史。
function historyResult(snapshot, id) {
  const result = snapshot?.[id];
  if (!result) return { status: 'skipped', summary: '暂无同步记录，请先在设置中同步历史数据。' };
  const metadata = coverageCounts(result);
  const completedAt = snapshot.completedAt;
  let prefix = '';
  if (Number.isSafeInteger(completedAt) && completedAt > 0 && completedAt < 8640000000000000) {
    metadata.completedAt = completedAt;
    prefix = new Date(completedAt).toLocaleString('zh-CN', { hour12: false }) + ' · ';
  }
  if (Number.isSafeInteger(result.compressedFiles) && result.compressedFiles > 0) {
    metadata.compressedFiles = result.compressedFiles;
    prefix += '已读取 ' + result.compressedFiles + ' 个压缩日志，';
  }
  if (Number.isSafeInteger(result.reducedDays) && result.reducedDays > 0) {
    metadata.reducedDays = result.reducedDays;
    prefix += result.reducedDays + ' 天去重重算后用量下调，';
  }
  const detail = describeCoverage(metadata);
  const failure = (errorCode, message) => ({
    status: 'fail', errorCode, metadata,
    summary: prefix + [detail, message].filter(Boolean).join('，') + '。'
  });
  switch (result.code) {
    case 'OK': return { status: 'pass', summary: prefix + '历史同步完成。', metadata };
    case 'PUSH': return { status: 'skipped', summary: prefix + '正在接收推送，已跳过本机重扫。', metadata };
    case 'NOT_LOGGED_IN': return { status: 'skipped', summary: prefix + '未登录平台，已跳过同步。', metadata };
    case 'NO_DATA': return { status: 'skipped', summary: prefix + '本次没有可重建的历史记录。', metadata };
    case 'DEEPSEEK_MONTHS_FAILED': {
      for (const key of ['usageMonthsFailed', 'costMonthsFailed']) {
        metadata[key] = Number.isSafeInteger(result[key]) && result[key] > 0 ? result[key] : 0;
      }
      return failure(result.code, '用量同步失败 ' + metadata.usageMonthsFailed + ' 个月，费用同步失败 '
        + metadata.costMonthsFailed + ' 个月，请检查登录状态后重试');
    }
    case 'WSL_LOG_ROOT_UNAVAILABLE':
      return failure(result.code, 'WSL 日志不可用，已保留历史并增量扫描可用来源');
    case 'LOCAL_LOG_INCREMENTAL_FAILED':
      return failure(result.code, '完整重建跳过后，增量补扫也未完成，请检查日志源');
    case 'LOCAL_LOG_PARTIAL':
      return failure(result.code, '仅完成部分同步，已保留原统计');
    case 'CODEX_CATCH_UP_FAILED':
      return failure(result.code, '历史已提交，随后增量补扫失败，请检查最新用量');
    default: {
      const code = syncErrorCode(result.code);
      return failure(code, SYNC_ERRORS[code]);
    }
  }
}

function createHistoryChecks({ historySyncStatus, codexUsageRuntime }) {
  return Object.entries(LABELS).map(([id, label]) => ({
    id: 'history.' + id, group: '历史同步', title: label + ' 最近一次历史同步',
    guideId: 'history-sync', phase: 'local', timeoutMs: 3000,
    run() {
      const result = historyResult(historySyncStatus?.read(), id);
      if (id === 'codex' && result.status !== 'fail') {
        const runtime = codexUsageRuntime?.getStatus?.();
        if (runtime?.lastErrorCode) {
          const errorCode = syncErrorCode(runtime.lastErrorCode);
          return { status: 'fail', errorCode, summary: 'Codex 重建未完成，' + SYNC_ERRORS[errorCode] + '。' };
        }
        if (runtime?.catchUpErrorCode) {
          return { status: 'fail', errorCode: 'CODEX_CATCH_UP_FAILED', summary: 'Codex 已提交重建结果，但增量补扫失败。' };
        }
      }
      return result;
    }
  }));
}

module.exports = { createHistoryChecks };
