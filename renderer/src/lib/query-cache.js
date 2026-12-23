// 按键共享请求和订阅。失效期间到达的旧响应不提交,有订阅者时补取最新数据。
// 相同内容的响应保留旧引用且不通知,避免后台轮询触发无意义的图表重绘。
export function createQueryCache(load, options = {}) {
  const entries = new Map();
  const maxInactive = Number.isInteger(options.maxInactive) ? Math.max(0, options.maxInactive) : 8;
  const retryDelays = Array.isArray(options.retryDelays)
    ? options.retryDelays.filter((delay) => Number.isFinite(delay) && delay >= 0)
    : [1000, 5000, 15000];
  const setTimer = options.setTimeout || setTimeout;
  const clearTimer = options.clearTimeout || clearTimeout;

  function sameValue(left, right) {
    if (Object.is(left, right)) return true;
    if (left == null || right == null) return false;
    try {
      const leftJson = JSON.stringify(left);
      return leftJson !== undefined && leftJson === JSON.stringify(right);
    } catch (_) {
      return false;
    }
  }

  function entryFor(key) {
    if (!entries.has(key)) {
      entries.set(key, {
        value: null,
        hasValue: false,
        stale: true,
        revision: 0,
        pending: null,
        error: null,
        retryAttempt: 0,
        retryTimer: null,
        listeners: new Set(),
        stateListeners: new Set(),
        state: { value: null, hasValue: false, loading: false, error: null, retryAttempt: 0 }
      });
    }
    return entries.get(key);
  }

  function hasConsumers(entry) {
    return entry.listeners.size > 0 || entry.stateListeners.size > 0;
  }

  function publishState(entry) {
    entry.state = {
      value: entry.value,
      hasValue: entry.hasValue,
      loading: Boolean(entry.pending),
      error: entry.error,
      retryAttempt: entry.retryAttempt
    };
    entry.stateListeners.forEach((listener) => listener());
  }

  function cancelRetry(entry) {
    if (entry.retryTimer !== null) clearTimer(entry.retryTimer);
    entry.retryTimer = null;
  }

  // 按最后一次释放的顺序回收旧日期和筛选组合，活跃订阅及在途请求不参与淘汰。
  function release(key, entry) {
    if (hasConsumers(entry) || entries.get(key) !== entry) return;
    cancelRetry(entry);
    if (entry.pending) return;
    entries.delete(key);
    entries.set(key, entry);
    if (entries.size <= maxInactive) return;
    const idle = [];
    entries.forEach((item, id) => {
      if (!item.pending && !hasConsumers(item)) idle.push(id);
    });
    for (let i = 0; i < idle.length - maxInactive; i++) entries.delete(idle[i]);
  }

  function scheduleRetry(entry, key) {
    if (!hasConsumers(entry) || entry.pending || !entry.stale || entry.retryTimer !== null) return;
    const delay = retryDelays[entry.retryAttempt - 1];
    if (!Number.isFinite(delay)) return;
    entry.retryTimer = setTimer(() => {
      entry.retryTimer = null;
      if (hasConsumers(entry)) request(key);
    }, delay);
  }

  function request(key) {
    const entry = entryFor(key);
    if (entry.pending) return entry.pending;
    if (!entry.stale) return Promise.resolve();
    cancelRetry(entry);
    const revision = entry.revision;
    entry.error = null;
    let failed = false;
    entry.pending = Promise.resolve().then(() => load(key)).then((value) => {
      if (revision !== entry.revision) return;
      const unchanged = entry.hasValue && sameValue(entry.value, value);
      entry.hasValue = true;
      entry.stale = false;
      entry.error = null;
      entry.retryAttempt = 0;
      if (!unchanged) {
        entry.value = value;
        entry.listeners.forEach((listener) => listener());
      }
    }).catch((error) => {
      if (revision !== entry.revision) return;
      failed = true;
      entry.error = error && error.message ? error.message : String(error || '读取失败');
      entry.retryAttempt += 1;
      // 保留上次成功值；状态订阅会区分旧数据与首次加载失败。
    }).finally(() => {
      entry.pending = null;
      if (revision !== entry.revision) {
        if (hasConsumers(entry)) request(key);
        else release(key, entry);
        return;
      }
      publishState(entry);
      if (failed) scheduleRetry(entry, key);
      release(key, entry);
    });
    publishState(entry);
    return entry.pending;
  }

  return {
    read(key) { return entryFor(key).value; },
    readState(key) { return entryFor(key).state; },
    request,
    retry(key) {
      const entry = entryFor(key);
      entry.stale = true;
      entry.revision += 1;
      entry.retryAttempt = 0;
      cancelRetry(entry);
      return request(key);
    },
    subscribe(key, listener) {
      const entry = entryFor(key);
      entry.listeners.add(listener);
      request(key);
      return () => {
        entry.listeners.delete(listener);
        release(key, entry);
      };
    },
    subscribeState(key, listener) {
      const entry = entryFor(key);
      entry.stateListeners.add(listener);
      request(key);
      return () => {
        entry.stateListeners.delete(listener);
        release(key, entry);
      };
    },
    invalidate(matches = () => true) {
      entries.forEach((entry, key) => {
        if (!matches(key)) return;
        entry.stale = true;
        entry.revision += 1;
        entry.retryAttempt = 0;
        cancelRetry(entry);
        if (hasConsumers(entry)) request(key);
      });
    }
  };
}
