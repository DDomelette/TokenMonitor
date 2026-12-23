// electron-store 每次 get 都会解析整个文件。一次同步查询只取一份快照，禁止跨 await 缓存。
function snapshotReader(store) {
  const snapshot = store?.store;
  if (!snapshot || typeof snapshot !== 'object') return store;
  return {
    commit: changes => commitLogState(store, changes, snapshot),
    get(key) { return key.split('.').reduce((node, part) => node?.[part], snapshot); }
  };
}

// 运行时一次替换整份快照。轻量 get/set 存储在写失败时恢复旧值。
function commitLogState(store, changes, snapshot = store.store) {
  if (snapshot && typeof snapshot === 'object') {
    const next = { ...snapshot };
    for (const [key, value] of Object.entries(changes)) {
      const parts = key.split('.');
      const leaf = parts.pop();
      let node = next;
      for (const part of parts) {
        node[part] = { ...node[part] };
        node = node[part];
      }
      node[leaf] = value;
    }
    store.store = next;
    return;
  }
  const prior = [];
  try {
    for (const [key, value] of Object.entries(changes)) {
      prior.push([key, store.get(key)]);
      store.set(key, value);
    }
  } catch (error) {
    for (const [key, value] of prior.reverse()) {
      try {
        if (value === undefined && store.delete) store.delete(key);
        else store.set(key, value);
      } catch (_) { /* 保留最初的写入错误 */ }
    }
    throw error;
  }
}

function incompleteSource(providerId) {
  return Object.assign(new Error('日志来源不完整，已保留原有统计'), {
    code: 'LOCAL_LOG_SOURCE_INCOMPLETE', providerId
  });
}

// 不允许未覆盖的旧日期被空结果覆盖。正常的去重修正仍可以降低同日总量。
function assertDayCoverage(providerId, previous, rebuilt) {
  for (const key of Object.keys(previous || {})) {
    if (key.startsWith(providerId + ':') && !Object.hasOwn(rebuilt, key)) {
      throw incompleteSource(providerId);
    }
  }
}

// 同一天可能有多个会话。即便日期齐全，也不能用缺失文件或截断文件替换已读内容。
function assertCursorCoverage(providerId, previous, rebuilt, options = {}) {
  const { identity = key => key, legacyOffsets = false } = options;
  for (const [key, cursor] of Object.entries(previous || {})) {
    const offset = Number(cursor?.offset) || 0;
    const next = Number(rebuilt?.[identity(key)]?.offset) || 0;
    // 旧版口径迁移时位置可能失效，文件仍须可读，另由调用方校验各日总量。
    if (offset > next && (!legacyOffsets || !next)) {
      throw incompleteSource(providerId);
    }
  }
}

module.exports = { snapshotReader, commitLogState, incompleteSource, assertDayCoverage, assertCursorCoverage };
