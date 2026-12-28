const fs = require('node:fs');
const path = require('node:path');
const { fetchBalance: defaultFetchBalance } = require('../../../providers/deepseek/balance');
const { UsageFetcher: DefaultUsageFetcher } = require('../../../providers/deepseek/usage');
const { tokenExpiryMs: defaultTokenExpiryMs, DEFAULT_AUTH_PATH } = require('../../../providers/codex/auth');
const { parseRolloutLine, resolveCodexLogRoots, PLAIN_MATCH: codexMatch } = require('../../../providers/codex/locallog');
const { COMPRESSED_MATCH, readFrameHeader } = require('../../../providers/codex/compressed');
const { DEFAULT_CRED_PATH } = require('../../../providers/kimi/auth');
const { parseWireLine, resolveKimiLogRoots, MATCH: kimiMatch } = require('../../../providers/kimi/locallog');
const { wslDistroFromPath } = require('../../../providers/kimi/wsl-roots');
const { findMatchingFiles, readJsonlSample } = require('../readonly-log');
const { httpGet: defaultHttpGet } = require('../../../core/http');

const LOCAL_TIMEOUT_MS = 8000;
const REMOTE_TIMEOUT_MS = 12000;
const EXPIRY_NEAR_MS = 5 * 60 * 1000;

function definition(id, title, guideId, phase, timeoutMs, run) {
  return { id, group: 'Providers', title, guideId, phase, timeoutMs, run };
}

function safeDependency(dependencies, key, fallback) {
  try {
    const value = dependencies && typeof dependencies === 'object' ? dependencies[key] : undefined;
    if (value === undefined || consumeThenable(value)) return fallback;
    return value;
  } catch (_) {
    return fallback;
  }
}

function consumeThenable(value) {
  if (!value || (typeof value !== 'object' && typeof value !== 'function')) return false;
  try {
    const then = value.then;
    if (typeof then !== 'function') return false;
    const returned = then.call(value, () => {}, () => {});
    if (returned !== value) consumeReturnedThenable(returned);
    return true;
  } catch (_) {
    // An asynchronous value is never valid for synchronous configuration.
    return true;
  }
}

function consumeReturnedThenable(value) {
  if (!value || (typeof value !== 'object' && typeof value !== 'function')) return;
  try {
    const then = value.then;
    if (typeof then === 'function') then.call(value, () => {}, () => {});
  } catch (_) {
    // A returned thenable is never used as configuration.
  }
}

function safeMethod(value, key) {
  try {
    const method = value && typeof value === 'object' ? value[key] : null;
    return typeof method === 'function' ? method.bind(value) : null;
  } catch (_) {
    return null;
  }
}

function safeStoreValue(readStore, key) {
  try { return readStore ? readStore(key) : undefined; } catch (_) { return undefined; }
}

function safeSynchronousStoreValue(readStore, key) {
  const value = safeStoreValue(readStore, key);
  return consumeThenable(value) ? undefined : value;
}

function assimilateThenable(value) {
  if (!value || (typeof value !== 'object' && typeof value !== 'function')) return Promise.resolve(value);
  let then;
  try { then = value.then; } catch (_) { return Promise.resolve(undefined); }
  if (typeof then !== 'function') return Promise.resolve(value);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (!settled) {
        settled = true;
        resolve(result);
      }
    };
    try {
      const returned = then.call(value, finish, () => finish(undefined));
      if (returned !== value) consumeReturnedThenable(returned);
    } catch (_) {
      finish(undefined);
    }
  });
}

async function safeConfiguredValue(getter, readStore, storeKey) {
  try {
    const value = typeof getter === 'function'
      ? getter()
      : safeStoreValue(readStore, storeKey);
    return await assimilateThenable(value);
  } catch (_) {
    return undefined;
  }
}

function safePath(value, fallback) {
  if (typeof value === 'string' && value) return value;
  try { return typeof fallback === 'function' ? fallback() : ''; } catch (_) { return ''; }
}

function expiryClass(expiry, now) {
  if (!Number.isFinite(expiry)) return 'unknown';
  if (expiry <= now) return 'expired';
  if (expiry - now <= EXPIRY_NEAR_MS) return 'near-expiry';
  return 'valid';
}

function safeNow(now) {
  try {
    const value = Number(now());
    return Number.isFinite(value) ? value : Date.now();
  } catch (_) {
    return Date.now();
  }
}

function validExpirySeconds(value) {
  if (value === null || value === undefined || typeof value === 'boolean') return null;
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const normalized = typeof value === 'string' ? value.trim() : value;
  if (normalized === '') return null;
  const seconds = Number(normalized);
  return Number.isFinite(seconds) ? seconds : null;
}

function readJsonSnapshot(fsApi, file) {
  try {
    const bytes = fsApi.readFileSync(file);
    const raw = JSON.parse(Buffer.from(bytes).toString('utf8'));
    return raw && typeof raw === 'object' ? raw : null;
  } catch (_) {
    return null;
  }
}

async function safeProxy(getProxyUrl, readStore) {
  try {
    if (typeof getProxyUrl === 'function') return (await assimilateThenable(getProxyUrl())) || null;
  } catch (_) {
    return null;
  }
  try {
    return (await assimilateThenable(safeStoreValue(readStore, 'providers.proxyUrl'))) || null;
  } catch (_) {
    return null;
  }
}

function findMatchingFilesAcrossRoots(roots, match, fsApi, pathApi) {
  const files = [];
  const seen = new Set();
  const list = Array.isArray(roots) ? roots : [roots];
  for (const root of list) {
    for (const file of findMatchingFiles({ root, match, fs: fsApi, path: pathApi })) {
      if (seen.has(file)) continue;
      seen.add(file);
      files.push(file);
    }
  }
  return files;
}

// 诊断只读少量帧头。完整解压和用量校验由历史重建完成，不能把压缩字节当 JSONL。
function compressedSample(roots, fsApi, pathApi) {
  const files = findMatchingFilesAcrossRoots(roots, COMPRESSED_MATCH, fsApi, pathApi);
  if (!files.length) return null;
  const metadata = { matchingFiles: files.length };
  if (typeof require('node:zlib').createZstdDecompress !== 'function') {
    return { status: 'fail', errorCode: 'CODEX_ZSTD_UNAVAILABLE', summary: '当前运行环境无法读取 Codex 压缩日志。', metadata };
  }
  const header = Buffer.alloc(18);
  for (const file of files.slice(0, 5)) {
    let fd;
    try {
      fd = fsApi.openSync(file, 'r');
      const count = fsApi.readSync(fd, header, 0, header.length, 0);
      if (!readFrameHeader(header.subarray(0, count))) throw new Error('Incomplete Zstandard frame header');
    } catch (_) {
      return { status: 'fail', errorCode: 'CODEX_ZSTD_INVALID', summary: 'Codex 压缩日志不可读或帧头不完整，请检查文件。', metadata };
    } finally {
      if (fd !== undefined) {
        try { fsApi.closeSync(fd); } catch (_) { /* 独立于样本读取结果 */ }
      }
    }
  }
  return { status: 'pass', summary: 'Codex 压缩日志样本的文件头可读。', metadata };
}

function sessionResult(roots, match, fsApi, pathApi) {
  const files = findMatchingFilesAcrossRoots(roots, match, fsApi, pathApi);
  const compressed = match === codexMatch && compressedSample(roots, fsApi, pathApi);
  if (compressed && (!files.length || compressed.status === 'fail')) return compressed;
  if (!files.length) {
    return { status: 'fail', summary: 'No readable local session log was found', errorCode: 'LOCAL_LOG_NOT_FOUND', metadata: { matchingFiles: 0 } };
  }
  if (readJsonlSample({ file: files[0], fs: fsApi }) === null) {
    return { status: 'fail', summary: 'Local session log is unreadable', errorCode: 'LOCAL_LOG_UNREADABLE', metadata: { matchingFiles: files.length } };
  }
  return { status: 'pass', summary: compressed ? 'Codex 普通日志样本和压缩日志文件头可读。' : 'Local session logs are readable',
    metadata: { matchingFiles: files.length + (compressed ? compressed.metadata.matchingFiles : 0) } };
}

function localLogResult(roots, match, parser, fsApi, pathApi) {
  const files = findMatchingFilesAcrossRoots(roots, match, fsApi, pathApi);
  if (!files.length) {
    const compressed = match === codexMatch && compressedSample(roots, fsApi, pathApi);
    if (compressed?.status === 'fail') return compressed;
    if (compressed) return { status: 'skipped', summary: '仅发现压缩日志，请在「历史同步」中查看完整读取结果。', metadata: compressed.metadata };
    return { status: 'fail', summary: 'No readable local session log was found', errorCode: 'LOCAL_LOG_NOT_FOUND', metadata: { matchingFiles: 0, sampledLines: 0, parsedRecords: 0 } };
  }
  const modified = new Map();
  for (const file of files) {
    try { modified.set(file, fsApi.lstatSync(file).mtimeMs); } catch (_) {}
  }
  files.sort((a, b) => (modified.get(b) || 0) - (modified.get(a) || 0));
  const metadata = { matchingFiles: files.length, sampledLines: 0, parsedRecords: 0 };
  let readable = false;
  for (const file of files.slice(0, 5)) {
    const lines = readJsonlSample({ file, fs: fsApi });
    if (lines === null) continue;
    readable = true;
    metadata.sampledLines += lines.length;
    try {
      for (const line of lines) if (typeof parser === 'function' && parser(line)) metadata.parsedRecords++;
    } catch (_) {
      return { status: 'fail', summary: 'Local log sample could not be parsed safely', errorCode: 'LOCAL_LOG_PARSE_FAILED', metadata };
    }
    if (metadata.parsedRecords) {
      return { status: 'pass', summary: 'Local log sample was read without advancing a cursor', metadata };
    }
  }
  if (readable) {
    return { status: 'skipped', summary: 'No usage records in the sampled lines. Recent usage could not be verified.', metadata };
  }
  return { status: 'fail', summary: 'Local log sample could not be read safely', errorCode: 'LOCAL_LOG_UNREADABLE', metadata };
}

function quotaFailure() {
  return { status: 'fail', summary: 'Provider quota endpoint request failed', errorCode: 'QUOTA_REQUEST_FAILED' };
}

function proxyInputFromContext(context) {
  try {
    const proxy = context && context.runScope && context.runScope.proxy;
    if (proxy && proxy.mode === 'direct' && proxy.input === null) return null;
    if (proxy && proxy.mode === 'custom' && typeof proxy.input === 'string') return proxy.input;
    if (proxy && proxy.mode === 'system' && typeof proxy.input === 'function') return proxy.input;
  } catch (_) {
    // Missing or hostile run scopes fail closed to direct input.
  }
  return null;
}

function diagnosticsTimeoutOptions(context, timeoutOptions) {
  return Object.assign({}, timeoutOptions || {}, {
    signal: context && context.signal,
    deadlineMs: context && context.deadlineMs
  });
}

function createProviderChecks(dependencies = {}) {
  const deps = dependencies && typeof dependencies === 'object' ? dependencies : {};
  const fsApi = safeDependency(deps, 'fs', fs) || fs;
  const pathApi = safeDependency(deps, 'path', path) || path;
  const configuredNow = safeDependency(deps, 'now', null);
  const configuredFetchBalance = safeDependency(deps, 'fetchBalance', null);
  const configuredUsageFetcher = safeDependency(deps, 'UsageFetcher', null);
  const configuredHttpGet = safeDependency(deps, 'httpGet', null);
  const configuredTokenExpiryMs = safeDependency(deps, 'tokenExpiryMs', null);
  const configuredApiKey = safeDependency(deps, 'getDeepseekApiKey', null);
  const configuredSessionToken = safeDependency(deps, 'getDeepseekSessionToken', null);
  const configuredRolloutParser = safeDependency(deps, 'parseRolloutLine', null);
  const configuredWireParser = safeDependency(deps, 'parseWireLine', null);
  const now = typeof configuredNow === 'function' ? configuredNow : Date.now;
  const fetchBalance = typeof configuredFetchBalance === 'function' ? configuredFetchBalance : defaultFetchBalance;
  const UsageFetcher = typeof configuredUsageFetcher === 'function' ? configuredUsageFetcher : DefaultUsageFetcher;
  const httpGet = typeof configuredHttpGet === 'function' ? configuredHttpGet : defaultHttpGet;
  const tokenExpiryMs = typeof configuredTokenExpiryMs === 'function' ? configuredTokenExpiryMs : defaultTokenExpiryMs;
  const store = safeDependency(deps, 'store', null);
  const readStore = safeMethod(store, 'get');
  const configuredCodexAuthPath = safeDependency(deps, 'codexAuthPath', undefined);
  const configuredCodexSessionsRoot = safeDependency(deps, 'codexSessionsRoot', undefined);
  const configuredKimiCredPath = safeDependency(deps, 'kimiCredPath', undefined);
  const configuredKimiSessionsRoot = safeDependency(deps, 'kimiSessionsRoot', undefined);
  const codexAuthPath = safePath(configuredCodexAuthPath, DEFAULT_AUTH_PATH);
  const configuredArchive = safeDependency(deps, 'codexArchiveRoot', undefined);
  function codexRoots() {
    const custom = safePath(configuredCodexSessionsRoot, '');
    const { activeRoot, archiveRoot } = resolveCodexLogRoots({
      get(key) {
        if (custom) return key === 'providers.codex.localLogRoot' ? custom : safePath(configuredArchive, '');
        return safePath(safeSynchronousStoreValue(readStore, key), '');
      }
    });
    return [activeRoot, archiveRoot].filter(root => root && !wslDistroFromPath(root));
  }
  const kimiCredPath = safePath(configuredKimiCredPath, DEFAULT_CRED_PATH);
  function kimiSessionsRoot() {
    const custom = safePath(configuredKimiSessionsRoot, '');
    const roots = custom ? [custom] : resolveKimiLogRoots({
      get: key => safeSynchronousStoreValue(readStore, key)
    }, fsApi);
    return roots.filter(root => !wslDistroFromPath(root));
  }

  function deepseekApiKey() {
    return safeConfiguredValue(configuredApiKey, readStore, 'providers.deepseek.apiKey');
  }
  function deepseekSession() {
    return safeConfiguredValue(configuredSessionToken, readStore, 'providers.deepseek.sessionToken');
  }
  function codexSnapshot() {
    const raw = readJsonSnapshot(fsApi, codexAuthPath);
    const tokens = raw && raw.tokens && typeof raw.tokens === 'object' ? raw.tokens : null;
    if (!tokens) return null;
    const accessToken = typeof tokens.access_token === 'string' ? tokens.access_token : '';
    let expiry = null;
    try { expiry = tokenExpiryMs(accessToken); } catch (_) { expiry = null; }
    return {
      hasAccessToken: !!accessToken,
      hasRefreshToken: typeof tokens.refresh_token === 'string' && !!tokens.refresh_token,
      hasAccountId: typeof tokens.account_id === 'string' && !!tokens.account_id,
      accessToken,
      accountId: typeof tokens.account_id === 'string' ? tokens.account_id : '',
      expiry: expiryClass(expiry, safeNow(now))
    };
  }
  function kimiSnapshot() {
    const raw = readJsonSnapshot(fsApi, kimiCredPath);
    if (!raw) return null;
    const accessToken = typeof raw.access_token === 'string' ? raw.access_token : '';
    const seconds = validExpirySeconds(raw.expires_at);
    return {
      hasAccessToken: !!accessToken,
      hasRefreshToken: typeof raw.refresh_token === 'string' && !!raw.refresh_token,
      accessToken,
      expiry: expiryClass(seconds === null ? null : seconds * 1000, safeNow(now))
    };
  }

  return [
    definition('deepseek.api-key', 'DeepSeek API key', 'deepseek-api-key', 'remote', REMOTE_TIMEOUT_MS, async (context) => {
      let key;
      try { key = await deepseekApiKey(); } catch (_) { key = null; }
      if (typeof key !== 'string' || !key) return { status: 'skipped', summary: 'DeepSeek API key is not configured', metadata: { configured: false } };
      try {
        const scopedHttpGet = (url, headers, proxyInput, timeoutOptions) => httpGet(
          url,
          headers,
          proxyInput,
          diagnosticsTimeoutOptions(context, timeoutOptions)
        );
        await fetchBalance(key, {
          httpGet: scopedHttpGet,
          proxyUrl: proxyInputFromContext(context)
        });
        return { status: 'pass', summary: 'DeepSeek API key was accepted', metadata: { configured: true } };
      } catch (_) {
        return { status: 'fail', summary: 'DeepSeek API key check failed', errorCode: 'DEEPSEEK_API_KEY_FAILED', metadata: { configured: true } };
      }
    }),
    definition('deepseek.session', 'DeepSeek platform session', 'deepseek-session', 'remote', REMOTE_TIMEOUT_MS, async (context) => {
      let token;
      try { token = await deepseekSession(); } catch (_) { token = null; }
      if (typeof token !== 'string' || !token) return { status: 'skipped', summary: 'DeepSeek platform session is not configured', metadata: { configured: false } };
      try {
        const date = new Date(safeNow(now));
        const fetcher = new UsageFetcher();
        const scopedHttpGet = (url, headers, proxyInput, timeoutOptions) => httpGet(
          url,
          headers,
          proxyInput,
          diagnosticsTimeoutOptions(context, timeoutOptions)
        );
        await fetcher.fetchUsageAmount(token, date.getMonth() + 1, date.getFullYear(), {
          httpGet: scopedHttpGet,
          proxyUrl: proxyInputFromContext(context)
        });
        return { status: 'pass', summary: 'DeepSeek platform session was accepted', metadata: { configured: true } };
      } catch (_) {
        return { status: 'fail', summary: 'DeepSeek platform session check failed', errorCode: 'DEEPSEEK_SESSION_FAILED', metadata: { configured: true } };
      }
    }),
    definition('codex.auth', 'Codex credential snapshot', 'codex-auth', 'local', LOCAL_TIMEOUT_MS, () => {
      const snapshot = codexSnapshot();
      if (!snapshot) return { status: 'fail', summary: 'Codex credential file is unreadable', errorCode: 'CODEX_AUTH_UNREADABLE', metadata: { configured: false } };
      return { status: 'pass', summary: 'Codex credential file is readable', metadata: { configured: snapshot.hasAccessToken, hasRefreshToken: snapshot.hasRefreshToken, hasAccountId: snapshot.hasAccountId, expiry: snapshot.expiry } };
    }),
    definition('codex.sessions', 'Codex local sessions', 'codex-local-log', 'local', LOCAL_TIMEOUT_MS, () => sessionResult(codexRoots(), codexMatch, fsApi, pathApi)),
    definition('codex.local-log', 'Codex local log sample', 'codex-local-log', 'local', LOCAL_TIMEOUT_MS, () => localLogResult(codexRoots(), codexMatch, configuredRolloutParser || parseRolloutLine, fsApi, pathApi)),
    definition('codex.quota', 'Codex quota endpoint', 'codex-auth', 'remote', REMOTE_TIMEOUT_MS, async (context) => {
      const snapshot = codexSnapshot();
      if (!snapshot || !snapshot.hasAccessToken) return { status: 'skipped', summary: 'Codex access token is not configured', metadata: { credentialState: 'missing' } };
      if (snapshot.expiry !== 'valid') return { status: 'skipped', summary: 'Codex access token is not valid for a read-only quota request', metadata: { credentialState: snapshot.expiry } };
      try {
        await httpGet('https://chatgpt.com/backend-api/wham/usage', {
          Authorization: 'Bearer ' + snapshot.accessToken,
          'ChatGPT-Account-Id': snapshot.accountId,
          'User-Agent': 'codex_cli_rs/0.46.0'
        }, proxyInputFromContext(context), diagnosticsTimeoutOptions(context));
        return { status: 'pass', summary: 'Codex quota endpoint responded', metadata: { credentialState: 'valid' } };
      } catch (_) { return quotaFailure(); }
    }),
    definition('kimi.auth', 'Kimi credential snapshot', 'kimi-auth', 'local', LOCAL_TIMEOUT_MS, () => {
      const snapshot = kimiSnapshot();
      if (!snapshot) return { status: 'fail', summary: 'Kimi credential file is unreadable', errorCode: 'KIMI_AUTH_UNREADABLE', metadata: { configured: false } };
      return { status: 'pass', summary: 'Kimi credential file is readable', metadata: { configured: snapshot.hasAccessToken, hasRefreshToken: snapshot.hasRefreshToken, expiry: snapshot.expiry } };
    }),
    definition('kimi.sessions', 'Kimi local sessions', 'kimi-local-log', 'local', LOCAL_TIMEOUT_MS, () => sessionResult(kimiSessionsRoot(), kimiMatch, fsApi, pathApi)),
    definition('kimi.local-log', 'Kimi local log sample', 'kimi-local-log', 'local', LOCAL_TIMEOUT_MS, () => localLogResult(kimiSessionsRoot(), kimiMatch, configuredWireParser || parseWireLine, fsApi, pathApi)),
    definition('kimi.quota', 'Kimi quota endpoint', 'kimi-auth', 'remote', REMOTE_TIMEOUT_MS, async (context) => {
      const snapshot = kimiSnapshot();
      if (!snapshot || !snapshot.hasAccessToken) return { status: 'skipped', summary: 'Kimi access token is not configured', metadata: { credentialState: 'missing' } };
      if (snapshot.expiry !== 'valid') return { status: 'skipped', summary: 'Kimi access token is not valid for a read-only quota request', metadata: { credentialState: snapshot.expiry } };
      try {
        await httpGet('https://api.kimi.com/coding/v1/usages', {
          Authorization: 'Bearer ' + snapshot.accessToken,
          'User-Agent': 'kimi_cli'
        }, proxyInputFromContext(context), diagnosticsTimeoutOptions(context));
        return { status: 'pass', summary: 'Kimi quota endpoint responded', metadata: { credentialState: 'valid' } };
      } catch (_) { return quotaFailure(); }
    })
  ];
}

module.exports = { createProviderChecks };
