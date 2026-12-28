const { retentionStartDay } = require('./usage-retention');
const { inclusiveBeijingDayCount } = require('./beijing-calendar');
const { syncDeepSeekHistory, rescanLocalLogs, scanLocalLogIncremental } = require('./history-sync');
const { summarizeProviderError } = require('./provider-error-summary');
const { UsageFetcher } = require('../providers/deepseek/usage');
const { httpGet } = require('./http');
const { SYSTEM_PROXY_VALUE, resolveElectronSystemProxy } = require('./proxy-settings');
const { coverageCounts } = require('./log-state');
const { LABELS, SYNC_ERRORS, syncErrorCode, describeCoverage, createHistorySyncStatus } = require('./history-sync-status');

async function runHistorySync(deps, historySyncStatus, sendProgress) {
  const readStore = (k) => deps.store.get(k);
  const writeStore = (k, v) => deps.store.set(k, v);
  const runLocalLogExclusive = (providerId, operation) =>
    deps.scheduler && typeof deps.scheduler.runExclusive === 'function'
      ? deps.scheduler.runExclusive(providerId, 'localLog', operation)
      : operation();
  const summary = {};
  const warnings = [];

  function describeSyncError(error) {
    const code = syncErrorCode(error?.code);
    if (code !== 'HISTORY_SYNC_FAILED') {
      return [describeCoverage(error.coverage), SYNC_ERRORS[code]].filter(Boolean).join('，');
    }
    if (/Codex usage migration failed/i.test(String((error && error.message) || ''))) return '本机日志读取失败';
    return summarizeProviderError(error);
  }

  function skipProvider(providerId, error) {
    const label = LABELS[providerId];
    const detail = describeSyncError(error);
    const errorCode = syncErrorCode(error?.code);
    summary[providerId] = { skipped: true, reason: 'failed', errorCode, coverage: coverageCounts(error?.coverage) };
    warnings.push(label + ' 历史同步失败，已跳过：' + detail + '。');
    try {
      console.warn('[sync:history] ' + providerId + ' failed: '
        + errorCode + ': ' + detail);
    } catch (_) { /* 日志失败不影响同步 */ }
  }

  function wslSkipWarning(distros) {
    const scope = Array.isArray(distros) && distros.length ? '（' + distros.join('、') + '）' : '';
    return 'WSL' + scope + ' 中的 Kimi 日志暂不可用，已跳过该来源并保留原有统计。';
  }

  try {
    const token = deps.store.get('providers.deepseek.sessionToken');
    if (token) {
      const storedProxy = deps.store.get('providers.proxyUrl') || null;
      const proxyUrl = storedProxy === SYSTEM_PROXY_VALUE ? resolveElectronSystemProxy : storedProxy;
      const fetcher = new UsageFetcher();
      summary.deepseek = await syncDeepSeekHistory({
        fetchMonth: (year, month) =>
          fetcher.fetchUsageAmount(token, month, year, { httpGet, proxyUrl }).then((r) => r.dailyData),
        fetchCostMonth: (year, month) =>
          fetcher.fetchUsageCost(token, month, year, { httpGet, proxyUrl }).then((r) => r.dailyData),
        store: deps.store,
        readStore,
        writeStore,
        onProgress: sendProgress
      });
      if (summary.deepseek.monthsFailed.length) {
        warnings.push('DeepSeek 部分月份用量未更新，保留已有记录。');
      }
      if (summary.deepseek.costMonthsFailed.length) {
        warnings.push('DeepSeek 部分月份费用未更新，保留已有记录。');
      }
    } else {
      summary.deepseek = { skipped: true, reason: 'not-logged-in' };
    }
  } catch (error) {
    skipProvider('deepseek', error);
  }

  // Codex 手动历史同步走运行时安全影子重建(全局事件去重 + 单次快照提交);
  // 未注入运行时(兼容测试夹具)时回退到通用事务性重扫。失败只影响本平台。
  try {
    const codexProvider = deps.registry.get('codex');
    if (codexProvider && typeof codexProvider.readLocalLog === 'function') {
      const seenFingerprints = new Set();
      summary.codex = deps.codexUsageRuntime
        ? await deps.codexUsageRuntime.rebuild({ onProgress: sendProgress })
        : await runLocalLogExclusive('codex', () => rescanLocalLogs({
          providerId: 'codex',
          store: deps.store,
          readLocalLog: (store) => codexProvider.readLocalLog({ store }, { retainAll: true, seenFingerprints }),
          onProgress: sendProgress
        }));
      if (summary.codex.catchUpErrorCode) {
        warnings.push('Codex 历史已提交，后续增量补扫失败，将在下次轮询时重试。');
      }
    } else {
      summary.codex = { daysRebuilt: 0, earliestDate: null, skipped: true };
    }
  } catch (error) {
    skipProvider('codex', error);
  }

  // WSL 离线或桌面迁移出现短文件时，保留历史，按旧游标增量读取可用会话。
  try {
    const kimiProvider = deps.registry.get('kimi');
    if (kimiProvider && typeof kimiProvider.readLocalLog === 'function') {
      // 手动同步前刷新一次系统扫描,新出现的 WSL 发行版也能纳入
      if (typeof deps.refreshKimiAutoRoots === 'function') {
        await deps.refreshKimiAutoRoots();
      }
      summary.kimi = await runLocalLogExclusive('kimi', async () => {
        try {
          return await rescanLocalLogs({
            providerId: 'kimi',
            store: deps.store,
            normalizeCursors: cursors => kimiProvider.normalizeCursors?.({ store: deps.store }, cursors),
            readLocalLog: (store) => kimiProvider.readLocalLog({ store }, { retainAll: true }),
            onProgress: sendProgress
          });
        } catch (error) {
          const wsl = error?.code === 'WSL_LOG_ROOT_UNAVAILABLE';
          const coverage = coverageCounts(error?.coverage);
          const deferred = error?.code === 'LOCAL_LOG_SOURCE_INCOMPLETE' && coverage.deferredFiles
            && !coverage.shortenedFiles && readStore('localLogMigrations.kimiTotalIncludesCached');
          if (!wsl && !deferred) throw error;
          const wslDistros = Array.isArray(error.wslDistros) ? error.wslDistros : [];
          const skipped = { skipped: true, reason: wsl ? 'wsl-unavailable' : 'incomplete', wslDistros, coverage };
          try {
            const incremental = await scanLocalLogIncremental({
              providerId: 'kimi',
              readLocalLog: () => kimiProvider.readLocalLog({ store: deps.store }),
              onProgress: sendProgress
            });
            return { ...skipped, incremental };
          } catch (incrementalError) {
            return {
              ...skipped,
              coverage: { ...coverage, ...coverageCounts(incrementalError?.coverage) },
              incrementalError: describeSyncError(incrementalError)
            };
          }
        }
      });
      if (summary.kimi.skipped) {
        if (summary.kimi.reason === 'wsl-unavailable') warnings.push(wslSkipWarning(summary.kimi.wslDistros));
        const detail = describeCoverage({ ...summary.kimi.coverage, ...summary.kimi.incremental });
        if (detail) warnings.push('Kimi ' + detail + '，已保留原有统计。');
        if (summary.kimi.incrementalError) {
          warnings.push('Kimi 本机日志增量追加失败，稍后会自动重试：' + summary.kimi.incrementalError + '。');
        }
      }
    } else {
      summary.kimi = { daysRebuilt: 0, earliestDate: null, skipped: true };
    }
  } catch (error) {
    skipProvider('kimi', error);
  }

  try {
    const dshProvider = deps.registry.get('dsh');
    if (dshProvider && typeof dshProvider.readLocalLog === 'function') {
      summary.dsh = await runLocalLogExclusive('dsh', () => {
        if (dshProvider.shouldPollLocalLog?.({ store: deps.store }) === false) {
          warnings.push('DeepSeek Harness 正在使用推送采集，已跳过本机日志重扫，避免重复计数。');
          return { skipped: true, reason: 'push', daysRebuilt: 0, earliestDate: null };
        }
        return rescanLocalLogs({
          providerId: 'dsh',
          store: deps.store,
          readLocalLog: (store) => dshProvider.readLocalLog({ store }, { retainAll: true }),
          onProgress: sendProgress
        });
      });
    } else {
      summary.dsh = { daysRebuilt: 0, earliestDate: null, skipped: true };
    }
  } catch (error) {
    skipProvider('dsh', error);
  }

  try {
    historySyncStatus.record(summary);
  } catch (_) {
    warnings.push('本次同步的诊断记录未能保存，请检查磁盘空间和写入权限。');
  }
  if (warnings.length) summary.warnings = warnings;
  try {
    await deps.diagnostics?.refreshHistory?.();
  } catch (_) { /* 诊断窗口关闭或刷新失败，不影响已提交的同步结果。 */ }

  // 历史保留提示:最早日期落在保留窗口外时给出建议天数(只提示不擅改)
  const historyDays = deps.store.get('data.historyDays');
  const earliest = [summary.deepseek, summary.codex, summary.kimi, summary.dsh]
    .map((r) => r && r.earliestDate)
    .filter(Boolean)
    .sort()[0] || null;
  if (earliest && Number.isInteger(historyDays) && historyDays > 0 && earliest < retentionStartDay(historyDays)) {
    summary.retentionHint = {
      historyDays,
      earliestDate: earliest,
      suggestedDays: inclusiveBeijingDayCount(earliest)
    };
  }

  if (deps.tokenSpeedRuntime && typeof deps.tokenSpeedRuntime.rebaselineAll === 'function') {
    deps.tokenSpeedRuntime.rebaselineAll();
  }

  // 重建本身已修改历史,即使后续轮询无新增数据或网络失败也要刷新缓存。
  if (typeof deps.broadcast === 'function') {
    deps.broadcast('providers:changed', deps.scheduler.getSnapshot(), { providerId: '__all__', channel: 'all' });
  }

  // 历史提交后再刷新平台当前状态。
  if (deps.scheduler && typeof deps.scheduler.pollAll === 'function') {
    await deps.scheduler.pollAll();
  }
  return summary;
}

// 两个入口同时请求时共享同一次扫描，每个调用方都能收到进度。
function createHistorySyncService(deps) {
  const historySyncStatus = deps.historySyncStatus || createHistorySyncStatus(deps.store);
  let running = null;
  const listeners = new Set();
  return async function sync(onProgress) {
    listeners.add(onProgress);
    try {
      if (!running) {
        running = runHistorySync(deps, historySyncStatus, progress => {
          for (const listener of listeners) listener?.(progress);
        }).finally(() => { running = null; });
      }
      return await running;
    } finally {
      listeners.delete(onProgress);
    }
  };
}

module.exports = { createHistorySyncService };
