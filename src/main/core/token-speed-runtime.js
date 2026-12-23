const { snapshotReader } = require('./log-state');
const { localDayStr } = require('./beijing-calendar');
const { effectiveDshDayTotal } = require('./dsh-usage-merge');
const { normalizeTokenSpeedSettings } = require('./token-speed-settings');
const {
  createTokenSpeedTracker,
  PROVIDER_IDS,
  SAMPLE_INTERVAL_MS
} = require('./token-speed-tracker');
const { createLocalLogWatchService } = require('./local-log-watch-service');

const PERSIST_INTERVAL_MS = 60000;
const STORAGE_KEY = 'tokenSpeedRuntime';
const KIMI_DESKTOP_BASELINE_KEY = 'tokenSpeedMigrations.kimiDesktopLogRoot';

function readObservation(store, providerId, at) {
  const dayKey = localDayStr(at);
  let totalTokens;
  if (providerId === 'dsh') {
    totalTokens = effectiveDshDayTotal(store, dayKey);
  } else {
    const daily = store.get('usageDaily') || {};
    const row = daily[providerId + ':' + dayKey];
    totalTokens = Number(row && row.total) || 0;
  }
  return {
    providerId,
    dayKey,
    totalTokens,
    observedAt: at
  };
}

function createTokenSpeedRuntime(options = {}) {
  const store = options.store;
  const registry = options.registry;
  const scheduler = options.scheduler;
  const broadcast = options.broadcast || (() => {});
  const now = options.now || Date.now;
  const setIntervalFn = options.setIntervalFn || setInterval;
  const clearIntervalFn = options.clearIntervalFn || clearInterval;
  const trackerFactory = options.trackerFactory || createTokenSpeedTracker;
  const watchServiceFactory = options.watchServiceFactory || createLocalLogWatchService;
  const tracker = trackerFactory({ now });

  let enabled = false;
  let running = false;
  let sampleTimer = null;
  let persistTimer = null;
  let settings = normalizeTokenSpeedSettings(store.get('data.tokenSpeed'));
  const initializingProviders = new Set();
  let kimiGapStart = null;

  function getSnapshot() {
    if (!enabled) {
      return {
        enabled: false,
        intervalSeconds: settings.intervalSeconds,
        providerFilter: settings.providerFilter,
        providers: [],
        series: {}
      };
    }
    return Object.assign({ enabled: true }, tracker.getSnapshot({
      intervalSeconds: settings.intervalSeconds,
      providerFilter: settings.providerFilter,
      at: now()
    }));
  }

  function broadcastSnapshot() {
    broadcast('token-speed:changed', getSnapshot());
  }

  function poll(providerId, channel, options) {
    if (!scheduler || typeof scheduler.poll !== 'function') return;
    try {
      const result = scheduler.poll(providerId, channel, options);
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch (_) {}
  }

  const watchService = watchServiceFactory({
    registry,
    store,
    onProviderChanged(providerId) {
      if (enabled) poll(providerId, 'localLog', { fromWatcher: true });
    },
    onStatus(providerId, status) {
      if (!PROVIDER_IDS.includes(providerId)) return;
      tracker.setDelayed(providerId, status.delayed === true);
      if (enabled) broadcastSnapshot();
    }
  });

  function stopTimers() {
    if (sampleTimer !== null) {
      clearIntervalFn(sampleTimer);
      sampleTimer = null;
    }
    if (persistTimer !== null) {
      clearIntervalFn(persistTimer);
      persistTimer = null;
    }
  }

  function sampleOnce() {
    if (!enabled) return;
    tracker.sample(now());
    broadcastSnapshot();
  }

  function flush() {
    if (!enabled) return false;
    store.set(STORAGE_KEY, tracker.serialize(now()));
    return true;
  }

  function enable() {
    enabled = true;
    const at = now();
    const initial = snapshotReader(store);
    const saved = initial.get(STORAGE_KEY);
    const hydrated = tracker.hydrate(saved, at);
    initializingProviders.clear();
    // 老版本已有速度历史,但从未包含当前客户端目录;升级后的首轮补扫同样只建基线。
    if (initial.get(KIMI_DESKTOP_BASELINE_KEY) !== true) initializingProviders.add('kimi');
    if (!hydrated) {
      tracker.clear();
      if (saved !== undefined) store.delete(STORAGE_KEY);
      PROVIDER_IDS.forEach((providerId) => initializingProviders.add(providerId));
    }
    PROVIDER_IDS.forEach((providerId) => {
      const observation = readObservation(initial, providerId, at);
      if (providerId === 'kimi') {
        const prior = hydrated && saved.states?.kimi;
        // 仅在上次发生断采且日累计与基线一致时恢复。首次迁移或账本已重建时只建基线。
        kimiGapStart = prior?.sourceStatus === 'unavailable' && !initializingProviders.has(providerId)
          && prior.rawDay === observation.dayKey && prior.rawTotal === observation.totalTokens
          ? prior.points?.findLast(point => point.valid)?.time ?? null
          : null;
      }
      if (hydrated) tracker.observe(observation);
      else tracker.rebaseline(observation);
    });
    tracker.sample(at);
    watchService.start();
    sampleTimer = setIntervalFn(sampleOnce, SAMPLE_INTERVAL_MS);
    persistTimer = setIntervalFn(flush, PERSIST_INTERVAL_MS);
    poll('deepseek', 'usage');
    poll('codex', 'localLog');
    poll('kimi', 'localLog');
    poll('dsh', 'localLog');
    broadcastSnapshot();
  }

  function disable() {
    stopTimers();
    watchService.stop();
    tracker.clear();
    initializingProviders.clear();
    store.delete(STORAGE_KEY);
    enabled = false;
    broadcastSnapshot();
  }

  function applySettings() {
    // 迷你模式也需要速度数据:窗口迷你化期间强制启用采样
    const current = snapshotReader(store);
    const shouldEnable = current.get('components.tokenSpeed') === true
      || current.get('window.miniMode') === true;
    settings = normalizeTokenSpeedSettings(current.get('data.tokenSpeed'));
    if (shouldEnable && !enabled) {
      enable();
    } else if (!shouldEnable && enabled) {
      disable();
    } else if (!shouldEnable) {
      tracker.clear();
      store.delete(STORAGE_KEY);
    } else {
      broadcastSnapshot();
    }
  }

  function start() {
    if (running) return;
    running = true;
    applySettings();
  }

  function observeProvider(providerId, observedAt = now(), detail = {}) {
    if (!enabled || !PROVIDER_IDS.includes(providerId)) return false;
    const observation = readObservation(store, providerId, observedAt);
    if (providerId === 'kimi' && detail.liveByDay) {
      if (kimiGapStart !== null && detail.priorUsage?.length) {
        tracker.restoreGap('kimi', kimiGapStart, detail.priorUsage);
      }
      if (detail.scanComplete) kimiGapStart = null;
      // 历史总量更新基线，实时速度只累计边界之后补齐的记录。
      tracker.observe({ ...observation, liveTokens: detail.liveByDay[observation.dayKey] || 0 });
      if (detail.scanComplete && initializingProviders.delete(providerId)) {
        store.set(KIMI_DESKTOP_BASELINE_KEY, true);
      }
    } else if (initializingProviders.has(providerId)) {
      // 首次补扫可能跨多个 4MB 批次;完成前只更新基线,避免历史用量形成速度峰值。
      tracker.rebaseline(observation);
      if (detail.channel !== 'localLog' || detail.scanComplete !== false) {
        initializingProviders.delete(providerId);
        if (providerId === 'kimi') store.set(KIMI_DESKTOP_BASELINE_KEY, true);
      }
    } else {
      tracker.observe(observation);
    }
    const provider = registry && typeof registry.get === 'function'
      ? registry.get(providerId)
      : null;
    if (provider && provider.capabilities && provider.capabilities.localLog) {
      watchService.ensure(providerId);
    }
    return true;
  }

  function markProviderUnavailable(providerId, detail = {}) {
    if (!enabled || !PROVIDER_IDS.includes(providerId)) return false;
    tracker.markUnavailable(providerId, {
      at: Number.isFinite(Number(detail.observedAt)) ? Number(detail.observedAt) : now(),
      reason: detail.channel || 'source'
    });
    broadcastSnapshot();
    return true;
  }

  function rebaselineAll(at = now()) {
    if (!enabled) return false;
    kimiGapStart = null;
    initializingProviders.clear();
    PROVIDER_IDS.forEach((providerId) => {
      tracker.rebaseline(readObservation(store, providerId, at));
    });
    tracker.sample(at);
    broadcastSnapshot();
    return true;
  }

  function stop() {
    if (!running) return;
    if (enabled) flush();
    stopTimers();
    watchService.stop();
    enabled = false;
    running = false;
  }

  return {
    start,
    applySettings,
    observeProvider,
    markProviderUnavailable,
    rebaselineAll,
    getSnapshot,
    flush,
    stop,
    isEnabled() {
      return enabled;
    }
  };
}

module.exports = {
  PERSIST_INTERVAL_MS,
  STORAGE_KEY,
  readObservation,
  createTokenSpeedRuntime
};
