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

// 覆盖信息会穿过运行时错误边界并进入诊断报告，仅保留计数。
function coverageCounts(coverage) {
  const result = {};
  for (const key of ['missingDays', 'missingFiles', 'shortenedFiles', 'deferredFiles']) {
    const count = coverage?.[key];
    if (Number.isSafeInteger(count) && count > 0) result[key] = count;
  }
  return result;
}

function incompleteSource(providerId, coverage = {}) {
  return Object.assign(new Error('日志来源不完整，已保留原有统计'), {
    code: 'LOCAL_LOG_SOURCE_INCOMPLETE', providerId, coverage: coverageCounts(coverage)
  });
}

// 不允许未覆盖的旧日期被空结果覆盖。正常的去重修正仍可以降低同日总量。
function assertDayCoverage(providerId, previous, rebuilt) {
  const missingDays = Object.keys(previous || {}).filter(key =>
    key.startsWith(providerId + ':') && !Object.hasOwn(rebuilt, key)).length;
  if (missingDays) throw incompleteSource(providerId, { missingDays });
}

// 同一天可能有多个会话。即便日期齐全，也不能用缺失文件或截断文件替换已读内容。
function cursorGaps(previous, rebuilt, options = {}) {
  const { identity = key => key, legacyOffsets = false } = options;
  let missingFiles = 0;
  let shortenedFiles = 0;
  let deferredFiles = 0;
  for (const [key, cursor] of Object.entries(previous || {})) {
    const offset = Number(cursor?.offset) || 0;
    const candidate = rebuilt?.[identity(key)];
    const next = Number(candidate?.offset) || 0;
    // 旧版口径迁移时位置可能失效，文件仍须可读，另由调用方校验各日总量。
    if (offset > next && (!legacyOffsets || !next)) {
      if (!candidate) missingFiles++;
      else if (cursor.relocated) deferredFiles++;
      else shortenedFiles++;
    }
  }
  return { missingFiles, shortenedFiles, deferredFiles };
}

function assertCursorCoverage(providerId, previous, rebuilt, options) {
  const gaps = cursorGaps(previous, rebuilt, options);
  if (gaps.missingFiles || gaps.shortenedFiles || gaps.deferredFiles) throw incompleteSource(providerId, gaps);
}

module.exports = { snapshotReader, commitLogState, incompleteSource, assertDayCoverage, assertCursorCoverage, cursorGaps, coverageCounts };
