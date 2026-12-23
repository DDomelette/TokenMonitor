// Kimi wire.jsonl 行解析 + 本地日志通道读取。
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  scanFileBatch,
  rollupDaily,
  normalizeTimestampMs,
  incrementDiagnostic
} = require('../../core/locallog');
const { filterUsageDaily } = require('../../core/usage-retention');
const { mergeDailyUsage } = require('../../core/daily-usage');
const { createWslPathGuard, wslDistroFromPath } = require('./wsl-roots');

// 旧版 Kimi Code CLI 与当前 Kimi 客户端的会话日志目录。
// 自定义 localLogRoot 仍保持“替换默认目录”的原有语义；未自定义时两套默认目录并存。
const DEFAULT_ROOT = () => path.join(os.homedir(), '.kimi-code', 'sessions');
const DESKTOP_ROOT = () => {
  let configHome;
  if (process.platform === 'win32') {
    configHome = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  } else if (process.platform === 'darwin') {
    configHome = path.join(os.homedir(), 'Library', 'Application Support');
  } else {
    configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  }
  return path.join(
    configHome,
    'kimi-desktop',
    'daimon-share',
    'daimon',
    'runtime',
    'kimi-code',
    'home',
    'sessions'
  );
};
const DEFAULT_ROOTS = () => [DEFAULT_ROOT(), DESKTOP_ROOT()];
const MATCH = /wire\.jsonl$/;
const CURSOR_KEY = 'localLogCursors.kimi';
// 一次性迁移标记:total 口径改为含缓存后,清掉旧口径聚合与游标,全量重建
const MIGRATION_KEY = 'localLogMigrations.kimiTotalIncludesCached';

function rootKey(root) {
  const resolved = path.resolve(root);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function appendRoot(roots, seen, value) {
  const root = typeof value === 'string' ? value.trim() : '';
  if (!root) return;
  const key = rootKey(root);
  if (seen.has(key)) return;
  seen.add(key);
  roots.push(root);
}

// 解析日志根目录列表:默认目录(旧 CLI + 当前客户端)或自定义主目录
// + providers.kimi.extraLogRoots(用户手动附加)
// + providers.kimi.autoLogRoots(系统扫描自动探测,如 WSL)。
// 游标按绝对路径存储,多目录共用 CURSOR_KEY 不会互相干扰。
function resolveKimiLogRoots(store) {
  const configured = store && store.get('providers.kimi.localLogRoot');
  const custom = typeof configured === 'string' ? configured.trim() : '';
  const roots = [];
  const seen = new Set();
  (custom ? [custom] : DEFAULT_ROOTS()).forEach((root) => appendRoot(roots, seen, root));
  ['providers.kimi.extraLogRoots', 'providers.kimi.autoLogRoots'].forEach((key) => {
    const list = store && store.get(key);
    (Array.isArray(list) ? list : []).forEach((root) => appendRoot(roots, seen, root));
  });
  return roots;
}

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
  const roots = resolveKimiLogRoots(store);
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
  if (store && !store.get(MIGRATION_KEY)) {
    const usageDaily = store.get('usageDaily') || {};
    Object.keys(usageDaily).forEach((key) => {
      if (key.indexOf('kimi:') === 0) delete usageDaily[key];
    });
    store.set('usageDaily', usageDaily);
    store.set(CURSOR_KEY, {});
    store.set(MIGRATION_KEY, true);
  }
  // 附加目录(如 WSL UNC 路径)可能暂时不可达(distro 未运行):
  // scanFileBatch 末尾会清除"文件不存在"的游标,若不加保护,目录恢复后会
  // 从头重扫,把已聚合过的用量再计一遍。这里先备份这些目录下的游标,扫完恢复。
  const accessibleRoots = [];
  const inaccessibleRoots = [];
  for (const root of roots) {
    const allowed = await canAccessPath(root);
    const accessible = allowed && await pathAccessible(root);
    if (!accessible && wslDistroFromPath(root)) {
      // distro 可能在运行但会话目录已不存在（Kimi 已卸载/迁移），同样按缺失来源处理。
      skippedWslPath = true;
      noteUnavailableWsl(root);
    }
    (accessible ? accessibleRoots : inaccessibleRoots).push(root);
  }
  const cursorsSnapshot = (store && store.get(CURSOR_KEY)) || {};
  // 深拷贝:scanFileBatch 原地修改并回写同一对象,引用快照会被一起改掉
  const cursorsBefore = JSON.parse(JSON.stringify(cursorsSnapshot));
  const records = [];
  let complete = true;
  let bytesRead = 0;
  for (const root of accessibleRoots) {
    const batch = await scanFileBatch({
      root: root,
      canAccessPath,
      match: MATCH,
      cursorStore: store,
      cursorKey: CURSOR_KEY,
      providerId: 'kimi',
      parseLine: parseWireLine,
      diagnostics: diagnostics,
      nowMs: nowMs,
      chunkBytes: opts && opts.chunkBytes,
      maxBytesPerScan: opts && opts.maxBytesPerScan,
      yieldToLoop: opts && opts.yieldToLoop
    });
    records.push.apply(records, batch.records);
    complete = complete && batch.complete !== false;
    bytesRead += Number(batch.bytesRead) || 0;
  }
  if (store && inaccessibleRoots.length) {
    const cursorsAfter = store.get(CURSOR_KEY) || {};
    Object.keys(cursorsBefore).forEach((filePath) => {
      if (cursorsAfter[filePath] === undefined
        && inaccessibleRoots.some((root) => filePath.indexOf(root) === 0)) {
        cursorsAfter[filePath] = cursorsBefore[filePath];
      }
    });
    store.set(CURSOR_KEY, cursorsAfter);
  }
  const batch = { records, complete, bytesRead };
  // 全量重建会先清空旧聚合。WSL 来源不可用时用专用错误中止本次重建，
  // 由 history-sync 回滚该平台并改走增量追加，避免丢失已有历史。
  if (opts && opts.retainAll && skippedWslPath) {
    const distros = Array.from(unavailableWslDistros);
    const suffix = distros.length ? '（' + distros.join('、') + '）' : '';
    const error = new Error('WSL 日志目录暂不可用' + suffix + '，对应程序可能未启动或已不再使用。');
    error.code = 'WSL_LOG_ROOT_UNAVAILABLE';
    error.wslDistros = distros;
    throw error;
  }
  if (records.length && store) {
    // retainAll:全量重扫(历史同步)时绕过保留窗口过滤,否则旧日聚合在写入前即被丢弃
    const rolled = rollupDaily(records, diagnostics, nowMs);
    const daily = opts && opts.retainAll
      ? rolled
      : filterUsageDaily(rolled, store.get('data.historyDays'), nowMs);
    const usageDaily = mergeDailyUsage(store.get('usageDaily'), daily);
    store.set('usageDaily', usageDaily);
  }
  return batch;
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
