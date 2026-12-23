const { wslDistroFromPath } = require('../providers/kimi/wsl-roots');
const fs = require('node:fs');

function createLocalLogWatchService(options = {}) {
  const registry = options.registry;
  const store = options.store;
  const fsImpl = options.fsImpl || fs;
  const onProviderChanged = options.onProviderChanged || (() => {});
  const onStatus = options.onStatus || (() => {});
  const setTimeoutFn = options.setTimeoutFn || setTimeout;
  const clearTimeoutFn = options.clearTimeoutFn || clearTimeout;
  const debounceMs = Number.isFinite(Number(options.debounceMs))
    ? Number(options.debounceMs)
    : 500;
  const states = Object.create(null);
  let stopping = false;

  function stateFor(providerId) {
    if (!states[providerId]) {
      states[providerId] = {
        watchers: new Map(),
        desiredRoots: [],
        failures: new Map(),
        timer: null,
        debounceGeneration: 0,
        delayed: true,
        reason: 'not-started'
      };
    }
    return states[providerId];
  }

  function getStatus(providerId) {
    const state = states[providerId];
    return state
      ? {
          watching: state.watchers.size > 0,
          delayed: !!state.delayed,
          reason: state.reason || null
        }
      : { watching: false, delayed: true, reason: 'not-started' };
  }

  function publishStatus(providerId) {
    onStatus(providerId, getStatus(providerId));
  }

  function setStatus(providerId, delayed, reason) {
    const state = stateFor(providerId);
    state.delayed = delayed === true;
    state.reason = reason || null;
    publishStatus(providerId);
  }

  function refreshStatus(providerId) {
    const state = stateFor(providerId);
    let reason = null;
    if (!state.desiredRoots.length) {
      reason = state.failures.values().next().value || 'missing-root';
    } else {
      for (const root of state.desiredRoots) {
        if (!state.watchers.has(root)) {
          reason = state.failures.get(root) || 'watch-error';
          break;
        }
      }
    }
    const delayed = !state.desiredRoots.length || state.watchers.size < state.desiredRoots.length;
    setStatus(providerId, delayed, delayed ? reason : null);
  }

  function scheduleProviderScan(providerId) {
    const state = stateFor(providerId);
    if (state.timer !== null) clearTimeoutFn(state.timer);
    state.debounceGeneration += 1;
    const generation = state.debounceGeneration;
    state.timer = setTimeoutFn(() => {
      if (stopping || state.debounceGeneration !== generation) return;
      state.timer = null;
      try {
        const result = onProviderChanged(providerId);
        if (result && typeof result.catch === 'function') result.catch(() => {});
      } catch (_) {}
    }, debounceMs);
  }

  function closeWatcher(state, root, watcher) {
    if (state.watchers.get(root) === watcher) state.watchers.delete(root);
    try {
      watcher.close();
    } catch (_) {}
  }

  function resolveRoots(provider) {
    const ctx = { store };
    const value = typeof provider.localLogRoots === 'function'
      ? provider.localLogRoots(ctx)
      : provider.localLogRoot(ctx);
    const list = Array.isArray(value) ? value : [value];
    return Array.from(new Set(list
      .filter((root) => typeof root === 'string')
      .map((root) => root.trim())
      .filter(Boolean)));
  }

  function ensure(providerId) {
    if (stopping) return false;
    const provider = registry && typeof registry.get === 'function'
      ? registry.get(providerId)
      : null;
    if (!provider || !provider.capabilities || !provider.capabilities.localLog
      || (typeof provider.localLogRoot !== 'function' && typeof provider.localLogRoots !== 'function')) {
      return false;
    }

    const state = stateFor(providerId);
    let roots;
    try {
      roots = resolveRoots(provider);
    } catch (_) {
      // 已有监听不因一次配置读取失败而中断;首次启动仍按缺少目录处理。
      if (state.watchers.size) return true;
      state.desiredRoots = [];
      state.failures = new Map([['', 'missing-root']]);
      refreshStatus(providerId);
      return false;
    }

    const existingRoots = [];
    state.failures = new Map();
    roots.forEach((root) => {
      // WSL 只走有运行状态保护的异步轮询，避免同步文件探测唤醒已停机的发行版。
      if (wslDistroFromPath(root)) {
        state.failures.set(root, 'poll-only');
        return;
      }
      let exists = false;
      try {
        exists = fsImpl.existsSync(root);
      } catch (_) {}
      if (exists) existingRoots.push(root);
      else state.failures.set(root, 'missing-root');
    });

    for (const [root, watcher] of Array.from(state.watchers.entries())) {
      if (!existingRoots.includes(root)) closeWatcher(state, root, watcher);
    }
    state.desiredRoots = existingRoots;

    existingRoots.forEach((root) => {
      if (state.watchers.has(root)) return;
      let watcher;
      try {
        watcher = fsImpl.watch(root, { recursive: true }, () => {
          scheduleProviderScan(providerId);
        });
      } catch (_) {
        state.failures.set(root, 'watch-error');
        return;
      }

      state.watchers.set(root, watcher);
      state.failures.delete(root);
      watcher.on('error', () => {
        if (stopping || state.watchers.get(root) !== watcher) return;
        state.watchers.delete(root);
        state.failures.set(root, 'watch-error');
        closeWatcher(state, root, watcher);
        refreshStatus(providerId);
      });
      watcher.on('close', () => {
        if (stopping || state.watchers.get(root) !== watcher) return;
        state.watchers.delete(root);
        state.failures.set(root, 'watch-close');
        refreshStatus(providerId);
      });
    });

    refreshStatus(providerId);
    return state.watchers.size > 0;
  }

  function start() {
    stopping = false;
    const providers = registry && typeof registry.list === 'function' ? registry.list() : [];
    providers.forEach((provider) => ensure(provider.id));
  }

  function stop() {
    stopping = true;
    Object.keys(states).forEach((providerId) => {
      const state = states[providerId];
      state.debounceGeneration += 1;
      if (state.timer !== null) {
        clearTimeoutFn(state.timer);
        state.timer = null;
      }
      for (const [root, watcher] of Array.from(state.watchers.entries())) {
        closeWatcher(state, root, watcher);
      }
      state.desiredRoots = [];
      state.failures = new Map();
    });
  }

  return {
    start,
    ensure,
    stop,
    getStatus
  };
}

module.exports = { createLocalLogWatchService };
