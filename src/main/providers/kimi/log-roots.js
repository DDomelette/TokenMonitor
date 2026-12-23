// Kimi 桌面端可将整个 daimon-share 搬到其他磁盘。只读取路径元数据，
// 不扫描历史位置。旧位置仅用于把已有游标映射到同一个会话文件。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_ROOT = () => path.join(os.homedir(), '.kimi-code', 'sessions');
const sessionDir = (share) => path.join(share, 'daimon', 'runtime', 'kimi-code', 'home', 'sessions');

function configDir() {
  let base;
  if (process.platform === 'win32') base = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  else if (process.platform === 'darwin') base = path.join(os.homedir(), 'Library', 'Application Support');
  else base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'kimi-desktop');
}

function readMetadata(filename, fsApi) {
  try {
    const file = path.join(configDir(), filename);
    const stat = fsApi.lstatSync(file);
    if (!stat.isFile() || stat.size > 64 * 1024) return null;
    return JSON.parse(fsApi.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (_) {
    return null;
  }
}

function validShare(value) {
  return typeof value === 'string' && path.isAbsolute(value) && !value.includes('\0')
    && (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(value))
    && !/^[\\/]{2}/.test(value);
}

function rootKey(root) {
  const resolved = path.resolve(root);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function desktopPaths(fsApi = fs) {
  const fallback = path.join(configDir(), 'daimon-share');
  const current = readMetadata('daimon-storage.json', fsApi)?.shareDir;
  const active = sessionDir(validShare(current) ? current : fallback);
  const history = readMetadata('daimon-storage-history.json', fsApi)?.roots;
  const shares = [fallback, ...(Array.isArray(history) ? history.map(r => r?.shareDir) : [])];
  const retired = shares.filter(validShare).map(sessionDir).filter(root => rootKey(root) !== rootKey(active));
  return { active, retired, configured: validShare(current) };
}

function DESKTOP_ROOT() { return desktopPaths().active; }
function DEFAULT_ROOTS() { return [DEFAULT_ROOT(), DESKTOP_ROOT()]; }

function resolveKimiSources(store, fsApi = fs) {
  const configured = store?.get('providers.kimi.localLogRoot');
  const custom = typeof configured === 'string' ? configured.trim() : '';
  const desktop = custom ? null : desktopPaths(fsApi);
  const roots = new Map();
  const append = (value) => {
    const root = typeof value === 'string' ? value.trim() : '';
    if (root && !roots.has(rootKey(root))) roots.set(rootKey(root), root);
  };
  if (custom) append(custom);
  else {
    append(DEFAULT_ROOT());
    append(desktop.active);
  }
  for (const key of ['providers.kimi.extraLogRoots', 'providers.kimi.autoLogRoots']) {
    const list = store?.get(key);
    if (Array.isArray(list)) list.forEach(append);
  }
  for (const root of desktop?.retired || []) roots.delete(rootKey(root));
  return { roots: [...roots.values()], desktop };
}

function resolveKimiLogRoots(store, fsApi) {
  return resolveKimiSources(store, fsApi).roots;
}

function relocateCursors(cursors, desktop) {
  if (!desktop) return;
  const aliases = desktop.retired.map(rootKey);
  if (!aliases.length) return;
  for (const [file, cursor] of Object.entries(cursors)) {
    const key = rootKey(file);
    const base = aliases.find(root => key.startsWith(root + path.sep));
    if (!base) continue;
    const target = path.join(desktop.active, path.relative(base, file));
    // 路径迁移后若两边均已有游标，沿用已确认的最远位置。
    if (!cursors[target] || cursor.offset > cursors[target].offset) {
      // 跨卷复制可能回拨修改时间，避免仅凭 mtime 将已读内容重放。
      cursors[target] = { ...cursor, mtimeMs: 0, relocated: true };
    }
    delete cursors[file];
  }
}

module.exports = { DEFAULT_ROOT, DESKTOP_ROOT, DEFAULT_ROOTS, resolveKimiLogRoots, resolveKimiSources, relocateCursors };
