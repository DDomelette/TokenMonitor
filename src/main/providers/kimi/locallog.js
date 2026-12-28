// Kimi wire.jsonl 行解析 + 本地日志通道读取。
const fs = require('fs');
const path = require('node:path');
const { rescanLocalLogs } = require('../../core/history-sync');
const { commitLogState, incompleteSource } = require('../../core/log-state');
const { DEFAULT_ROOT, DESKTOP_ROOT, DEFAULT_ROOTS, resolveKimiLogRoots, resolveKimiSources, relocateCursors } = require('./log-roots');
const {
  scanFileBatch,
  localDayStr,
  rollupDaily,
  normalizeTimestampMs,
  incrementDiagnostic
} = require('../../core/locallog');
const { filterUsageDaily } = require('../../core/usage-retention');
const { mergeDailyUsage } = require('../../core/daily-usage');
const { createWslPathGuard, wslDistroFromPath } = require('./wsl-roots');

const MATCH = /wire\.jsonl$/;
const CURSOR_KEY = 'localLogCursors.kimi';
// total 口径改为含缓存后，在临时存储重建旧版统计和游标，完成后标记一次。
const MIGRATION_KEY = 'localLogMigrations.kimiTotalIncludesCached';

async function pathAccessible(target) {
  try {
    await fs.promises.access(target);
    return true;
  } catch (_) {
    return false;
  }
}

// 解析单行:usage.record 行,input=inputOther,cached=inputCacheRead,output=output,ts 取 data.time(epoch ms)。
// total 含缓存读取(与 codex total_tokens / deepseek 平台口径一致),历史旧口径数据由下方迁移重建。
function parseWireLine(line, diagnostics, nowMs) {
  if (!line) return null;
  try {
    const data = JSON.parse(line);
    if (!data || data.type !== 'usage.record' || !data.usage) return null;
    const ts = normalizeTimestampMs(data.time, nowMs);
    if (ts === null) {
      incrementDiagnostic(diagnostics, 'invalidTimestamp');
      return null;
    }
    const usage = data.usage;
    const input = usage.inputOther || 0;
    const cached = usage.inputCacheRead || 0;
    const output = usage.output || 0;
    return {
      ts: ts,
      model: data.model || null,
      usage: {
        input: input,
        cached: cached,
        output: output,
        total: input + cached + output
      }
    };
  } catch (e) {
    return null;
  }
}

// 旧版升级在独立存储中重建全部批次，补入缓存读取量，不允许原有某天的总量缩水。
async function migrateTotals(ctx, opts, desktop, nowMs) {
  const records = [];
  const liveByDay = {};
  const localLogBoundaries = new Map();
  let localLogStatus;
  const result = await rescanLocalLogs({
    store: ctx.store, providerId: 'kimi', legacyOffsets: true,
    normalizeCursors: cursors => relocateCursors(cursors, desktop),
    validateDaily(current, rebuilt) {
      for (const [key, row] of Object.entries(current)) {
        if (key.startsWith('kimi:') && rebuilt[key].total < row.total) throw incompleteSource('kimi');
      }
    },
    async readLocalLog(shadow) {
      const batch = await readLocalLog({ store: shadow, localLogBoundaries }, { ...opts, retainAll: true, nowMs });
      records.push(...batch.records);
      localLogStatus = batch.localLogStatus;
      for (const [day, total] of Object.entries(batch.liveByDay || {})) {
        liveByDay[day] = (liveByDay[day] || 0) + total;
      }
      return batch;
    }
  });
  if (ctx.localLogBoundaries) {
    for (const root of localLogBoundaries.keys()) ctx.localLogBoundaries.set(root, null);
  }
  return { records, bytesRead: result.bytesRead, complete: true, liveByDay, localLogStatus };
}

// 异步增量扫描本机 kimi 日志,返回 ScanBatch({ records, complete, bytesRead });
// 并按日聚合增量合并进 store 键 'usageDaily'。
async function readLocalLog(ctx, opts) {
  const store = ctx && ctx.store;
  const diagnostics = opts && opts.diagnostics;
  const requestedNowMs = opts && opts.nowMs;
  const parsedNowMs = Number(requestedNowMs);
  const nowMs = requestedNowMs !== null
    && requestedNowMs !== undefined
    && Number.isFinite(parsedNowMs)
    ? parsedNowMs
    : Date.now();
  const { roots, desktop } = resolveKimiSources(store);
  const guard = createWslPathGuard(opts);
  let skippedWslPath = false;
  const unavailableWslDistros = new Set();
  const noteUnavailableWsl = (target) => {
    const distro = wslDistroFromPath(target);
    if (distro) unavailableWslDistros.add(distro);
  };
  const canAccessPath = async (target) => {
    const allowed = await guard(target);
    if (!allowed) {
      skippedWslPath = true;
      noteUnavailableWsl(target);
    }
    return allowed;
  };
  const accessibleRoots = [];
  for (const root of roots) {
    // 文件监听只来自本机，避免每次写入都等待 WSL 查询；定时轮询仍检查所有来源。
    if (opts?.localOnly && !opts.retainAll && store.get(MIGRATION_KEY) && wslDistroFromPath(root)) continue;
    const accessible = await canAccessPath(root) && await pathAccessible(root);
    if (accessible) accessibleRoots.push(root);
    else if (wslDistroFromPath(root)) {
      skippedWslPath = true;
      noteUnavailableWsl(root);
    }
  }
  const migrating = !store.get(MIGRATION_KEY);
  if (migrating && !opts?.retainAll && Object.keys(store.get('usageDaily') || {}).some(key => key.startsWith('kimi:'))) {
    return migrateTotals(ctx, opts, desktop, nowMs);
  }
  const previous = store.get(CURSOR_KEY) || {};
  const cursors = migrating ? {} : structuredClone(previous);
  if (desktop && accessibleRoots.includes(desktop.active)) relocateCursors(cursors, desktop);
  // 直到所有根都读取成功才提交。中途失败、第二个目录不可读均不推进真实游标。
  // 只在调度器的首次扫描及新目录建立边界，已完成的根用 null 标记。
  const boundaries = ctx.localLogBoundaries;
  const liveByDay = {};
  let catchingUp = false;
  let fileCount = 0;
  let deferredFiles = 0;
  let shortenedFiles = 0;
  const priorUsage = [];
  let lastRecordAt = 0;
  const records = [];
  let complete = true;
  let bytesRead = 0;
  for (const root of accessibleRoots) {
    const first = boundaries && !boundaries.has(root);
    if (first) boundaries.set(root, new Map());
    const sizes = boundaries?.get(root);
    if (sizes) catchingUp = true;
    const batch = await scanFileBatch({
      root, canAccessPath, match: MATCH, pendingCursors: cursors,
      preserveOffsets: !opts?.retainAll,
      validateCursor(cursor, stat) {
        if (!cursor.relocated) return;
        // 迁移可能缩短旧文件。保留原位置，不把该文件从头入账，也不阻断其他会话。
        // 若旧会话恢复写入，只读首次观察到的文件末尾以后、时间也更新的事件。
        const tail = cursor.relocationTail;
        if (tail && stat.size > tail.offset) {
          cursor.offset = tail.offset;
          cursor.ignoreThrough = tail.observedAt;
          delete cursor.relocationTail;
        } else if (stat.size < cursor.offset) {
          if (!tail || stat.size < tail.offset) {
            cursor.relocationTail = { offset: stat.size, observedAt: nowMs };
          }
          deferredFiles++;
          return false;
        }
        delete cursor.relocated;
      },
      acceptUsage(record, cursor) {
        return !cursor.ignoreThrough || record.ts > cursor.ignoreThrough;
      },
      initialSizes: first ? sizes : null,
      onUsage(record, file, cursor) {
        cursor.lastUsageAt = Math.max(record.ts, cursor.lastUsageAt || 0);
        if (!boundaries) return;
        if (cursor.offset <= (sizes?.get(file) || 0)) {
          // 补扫不作为本轮速度增量。仅将已有游标中漏掉的请求时间和数量交给缺口恢复。
          if (!migrating && previous[file]?.offset && !opts?.retainAll) {
            priorUsage.push({ time: record.ts, tokens: record.usage.total });
          }
          return;
        }
        const day = localDayStr(record.ts);
        liveByDay[day] = (liveByDay[day] || 0) + record.usage.total;
      },
      providerId: 'kimi', parseLine: parseWireLine, diagnostics, nowMs,
      prioritizeRecent: root === desktop?.active,
      chunkBytes: opts && opts.chunkBytes,
      maxBytesPerScan: opts && opts.maxBytesPerScan,
      yieldToLoop: opts && opts.yieldToLoop
    });
    fileCount += batch.fileCount || 0;
    shortenedFiles += batch.shortenedFiles || 0;
    records.push(...batch.records);
    complete = complete && batch.complete !== false;
    bytesRead += batch.bytesRead;
  }
  if (deferredFiles && (deferredFiles === fileCount || opts?.retainAll)) {
    throw incompleteSource('kimi', { deferredFiles });
  }
  if (opts?.retainAll && skippedWslPath) {
    const distros = [...unavailableWslDistros];
    const error = new Error('WSL 日志目录暂不可用');
    error.code = 'WSL_LOG_ROOT_UNAVAILABLE';
    error.wslDistros = distros;
    throw error;
  }

  const changes = {};
  if (migrating || JSON.stringify(cursors) !== JSON.stringify(previous)) changes[CURSOR_KEY] = cursors;
  if (records.length || migrating) {
    const current = store.get('usageDaily') || {};
    if (migrating) {
      // 旧口径已有历史时不能因空目录直接删数据。
      if (!records.length && Object.keys(current).some(key => key.startsWith('kimi:'))) {
        throw incompleteSource('kimi');
      }
      changes[MIGRATION_KEY] = true;
    }
    const rolled = rollupDaily(records, diagnostics, nowMs);
    const daily = opts && opts.retainAll ? rolled : filterUsageDaily(rolled, store.get('data.historyDays'), nowMs);
    // 新安装或临时重建存储不含旧口径历史。
    changes.usageDaily = migrating ? { ...current, ...daily } : mergeDailyUsage(current, daily);
  }
  if (Object.keys(changes).length) commitLogState(store, changes);
  const result = { records, complete, bytesRead };
  if (deferredFiles) result.deferredFiles = deferredFiles;
  if (shortenedFiles) result.shortenedFiles = shortenedFiles;
  if (boundaries) {
    for (const cursor of Object.values(cursors)) lastRecordAt = Math.max(lastRecordAt, cursor.lastUsageAt || 0);
    const offline = roots.some(root => !accessibleRoots.includes(root) && !wslDistroFromPath(root)
      && (root === desktop?.active && desktop.configured
        || Object.keys(previous).some(file => file.startsWith(root + path.sep))));
    result.localLogStatus = {
      state: !complete ? 'catching-up' : offline ? 'unavailable' : !fileCount ? 'missing' : 'ready',
      ...(deferredFiles ? { deferredFiles } : {}),
      lastRecordAt: lastRecordAt || null
    };
    if (catchingUp) result.liveByDay = liveByDay;
    if (priorUsage.length) result.priorUsage = priorUsage;
    if (complete) for (const root of accessibleRoots) boundaries.set(root, null);
    result.advanced = !!changes[CURSOR_KEY];
  }
  return result;
}

module.exports = {
  parseWireLine,
  readLocalLog,
  resolveKimiLogRoots,
  DEFAULT_ROOT,
  DESKTOP_ROOT,
  DEFAULT_ROOTS,
  MATCH
};
