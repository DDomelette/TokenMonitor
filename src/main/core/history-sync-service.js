const { retentionStartDay } = require('./usage-retention');
const { inclusiveBeijingDayCount } = require('./beijing-calendar');
const { syncDeepSeekHistory, rescanLocalLogs, scanLocalLogIncremental } = require('./history-sync');
const { summarizeProviderError } = require('./provider-error-summary');
const { UsageFetcher } = require('../providers/deepseek/usage');
const { httpGet } = require('./http');
const { SYSTEM_PROXY_VALUE, resolveElectronSystemProxy } = require('./proxy-settings');

async function runHistorySync(deps, sendProgress) {
  const readStore = (k) => deps.store.get(k);
  const writeStore = (k, v) => deps.store.set(k, v);
  const runLocalLogExclusive = (providerId, operation) =>
    deps.scheduler && typeof deps.scheduler.runExclusive === 'function'
      ? deps.scheduler.runExclusive(providerId, 'localLog', operation)
      : operation();
  const summary = {};
  const warnings = [];
  const providerLabels = { deepseek: 'DeepSeek', codex: 'Codex', kimi: 'Kimi', dsh: 'DeepSeek Harness' };

  function describeSyncError(error) {
    if (error?.code === 'RETENTION_CHANGED') return '同步期间保留天数已更改，请重新同步';
    if (error && error.code === 'LOCAL_LOG_SOURCE_INCOMPLETE') return '日志来源不完整，已保留原有统计';
    if (error && error.code === 'LOCAL_LOG_RESCAN_INCOMPLETE') return '本机日志扫描未在限定轮次内完成';
    if (/Codex usage migration failed/i.test(String((error && error.message) || ''))) return '本机日志读取失败';
    return summarizeProviderError(error);
  }

  function skipProvider(providerId, error) {
    const label = providerLabels[providerId] || providerId;
    const detail = describeSyncError(error);
    summary[providerId] = { skipped: true, reason: 'failed' };
    warnings.push(label + ' 历史同步失败，已跳过：' + detail + '。');
    try {
      console.warn('[sync:history] ' + providerId + ' failed: '
        + (error && error.code ? error.code + ': ' : '') + detail);
    } catch (_) { /* 日志失败不影响同步 */ }
  }

  function wslSkipWarning(distros) {
    const scope = Array.isArray(distros) && distros.length ? '（' + distros.join('、') + '）' : '';
    return '在 WSL' + scope + ' 中未找到 Kimi 日志，对应程序可能未启动或已不再使用；已跳过该来源，现有 Kimi 历史已保留。';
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
      summary.codex = deps.codexUsageRuntime
        ? await deps.codexUsageRuntime.rebuild({ onProgress: sendProgress })
        : await runLocalLogExclusive('codex', () => rescanLocalLogs({
          providerId: 'codex',
          store: deps.store,
          readLocalLog: (store) => codexProvider.readLocalLog({ store }, { retainAll: true }),
          onProgress: sendProgress
        }));
    } else {
      summary.codex = { daysRebuilt: 0, earliestDate: null, skipped: true };
    }
  } catch (error) {
    skipProvider('codex', error);
  }

  // Kimi 单独隔离:全量重建遇到不可用的 WSL 源时，事务性回滚本轮重建，
  // 保留已有历史并改走分批增量追加可读来源，把缺失来源作为提示返回。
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
          if (!error || error.code !== 'WSL_LOG_ROOT_UNAVAILABLE') throw error;
          const wslDistros = Array.isArray(error.wslDistros) ? error.wslDistros : [];
          try {
            const incremental = await scanLocalLogIncremental({
              providerId: 'kimi',
              readLocalLog: () => kimiProvider.readLocalLog({ store: deps.store }),
              onProgress: sendProgress
            });
            return { skipped: true, reason: 'wsl-unavailable', wslDistros, incremental };
          } catch (incrementalError) {
            return {
              skipped: true,
              reason: 'wsl-unavailable',
              wslDistros,
              incrementalError: describeSyncError(incrementalError)
            };
          }
        }
      });
      if (summary.kimi && summary.kimi.reason === 'wsl-unavailable') {
        warnings.push(wslSkipWarning(summary.kimi.wslDistros));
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

  if (warnings.length) summary.warnings = warnings;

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
  let running = null;
  const listeners = new Set();
  return async function sync(onProgress) {
    listeners.add(onProgress);
    try {
      if (!running) {
        running = runHistorySync(deps, progress => {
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
