// 主进程 IPC 模块:全部 ipcMain 处理器 + 缩放状态机。
// 依赖由 index.js 注入(deps),窗口创建/生命周期仍留在 index.js。
const { ipcMain, BrowserWindow } = require('electron');
const { buildHeatmap } = require('./core/heatmap');
const { buildUsageCharts } = require('./core/usage-charts');
const { beijingDayKey } = require('./core/beijing-calendar');
const { sanitizeSettings, isWritableSettingKey, resolveWritableSettingKey } = require('./core/settings-security');
const { resetSettingsStore } = require('./core/settings-reset');
const { saveSetting } = require('./core/settings-write');
const { replaceDeepseekApiKey } = require('./core/api-key-replacement');
const { retentionStartDay } = require('./core/usage-retention');
const { inclusiveBeijingDayCount } = require('./core/beijing-calendar');
const { getSessionSnapshot } = require('./core/session-state');
const { skipDeepseekLogin } = require('./core/startup-windows');
const { syncDeepSeekHistory, rescanLocalLogs, scanLocalLogIncremental } = require('./core/history-sync');
const { summarizeProviderError } = require('./core/provider-error-summary');
const { UsageFetcher } = require('./providers/deepseek/usage');
const { captureWebSession, writeWebTokens } = require('./providers/kimi/web-session');
const { httpGet } = require('./core/http');
const { SYSTEM_PROXY_VALUE, resolveElectronSystemProxy } = require('./core/proxy-settings');
const { registerDiagnosticsIpc } = require('./core/diagnostics/ipc-registration');
const { detectProxyPort } = require('./core/proxy-detect');
const { buildDshDashboard } = require('./core/dsh-dashboard');
const { MINI_WIDTH, MINI_HEIGHT } = require('./core/mini-mode');
const { createMaximizedDrag } = require('./core/maximized-drag');
const {
  PUSH_USAGE_KEY,
  PUSH_COST_KEY,
  effectiveUsageDaily
} = require('./core/dsh-usage-merge');

function deepseekApiKeyCtx(deps, apiKey) {
  return {
    store: {
      get: (k) => (k === 'providers.deepseek.apiKey' ? apiKey : deps.store.get(k)),
      set: (k, v) => deps.store.set(k, v),
      delete: (k) => deps.store.delete(k)
    },
    logger: console,
    getProxyUrl: () => deps.store.get('providers.proxyUrl') || null
  };
}

module.exports = function setupIPC(deps) {
  let mainResizeState = null;
  let settingsResizeState = null;
  const maximizedDrag = createMaximizedDrag();

  registerDiagnosticsIpc({
    ipcMain,
    diagnostics: deps.diagnostics,
    getDiagnosticsWindow: deps.getDiagnosticsWindow,
    createDiagnosticsWindow: deps.createDiagnosticsWindow,
    getDiagnosticsTheme: deps.getDiagnosticsTheme
  });

  function getMain() {
    return deps.getMainWindow();
  }

  function getSettings() {
    return deps.getSettingsWindow();
  }

  function buildDashboardPayload(providerId) {
    const pid = providerId || 'deepseek';
    const st = deps.scheduler.getState(pid) || {};
    const payload = { providerId: pid, balance: st.balance || null };
    if (pid === 'deepseek' && st.usage) {
      const stats = {
        cost: st.usage.cost.aggregate,
        token: st.usage.amount.aggregate,
        costDaily: st.usage.cost.dailyData,
        tokenDaily: st.usage.amount.dailyData
      };
      payload.stats = stats;
      const curves = deps.buildCurvePoints(stats);
      payload.curveToken = curves.token;
      payload.curveCost = curves.cost;
    }
    if (pid === 'dsh') {
      // DSH 平台数据源是本地遥测文件聚合 + push 聚合(dsh: 前缀日行),
      // 与 deepseek stats 同构后复用同一套 buildCurvePoints 生成曲线。
      const stats = buildDshDashboard(
        deps.store.get('usageDaily') || {},
        deps.store.get('usageDailyCost') || {},
        deps.store.get(PUSH_USAGE_KEY) || {},
        deps.store.get(PUSH_COST_KEY) || {}
      );
      payload.stats = stats;
      const curves = deps.buildCurvePoints(stats);
      payload.curveToken = curves.token;
      payload.curveCost = curves.cost;
    }
    return payload;
  }

  /* ======== 登录 ======== */

  ipcMain.on('login:submit', async (event, { apiKey }) => {
    const main = getMain();
    try {
      const deepseek = deps.registry.get('deepseek');
      const info = await deepseek.fetchBalance(deepseekApiKeyCtx(deps, apiKey));
      if (!info) throw new Error('API Key 验证失败');
      deps.store.set('providers.deepseek.apiKey', apiKey);
      if (deps.getLoginWindow()) deps.getLoginWindow().close();
      if (!main) deps.createMainWindow();
      else main.show();
      const win = getMain();
      if (win && !win.webContents.isDestroyed()) {
        win.webContents.on('did-finish-load', () => {
          win.webContents.send('settings:loaded', sanitizeSettings(deps.store.store));
          deps.scheduler.poll('deepseek', 'balance');
          deps.createSessionWindow();
        });
      }
    } catch (e) {
      if (deps.getLoginWindow() && !deps.getLoginWindow().isDestroyed()) {
        event.sender.send('login:error', 'API Key 验证失败: ' + e.message);
      }
    }
  });

  /* ======== Dashboard / Providers ======== */

  ipcMain.handle('get:dashboard', (event, providerId) => {
    return buildDashboardPayload(providerId);
  });

  ipcMain.handle('get:providers', () => {
    return deps.scheduler.getSnapshot();
  });

  ipcMain.handle('get:token-speed', () => {
    return deps.tokenSpeedRuntime
      ? deps.tokenSpeedRuntime.getSnapshot()
      : { enabled: false, providers: [], series: {} };
  });

  /* ======== Usage Charts: 四张统计图共享同一组按日数据 ======== */

  ipcMain.handle('get:usage-charts', (event, arg) => {
    const state = deps.scheduler.getState('deepseek') || {};
    const usage = state.usage || null;
    const deepseekStats = usage ? {
      tokenDaily: usage.amount && usage.amount.dailyData,
      costDaily: usage.cost && usage.cost.dailyData
    } : null;
    return buildUsageCharts({
      days: arg && arg.days,
      today: beijingDayKey(),
      usageDaily: effectiveUsageDaily(deps.store),
      usageDailyCost: deps.store.get('usageDailyCost') || {},
      deepseekStats
    });
  });

  /* ======== Heatmap ======== */

  ipcMain.handle('get:heatmap', (event, arg) => {
    const { provider, year } = arg || {};
    // 全部 provider 的日数据统一来自 store 键 'usageDaily' { '<provider>:<date>': { total, cached, models? } }:
    // codex/kimi 由本地日志增量聚合;deepseek 由 fetchUsage 按月抓取时持久化(含历史回填)。
    // 显示层不套用保留窗口:已同步的历史应全部可见,清理交给 data.historyDays/prune。
    // 不传 historyDays 时 filterUsageDaily 只做畸形键过滤(无限保留)。
    // dsh 使用有效聚合(本地 usageDaily + usageDailyPush),其余 provider 行为不变。
    const usageDaily = effectiveUsageDaily(deps.store);
    const byProvider = {};
    const cachedByProvider = {};
    const deepseekModels = {};
    Object.keys(usageDaily).forEach((key) => {
      const idx = key.indexOf(':');
      if (idx <= 0) return;
      const pid = key.slice(0, idx);
      // 总览明细与合计使用同一口径；Harness 本地记录仅供单独查看。
      if ((!provider || provider === 'all') && pid === 'dsh') return;
      const date = key.slice(idx + 1);
      const total = Number(usageDaily[key] && usageDaily[key].total) || 0;
      if (total <= 0) return;
      byProvider[pid] = byProvider[pid] || {};
      byProvider[pid][date] = (byProvider[pid][date] || 0) + total;
      const cached = Number(usageDaily[key] && usageDaily[key].cached) || 0;
      if (cached > 0) {
        cachedByProvider[pid] = cachedByProvider[pid] || {};
        cachedByProvider[pid][date] = (cachedByProvider[pid][date] || 0) + cached;
      }
      // deepseek 悬停明细:当日模型分布(fetchUsage 持久化时写入)
      const models = usageDaily[key] && usageDaily[key].models;
      if (pid === 'deepseek' && Array.isArray(models) && models.length) {
        deepseekModels[date] = models.map((m) => ({ model: m.model, tokens: m.tokens }));
      }
    });
    const result = buildHeatmap(byProvider, provider || 'all', year || new Date().getFullYear());
    result.details = { byProvider: byProvider, cachedByProvider: cachedByProvider, deepseekModels: deepseekModels };
    return result;
  });

  /* ======== History Sync ======== */

  ipcMain.handle('sync:history', async (event) => {
    const sendProgress = (p) => {
      try {
        event.sender.send('sync:progress', p);
      } catch (e) { /* 设置窗口已关闭,进度丢弃 */ }
    };
    const readStore = (k) => deps.store.get(k);
    const writeStore = (k, v) => deps.store.set(k, v);
    const deleteStore = (k) => deps.store.delete(k);
    const runLocalLogExclusive = (providerId, operation) =>
      deps.scheduler && typeof deps.scheduler.runExclusive === 'function'
        ? deps.scheduler.runExclusive(providerId, 'localLog', operation)
        : operation();
    const summary = {};
    const warnings = [];
    const providerLabels = { deepseek: 'DeepSeek', codex: 'Codex', kimi: 'Kimi', dsh: 'DeepSeek Harness' };

    function describeSyncError(error) {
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
          readStore,
          writeStore,
          onProgress: sendProgress
        });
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
            readLocalLog: () => codexProvider.readLocalLog({ store: deps.store }, { retainAll: true }),
            readStore,
            writeStore,
            deleteStore,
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
              readLocalLog: () => kimiProvider.readLocalLog({ store: deps.store }, { retainAll: true }),
              readStore,
              writeStore,
              deleteStore,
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
        summary.dsh = await runLocalLogExclusive('dsh', () => rescanLocalLogs({
          providerId: 'dsh',
          readLocalLog: () => dshProvider.readLocalLog({ store: deps.store }, { retainAll: true }),
          readStore,
          writeStore,
          deleteStore,
          onProgress: sendProgress
        }));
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

    // 广播 providers:changed,渲染端 TokenHeatmap/ProviderBar 已订阅,会自动重取 get:heatmap
    if (deps.scheduler && typeof deps.scheduler.pollAll === 'function') {
      await deps.scheduler.pollAll();
    }
    return summary;
  });

  /* ======== MCP 服务 ======== */

  ipcMain.handle('mcp:getConnectionInfo', () => {
    const rt = typeof deps.getMcpRuntime === 'function' ? deps.getMcpRuntime() : null;
    return rt ? rt.getConnectionInfo() : { enabled: false, running: false, port: null, url: null, token: null };
  });

  ipcMain.handle('mcp:rotateToken', async () => {
    const rt = typeof deps.getMcpRuntime === 'function' ? deps.getMcpRuntime() : null;
    if (!rt) throw new Error('MCP 服务未初始化');
    await rt.rotateToken();
    return rt.getConnectionInfo();
  });

  ipcMain.handle('ingest:getConnectionInfo', () => {
    const rt = typeof deps.getIngestRuntime === 'function' ? deps.getIngestRuntime() : null;
    return rt ? rt.getConnectionInfo() : {
      enabled: false,
      running: false,
      listenHost: null,
      port: null,
      url: null,
      token: null,
      diagnostics: {}
    };
  });

  ipcMain.handle('ingest:rotateToken', async () => {
    const rt = typeof deps.getIngestRuntime === 'function' ? deps.getIngestRuntime() : null;
    if (!rt) throw new Error('DSH ingest 服务未初始化');
    await rt.rotateToken();
    return rt.getConnectionInfo();
  });

  /* ======== Settings ======== */

  ipcMain.on('settings:update', (event, { key: rawKey, value }) => {
    if (!isWritableSettingKey(rawKey)) {
      console.warn('[settings] rejected non-whitelisted settings:update key:', rawKey);
      return;
    }
    const key = resolveWritableSettingKey(rawKey);
    saveSetting(deps, { key, value });
  });

  ipcMain.handle('settings:save', (event, payload) => {
    return saveSetting(deps, payload);
  });

  ipcMain.handle('settings:replace-api-key', async (event, payload) => {
    const deepseek = deps.registry.get('deepseek');
    return replaceDeepseekApiKey({
      store: deps.store,
      verifyApiKey: (apiKey) => deepseek.fetchBalance(deepseekApiKeyCtx(deps, apiKey)),
      broadcastSettings: deps.broadcastSettings
    }, payload);
  });

  ipcMain.handle('get:settings', () => {
    return sanitizeSettings(deps.store.store);
  });

  // 设置页"自定义 HTTP 代理"预填:探测本机常见代理端口是否在监听
  ipcMain.handle('detect:proxy-port', async () => {
    return { port: await detectProxyPort() };
  });

  ipcMain.on('settings:reset', () => {
    resetSettingsStore(deps.store);
    if (deps.tokenSpeedRuntime && typeof deps.tokenSpeedRuntime.applySettings === 'function') {
      deps.tokenSpeedRuntime.applySettings();
    }
    console.log('[settings] reset done (credentials and usage state preserved)');
    if (getMain()) {
      getMain().setAlwaysOnTop(true);
    }
    deps.broadcastSettings();
  });

  /* ======== Window geometry ======== */

  ipcMain.handle('get:bounds', () => {
    if (!getMain()) return null;
    return getMain().getBounds();
  });

  function mainWindowFromSender(event) {
    var win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win !== getMain() || win.isDestroyed()) return null;
    return win;
  }

  ipcMain.handle('window:is-maximized', (event) => {
    var win = mainWindowFromSender(event);
    return Boolean(win && win.isMaximized());
  });

  ipcMain.handle('window:start-maximized-drag', (event, point) => {
    var win = mainWindowFromSender(event);
    if (!win || (deps.miniMode && deps.miniMode.isActive())) return false;
    return maximizedDrag.start(win, point);
  });

  ipcMain.on('window:move-maximized-drag', (event, point) => {
    maximizedDrag.move(mainWindowFromSender(event), point);
  });

  ipcMain.on('window:end-maximized-drag', (event) => {
    var win = mainWindowFromSender(event);
    if (maximizedDrag.end(win)) deps.persistMainWindowBounds();
  });

  ipcMain.handle('window:commit', (event, bounds) => {
    if (!getMain()) return null;
    var next = deps.normalizeMainBounds(bounds);
    var current = getMain().getBounds();
    var sameSize = current.width === next.width && current.height === next.height;

    if (sameSize) {
      return deps.persistMainWindowBounds();
    }

    getMain().setBounds(next);
    return deps.persistMainWindowBounds();
  });

  ipcMain.on('window:set-bounds', (event, bounds) => {
    var win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win !== getMain() || win.isDestroyed()) return;
    var current = win.getBounds();
    var next;
    if (deps.miniMode && deps.miniMode.isActive()) {
      // 迷你模式:只移动位置。尺寸强制回迷你规格——这台机器(250% DPI)上
      // setBounds/getBounds 每往返一次 DWM 会给窗口加 1px 隐形边框,沿用
      // current 尺寸会每帧涨 1px,拖一圈窗口就肉眼可见地变大
      var mx = Number(bounds && bounds.x);
      var my = Number(bounds && bounds.y);
      next = {
        x: Number.isFinite(mx) ? Math.round(mx) : current.x,
        y: Number.isFinite(my) ? Math.round(my) : current.y,
        width: MINI_WIDTH,
        height: MINI_HEIGHT
      };
    } else {
      next = deps.normalizeMainBounds(bounds);
    }
    if (current.x === next.x && current.y === next.y
        && current.width === next.width && current.height === next.height) {
      return;
    }
    win.setBounds(next, false);
  });

  ipcMain.on('window:minimize', () => {
    if (getMain()) getMain().hide();
  });

  // 迷你模式切换:窗口几何/采样开关/广播都在 miniMode 模块内完成
  ipcMain.on('window:toggle-mini', () => {
    if (deps.miniMode) deps.miniMode.toggle();
  });

  ipcMain.on('zoom:change', (event, { delta }) => {
    if (!getMain() || getMain().isDestroyed()) return;
    // 迷你模式锁定 zoom=1,禁止 Ctrl+滚轮缩放(窗口始终以最小尺寸展示)
    if (deps.miniMode && deps.miniMode.isActive()) return;
    var current = getMain().webContents.getZoomFactor();
    var next = Math.min(1.6, Math.max(0.7, Math.round((current + delta) * 100) / 100));
    getMain().webContents.setZoomFactor(next);
    deps.store.set('window.zoomFactor', next);
  });

  ipcMain.on('session:relogin', () => {
    deps.createSessionWindow();
  });

  // Kimi 网页登录(月额度):捕获 localStorage 的 access/refresh token 存入 store,
  // 之后由 web-session.ensureFreshWebToken 自行刷新;成功后立刻重拉 Kimi 额度。
  ipcMain.on('kimi:web-login', () => {
    captureWebSession({ logger: console })
      .then((tokens) => {
        writeWebTokens(deps.store, tokens);
        deps.broadcastSettings();
        if (deps.scheduler && typeof deps.scheduler.poll === 'function') {
          deps.scheduler.poll('kimi', 'quota');
        }
      })
      .catch((err) => {
        console.error('[kimi:web-login]', (err && err.message) || err);
      });
  });

  ipcMain.handle('get:session-state', () => {
    const snapshot = getSessionSnapshot(deps.runtime);
    return {
      status: snapshot.status,
      loggedIn: snapshot.loggedIn,
      error: snapshot.error
    };
  });

  ipcMain.on('window:close', () => {
    if (deps.getLoginWindow()) deps.getLoginWindow().close();
  });

  ipcMain.on('login:skip', () => {
    try {
      skipDeepseekLogin({
        getLoginWindow: deps.getLoginWindow,
        getMainWindow: deps.getMainWindow,
        createMainWindow: deps.createMainWindow
      });
    } catch (error) {
      console.error('[login:skip]', JSON.stringify({
        code: error && error.code ? error.code : 'MAIN_WINDOW_UNAVAILABLE'
      }));
    }
  });

  ipcMain.on('window:close-settings', () => {
    const win = getSettings();
    if (win && !win.isDestroyed()) win.close();
  });

  ipcMain.on('refresh:dashboard', async () => {
    await deps.scheduler.pollAll();
  });

  ipcMain.on('open:settings', (event) => {
    deps.createSettingsWindow();
  });

  /* ======== 缩放状态机(resize IPC 原样搬入,逻辑零改动) ======== */

  function getResizeState(win) {
    if (win === getMain()) return mainResizeState;
    if (win === getSettings()) return settingsResizeState;
    return null;
  }

  function setResizeState(win, state) {
    if (win === getMain()) {
      mainResizeState = state;
      deps.resizeState.main = !!state;
    } else if (win === getSettings()) {
      settingsResizeState = state;
      deps.resizeState.settings = !!state;
    }
  }

  function applyResizeBounds(win, state) {
    if (!state || !state.pendingBounds || !win || win.isDestroyed()) return;
    var next = state.pendingBounds;
    state.pendingBounds = null;
    var current = win.getBounds();
    if (current.x !== next.x || current.y !== next.y
        || current.width !== next.width || current.height !== next.height) {
      win.setBounds(next, false);
    }
  }

  function scheduleResizeFrame(win, state) {
    if (state.timer) return;
    state.timer = setTimeout(function () {
      state.timer = null;
      if (getResizeState(win) !== state) return;
      applyResizeBounds(win, state);
    }, 16);
  }

  function flushResizeFrame(win, state) {
    if (!state) return;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    applyResizeBounds(win, state);
  }

  ipcMain.on('resize:start', (event, { edge, screenX, screenY }) => {
    var win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return;
    var bounds = win.getBounds();
    setResizeState(win, {
      edge: edge,
      startBounds: bounds,
      startScreenX: screenX,
      startScreenY: screenY,
      pendingBounds: null,
      timer: null
    });
  });

  ipcMain.on('resize:move', (event, { screenX, screenY }) => {
    var win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return;
    var state = getResizeState(win);
    if (!state) return;

    var dx = screenX - state.startScreenX;
    var dy = screenY - state.startScreenY;
    var newBounds = { x: state.startBounds.x, y: state.startBounds.y, width: state.startBounds.width, height: state.startBounds.height };
    var edge = state.edge;
    var isSettings = win === getSettings();
    var minW = isSettings ? 340 : 380;
    var minH = isSettings ? 440 : 200;
    var maxW = isSettings ? 1600 : 2400;
    var maxH = isSettings ? 1200 : 1600;

    if (edge.indexOf('e') !== -1) {
      newBounds.width = Math.min(maxW, Math.max(minW, state.startBounds.width + dx));
    }
    if (edge.indexOf('w') !== -1) {
      var proposedW = Math.min(maxW, Math.max(minW, state.startBounds.width - dx));
      newBounds.x = state.startBounds.x + state.startBounds.width - proposedW;
      newBounds.width = proposedW;
    }
    if (edge.indexOf('s') !== -1) {
      newBounds.height = Math.min(maxH, Math.max(minH, state.startBounds.height + dy));
    }
    if (edge.indexOf('n') !== -1) {
      var proposedH = Math.min(maxH, Math.max(minH, state.startBounds.height - dy));
      newBounds.y = state.startBounds.y + state.startBounds.height - proposedH;
      newBounds.height = proposedH;
    }

    state.pendingBounds = newBounds;
    scheduleResizeFrame(win, state);
  });

  ipcMain.on('resize:end', (event) => {
    var win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return;
    var state = getResizeState(win);
    flushResizeFrame(win, state);
    setResizeState(win, null);

    if (win === getMain()) {
      deps.persistMainWindowBounds();
      deps.sendMainWindowBounds();
    }
  });
  /* ======== 贴边自动隐藏(issue #170):渲染端指针事件驱动展开/收起 ======== */

  ipcMain.on('edge-dock:pointer-enter', (event) => {
    if (BrowserWindow.fromWebContents(event.sender) !== getMain()) return;
    var dock = deps.getEdgeDock && deps.getEdgeDock();
    if (dock) dock.pointerEnter();
  });

  ipcMain.on('edge-dock:pointer-leave', (event) => {
    if (BrowserWindow.fromWebContents(event.sender) !== getMain()) return;
    var dock = deps.getEdgeDock && deps.getEdgeDock();
    if (dock) dock.pointerLeave();
  });

  // 渲染层主动拉取当前停靠状态(广播只覆盖状态变化,挂载时需要一次快照)
  ipcMain.handle('get:edge-dock-state', () => {
    var dock = deps.getEdgeDock && deps.getEdgeDock();
    if (!dock) return null;
    var meta = dock.getDockMeta();
    return { state: dock.getState(), edge: meta ? meta.edge : null };
  });
};
