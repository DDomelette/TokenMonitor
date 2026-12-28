const { coverageCounts } = require('./log-state');

const LABELS = { deepseek: 'DeepSeek', codex: 'Codex', kimi: 'Kimi', dsh: 'DeepSeek Harness' };
const STATUS_KEY = 'historySyncStatus';
const SYNC_ERRORS = {
  LOCAL_LOG_SOURCE_INCOMPLETE: '日志来源不完整，已保留原有统计',
  LOCAL_LOG_RESCAN_INCOMPLETE: '本机日志扫描未在限定轮次内完成',
  CODEX_ZSTD_UNAVAILABLE: '当前运行环境不支持 Zstandard 压缩日志，请升级应用运行环境',
  CODEX_ZSTD_INVALID: 'Codex 压缩日志损坏或不完整，已保留原统计，请检查日志备份后重试',
  RETENTION_CHANGED: '同步期间保留天数已更改，请重新同步',
  EACCES: '没有读取日志或写入统计的权限',
  EPERM: '系统拒绝访问日志或统计文件',
  ENOENT: '同步期间文件或目录已移走',
  ENOSPC: '磁盘空间不足',
  EIO: '文件读写失败',
  HISTORY_SYNC_FAILED: '历史同步失败，请检查日志来源或平台连接后重试'
};

function syncErrorCode(code) {
  return typeof code === 'string' && Object.hasOwn(SYNC_ERRORS, code) ? code : 'HISTORY_SYNC_FAILED';
}

function describeCoverage(coverage) {
  const c = coverageCounts(coverage);
  return [
    c.missingDays && c.missingDays + ' 天缺少日志',
    c.missingFiles && c.missingFiles + ' 个日志文件缺失',
    c.shortenedFiles && c.shortenedFiles + ' 个文件未覆盖原读取位置',
    c.deferredFiles && c.deferredFiles + ' 个迁移后的日志变短，已暂缓读取'
  ].filter(Boolean).join('，');
}

// 只保存最近一次手动同步的结果。日志、路径、发行版名称、原始异常均不落入诊断记录。
function projectResult(result) {
  const info = coverageCounts(result.coverage);
  if (Number.isSafeInteger(result.reducedDays) && result.reducedDays > 0) info.reducedDays = result.reducedDays;
  if (Number.isSafeInteger(result.compressedFiles) && result.compressedFiles > 0) info.compressedFiles = result.compressedFiles;
  Object.assign(info, coverageCounts(result.incremental));
  if (result.reason === 'failed') return { ...info, code: syncErrorCode(result.errorCode) };
  if (result.incrementalError) return { ...info, code: 'LOCAL_LOG_INCREMENTAL_FAILED' };
  if (result.reason === 'wsl-unavailable') return { ...info, code: 'WSL_LOG_ROOT_UNAVAILABLE' };
  if (result.reason === 'incomplete') return { ...info, code: 'LOCAL_LOG_PARTIAL' };
  if (result.catchUpErrorCode) return { ...info, code: 'CODEX_CATCH_UP_FAILED' };
  const usageMonthsFailed = Array.isArray(result.monthsFailed) ? result.monthsFailed.length : 0;
  const costMonthsFailed = Array.isArray(result.costMonthsFailed) ? result.costMonthsFailed.length : 0;
  if (usageMonthsFailed || costMonthsFailed) {
    return { code: 'DEEPSEEK_MONTHS_FAILED', usageMonthsFailed, costMonthsFailed };
  }
  if (result.reason === 'push') return { code: 'PUSH' };
  if (result.reason === 'not-logged-in') return { code: 'NOT_LOGGED_IN' };
  if (result.skipped || result.daysRebuilt === 0) return { code: 'NO_DATA' };
  return { ...info, code: 'OK' };
}

function createHistorySyncStatus(store) {
  let latest;
  return {
    record(summary) {
      latest = { completedAt: Date.now() };
      for (const id of Object.keys(LABELS)) {
        if (summary[id]) latest[id] = projectResult(summary[id]);
      }
      // 保存失败也让当前运行的诊断中心能看到结果。
      store.set(STATUS_KEY, latest);
    },
    read() {
      if (latest === undefined) latest = store.get(STATUS_KEY) || null;
      return latest;
    }
  };
}

module.exports = { LABELS, SYNC_ERRORS, syncErrorCode, describeCoverage, createHistorySyncStatus };
