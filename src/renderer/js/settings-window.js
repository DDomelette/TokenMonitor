(function () {
  var definitions = window.SettingsDefinitions;
  var sessionState = { loggedIn: false, error: null };
  var lastCustomProxyUrl = '';
  var closingSettingsWindow = false;
  var failedSaveKeys = Object.create(null);
  var settingsUpdateQueue = window.SettingsDebounce.createKeyedDebouncer({
    delay: 300,
    onEmit: function (key, value) {
      return window.api.invoke('settings:save', { key: key, value: value });
    },
    onSuccess: function (key, value) {
      delete failedSaveKeys[key];
      clearLocalDirty(key, value);
      if (currentSettings) syncControls(currentSettings, key);
      if (Object.keys(failedSaveKeys).length === 0) {
        showSaveError('');
      }
    },
    onError: function (error, key) {
      failedSaveKeys[key] = true;
      showSaveError('设置保存失败，请重试。');
    }
  });

  function getNested(obj, path) {
    return path.split('.').reduce(function (o, k) { return (o && o[k] !== undefined) ? o[k] : undefined; }, obj);
  }

  function escapeAttr(value) {
    return String(value === undefined || value === null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  // 小窗行顺序:逗号分隔的 provider id;未知项丢弃、缺失项按默认序补尾。
  var MINI_ROW_IDS = window.MiniRowOrder.PROVIDER_IDS;
  var parseMiniRowOrder = window.MiniRowOrder.parseRowOrder;
  var MINI_ROW_LABELS = {
    deepseek: 'DeepSeek(余额)',
    codex: 'Codex(周额度)',
    kimi: 'Kimi(额度窗口)',
    dsh: 'DeepSeek Harness(今日费用)'
  };
  function showSaveError(message) {
    var errorEl = document.getElementById('settingsSaveError');
    if (!errorEl) return;
    errorEl.textContent = message || '';
    errorEl.hidden = !message;
  }

  function setClosePending(pending) {
    var closeBtn = document.getElementById('settingsCloseBtn');
    var doneBtn = document.getElementById('settingsDoneBtn');
    if (closeBtn) closeBtn.disabled = pending;
    if (doneBtn) doneBtn.disabled = pending;
    var app = document.getElementById('app');
    if (app) app.setAttribute('aria-busy', pending ? 'true' : 'false');
  }

  function requestSettingsClose() {
    if (closingSettingsWindow) return;
    closingSettingsWindow = true;
    setClosePending(true);
    showSaveError('');

    settingsUpdateQueue.flush().then(function () {
      window.api.send('window:close-settings');
    }).catch(function () {
      closingSettingsWindow = false;
      setClosePending(false);
      showSaveError('设置保存失败，请重试。');
    });
  }

  function buildSessionSection(settings) {
    var kimiLinked = !!(settings && settings.providers && settings.providers.kimi && settings.providers.kimi.webLinked);
    return '<div class="settings-section" id="sessionSection">' +
      '<div class="settings-section-title">平台登录</div>' +
      '<div class="setting-row"><div><span class="setting-label">会话状态</span></div>' +
      '<span class="session-status"><span class="status-dot offline" id="sessionStatusDot"></span><span id="sessionStatusText">未登录或会话已过期</span></span></div>' +
      '<div class="setting-row"><button class="btn btn-primary" id="sessionReloginBtn" style="width:100%;">登录平台获取用量</button></div>' +
      '<div class="setting-row"><div><span class="setting-label">Kimi 网页(月额度)</span></div>' +
      '<span class="session-status"><span class="status-dot ' + (kimiLinked ? 'online' : 'offline') + '"></span><span>' +
      (kimiLinked ? '已登录,令牌自动刷新' : '未登录,登录后可读取月额度') + '</span></span></div>' +
      '<div class="setting-row"><button class="btn btn-secondary" id="kimiWebLoginBtn" style="width:100%;">' +
      (kimiLinked ? '重新登录 Kimi 网页' : '登录 Kimi 网页获取月额度') + '</button></div>' +
      '</div>';
  }

  function updateSessionSection() {
    var dot = document.getElementById('sessionStatusDot');
    var text = document.getElementById('sessionStatusText');
    var btn = document.getElementById('sessionReloginBtn');
    if (!dot || !text || !btn) return;
    var loggedIn = !!(sessionState && sessionState.loggedIn);
    dot.className = 'status-dot ' + (loggedIn ? 'online' : 'offline');
    text.textContent = loggedIn
      ? '已登录平台'
      : ((sessionState && sessionState.error) || '未登录或会话已过期');
    btn.textContent = loggedIn ? '重新登录平台' : '登录平台获取用量';
  }

  function showDeepseekApiKeyFeedback(message, isError) {
    var feedback = document.getElementById('deepseekApiKeyFeedback');
    if (!feedback) return;
    feedback.textContent = message || '';
    feedback.style.color = isError ? 'var(--status-danger)' : 'var(--text-secondary)';
    feedback.hidden = !message;
  }

  function setDeepseekApiKeyPending(pending) {
    var input = document.getElementById('deepseekApiKeyInput');
    var button = document.getElementById('deepseekApiKeySaveBtn');
    if (input) input.disabled = pending;
    if (button) {
      button.disabled = pending;
      button.textContent = pending ? '验证中…' : '验证并保存';
    }
  }

  function submitDeepseekApiKey() {
    var input = document.getElementById('deepseekApiKeyInput');
    var candidate = input ? input.value.trim() : '';
    if (!candidate) {
      showDeepseekApiKeyFeedback('请输入新的 API Key。', true);
      return;
    }

    setDeepseekApiKeyPending(true);
    showDeepseekApiKeyFeedback('', false);
    window.api.invoke('settings:replace-api-key', { apiKey: candidate }).then(function () {
      var currentInput = document.getElementById('deepseekApiKeyInput');
      if (currentInput) {
        currentInput.value = '';
        delete currentInput.dataset.dirty;
        currentInput.placeholder = '已保存,输入新 Key 以更换';
      }
      showDeepseekApiKeyFeedback('API Key 已验证并保存。', false);
    }).catch(function () {
      showDeepseekApiKeyFeedback('API Key 验证失败，已保留原值。', true);
    }).then(function () {
      setDeepseekApiKeyPending(false);
    });
  }

  function proxyModeFromValue(value) {
    if (value === 'system') return 'system';
    return value ? 'custom' : 'direct';
  }

  function showProxyFeedback(message, isError) {
    var feedback = document.getElementById('proxyFeedback');
    if (!feedback) return;
    feedback.textContent = message || '';
    feedback.style.color = isError ? 'var(--status-danger)' : 'var(--text-secondary)';
    feedback.hidden = !message;
  }

  function syncProxyControls() {
    var mode = document.getElementById('proxyModeSelect');
    var input = document.getElementById('proxyUrlInput');
    if (!mode || !input) return;
    var custom = mode.value === 'custom';
    input.disabled = !custom;
    input.placeholder = custom ? 'http://127.0.0.1:7890' : '仅自定义模式需要地址';
    showProxyFeedback('', false);
    if (custom && !input.value.trim()) prefillProxyUrl();
  }

  // 自定义模式且输入为空时预填默认值:优先探测本机正在监听的代理端口,
  // 探测不到再回填上次使用过的地址(忘记 IP/端口 是常态)
  function prefillProxyUrl() {
    var input = document.getElementById('proxyUrlInput');
    if (!input || input.value.trim()) return;
    function fillLastCustom() {
      if (lastCustomProxyUrl && !input.value.trim()) {
        input.value = lastCustomProxyUrl;
        showProxyFeedback('已填入上次使用的代理地址,可按需修改。', false);
      }
    }
    window.api.invoke('detect:proxy-port').then(function (result) {
      var port = result && result.port;
      if (port && !input.value.trim()) {
        input.value = 'http://127.0.0.1:' + port;
        showProxyFeedback('已填入检测到的本机代理端口 ' + port + ',可按需修改。', false);
        return;
      }
      if (!port) fillLastCustom();
    }).catch(fillLastCustom);
  }

  function setProxyPending(pending) {
    var mode = document.getElementById('proxyModeSelect');
    var input = document.getElementById('proxyUrlInput');
    var button = document.getElementById('proxySaveBtn');
    if (mode) mode.disabled = pending;
    if (input) input.disabled = pending || !mode || mode.value !== 'custom';
    if (button) {
      button.disabled = pending;
      button.textContent = pending ? '保存中…' : '应用';
    }
  }

  function submitProxySetting() {
    var mode = document.getElementById('proxyModeSelect');
    var input = document.getElementById('proxyUrlInput');
    if (!mode || !input) return;

    var candidate = '';
    if (mode.value === 'system') candidate = 'system';
    if (mode.value === 'custom') candidate = input.value.trim();
    if (mode.value === 'custom' && !candidate) {
      showProxyFeedback('请输入 HTTP 代理地址。', true);
      return;
    }

    setProxyPending(true);
    showProxyFeedback('', false);
    window.api.invoke('settings:save', {
      key: 'providers.proxyUrl',
      value: candidate
    }).then(function () {
      delete mode.dataset.dirty;
      delete input.dataset.dirty;
      showProxyFeedback('代理设置已保存，将在下一次请求生效。', false);
    }).catch(function () {
      showProxyFeedback('代理设置无效，已保留原值。', true);
    }).then(function () {
      setProxyPending(false);
    });
  }

  function showHistorySyncProgress(message) {
    var el = document.getElementById('historySyncProgress');
    if (!el) return;
    el.textContent = message || '';
    el.hidden = !message;
  }

  function setHistorySyncPending(pending) {
    var btn = document.getElementById('historySyncBtn');
    if (btn) {
      btn.disabled = pending;
      btn.textContent = pending ? '同步中…' : '同步历史数据';
    }
  }

  function formatHistorySyncSummary(summary) {
    var lines = [];
    if (summary.deepseek && summary.deepseek.skipped) {
      if (summary.deepseek.reason === 'not-logged-in') {
        lines.push('DeepSeek:未登录平台,仅同步了本机数据');
      } else {
        lines.push('DeepSeek:已跳过');
      }
    } else if (summary.deepseek) {
      var ds = summary.deepseek;
      lines.push('DeepSeek:同步 ' + ds.monthsFetched + ' 个月' +
        (ds.monthsFailed && ds.monthsFailed.length ? ',' + ds.monthsFailed.length + ' 个月失败(' + ds.monthsFailed.join('、') + ')' : '') +
        (ds.earliestDate ? ',最早 ' + ds.earliestDate : ''));
    }
    ['codex', 'kimi'].forEach(function (pid) {
      var r = summary[pid];
      if (!r) return;
      var label = pid === 'codex' ? 'Codex' : 'Kimi';
      if (r.skipped) {
        if (r.reason === 'wsl-unavailable') {
          var added = r.incremental && typeof r.incremental.records === 'number'
            ? ',已增量追加 ' + r.incremental.records + ' 条本机记录' : '';
          lines.push(label + ':已跳过完整重建(WSL 日志源不可用)' + added);
        } else {
          lines.push(label + ':已跳过');
        }
        return;
      }
      lines.push(label + ':重建 ' + r.daysRebuilt + ' 天' + (r.earliestDate ? ',最早 ' + r.earliestDate : ''));
    });
    var warnings = Array.isArray(summary.warnings)
      ? summary.warnings.filter(function (warning) { return !!warning; })
          .map(function (warning) { return '提示：' + warning; })
      : [];
    return warnings.concat(lines).join('\n');
  }

  function showHistorySyncResult(summary) {
    var el = document.getElementById('historySyncResult');
    var hint = summary.retentionHint || null;
    if (el) {
      var text = formatHistorySyncSummary(summary);
      if (hint) {
        text += '\n当前历史保留 ' + hint.historyDays + ' 天,早于 ' + hint.earliestDate +
          ' 的数据会被自动清理,建议调到 ≥ ' + hint.suggestedDays + ' 天';
      }
      el.textContent = text;
      el.hidden = !text;
    }
    var btn = document.getElementById('historySyncRetentionBtn');
    if (btn) {
      if (hint) {
        btn.hidden = false;
        btn.textContent = '调整为 ' + hint.suggestedDays + ' 天';
        btn.onclick = function () {
          window.api.invoke('settings:save', { key: 'data.historyDays', value: hint.suggestedDays }).then(function () {
            btn.hidden = true;
            showHistorySyncProgress('历史保留天数已调整为 ' + hint.suggestedDays + ' 天,可再次同步补齐被清理的数据。');
          });
        };
      } else {
        btn.hidden = true;
      }
    }
  }

  // 手动同步失败时保留主进程给出的可操作原因；未知细节不直接暴露到界面。
  function historySyncFailureMessage(error) {
    var message = (error && error.message) ? String(error.message) : '';
    var code = (error && error.code) ? String(error.code) : '';
    if (code === 'LOCAL_LOG_RESCAN_INCOMPLETE' || /LOCAL_LOG_RESCAN_INCOMPLETE|Local log rescan incomplete|local log rebuild incomplete/i.test(message)) {
      return '同步失败：本机日志扫描未在限定轮次内完成，请稍后重试。';
    }
    if (/Codex usage migration failed/i.test(message)) {
      return '同步失败：Codex 本机日志读取失败，请稍后重试。';
    }
    return '同步失败,请稍后重试。';
  }

  function submitHistorySync() {
    setHistorySyncPending(true);
    showHistorySyncProgress('正在同步…');
    window.api.invoke('sync:history').then(function (summary) {
      showHistorySyncResult(summary || {});
      showHistorySyncProgress('');
    }).catch(function (error) {
      showHistorySyncProgress(historySyncFailureMessage(error));
    }).then(function () {
      setHistorySyncPending(false);
    });
  }

  function createConnectionControls(config) {
    function element(suffix) { return document.getElementById(config.prefix + suffix); }
    function renderInfo(info) {
      var urlInput = element('ServerUrl');
      var tokenInput = element('ServerToken');
      if (!urlInput || !tokenInput) return;
      urlInput.value = info.running ? info.url : (info.enabled ? '启动中/未运行' : '已关闭');
      tokenInput.value = info.token || '';
      var copyBtn = element('CopyBtn');
      var rotateBtn = element('RotateBtn');
      if (copyBtn) copyBtn.disabled = !info.running;
      if (rotateBtn) rotateBtn.disabled = !info.enabled;
      if (config.renderExtra) config.renderExtra(info);
    }
    return {
      load: function () {
        if (!element('ServerUrl')) return;
        return window.api.invoke(config.readChannel).then(renderInfo).catch(function () {
          var urlInput = element('ServerUrl');
          if (urlInput) urlInput.value = '不可用';
        });
      },
      copy: function () {
        var urlInput = element('ServerUrl');
        var tokenInput = element('ServerToken');
        var copyBtn = element('CopyBtn');
        if (!urlInput || !tokenInput) return;
        return navigator.clipboard.writeText(urlInput.value + '\nAuthorization: Bearer ' + tokenInput.value).then(function () {
          if (!copyBtn) return;
          copyBtn.textContent = '已复制';
          setTimeout(function () { copyBtn.textContent = config.copyLabel; }, 1200);
        }).catch(function () { showSaveError('复制失败，请重试。'); });
      },
      rotate: function () {
        var rotateBtn = element('RotateBtn');
        if (rotateBtn) rotateBtn.disabled = true;
        return window.api.invoke(config.rotateChannel).then(renderInfo).catch(function () {
          showSaveError('令牌更新失败，请重试。');
        }).finally(function () {
          if (rotateBtn) rotateBtn.disabled = false;
        });
      }
    };
  }

  function renderIngestDiagnostics(info) {
    var statusEl = document.getElementById('ingestStatus');
    if (!statusEl) return;
    var diag = info.diagnostics || {};
    var labels = { 'batch-conflict': '冲突', 'invalid-row': '非法行', unauthorized: '未授权', 'registry-full': '注册表满' };
    var parts = Object.keys(labels).filter(function (key) { return diag[key]; })
      .map(function (key) { return labels[key] + ' ' + diag[key]; });
    statusEl.textContent = parts.length ? ('拒绝计数:' + parts.join(' / ')) : '';
    statusEl.hidden = !parts.length;
  }

  var mcpConnection = createConnectionControls({
    prefix: 'mcp', readChannel: 'mcp:getConnectionInfo', rotateChannel: 'mcp:rotateToken', copyLabel: '复制连接信息'
  });
  var ingestConnection = createConnectionControls({
    prefix: 'ingest', readChannel: 'ingest:getConnectionInfo', rotateChannel: 'ingest:rotateToken', copyLabel: '复制接收地址',
    renderExtra: renderIngestDiagnostics
  });

  function render(def, val, placeholder) {
    var v = val !== undefined ? val : def.default;
    switch (def.type) {
      case 'toggle':
        return '<label class="toggle-switch"><input type="checkbox" data-key="' + def.key + '" ' + (v ? 'checked' : '') + '><span class="toggle-slider"></span></label>';
      case 'slider':
        return '<div style="display:flex;align-items:center;flex:1;"><input type="range" class="slider-input" data-key="' + def.key + '" min="' + def.min + '" max="' + def.max + '" value="' + v + '" style="flex:1;"><span class="slider-value">' + v + (def.unit || '') + '</span></div>';
      case 'select': {
        var current = null;
        for (var i = 0; i < def.options.length; i++) {
          if (String(v) === String(def.options[i].value)) { current = def.options[i]; break; }
        }
        return '<div class="custom-select" data-key="' + def.key + '">' +
          '<button type="button" class="custom-select-trigger">' +
            '<span class="custom-select-label">' + (current ? current.label : String(v)) + '</span>' +
            '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>' +
          '</button>' +
          '<div class="custom-select-menu">' +
            def.options.map(function (o) {
              return '<div class="custom-select-option' + (String(v) === String(o.value) ? ' selected' : '') + '" data-value="' + o.value + '">' + o.label + '</div>';
            }).join('') +
          '</div>' +
        '</div>';
      }
      case 'miniRowOrder': {
        var order = parseMiniRowOrder(v);
        return '<div class="mini-order-list" data-key="' + def.key + '">' +
          order.map(function (pid, i) {
            return '<div class="mini-order-item" data-pid="' + pid + '">' +
              '<span class="mini-order-name">' + MINI_ROW_LABELS[pid] + '</span>' +
              '<span class="mini-order-btns">' +
                '<button type="button" class="mini-order-btn" data-dir="-1"' + (i === 0 ? ' disabled' : '') + '>上移</button>' +
                '<button type="button" class="mini-order-btn" data-dir="1"' + (i === order.length - 1 ? ' disabled' : '') + '>下移</button>' +
              '</span>' +
            '</div>';
          }).join('') +
        '</div>';
      }
      case 'proxy': {
        var proxyMode = proxyModeFromValue(v);
        var proxyUrl = proxyMode === 'custom' ? v : '';
        return '<div style="display:flex;flex-direction:column;gap:6px;width:100%;">' +
          '<select class="text-input" id="proxyModeSelect">' +
            '<option value="direct"' + (proxyMode === 'direct' ? ' selected' : '') + '>直连</option>' +
            '<option value="system"' + (proxyMode === 'system' ? ' selected' : '') + '>系统代理</option>' +
            '<option value="custom"' + (proxyMode === 'custom' ? ' selected' : '') + '>自定义 HTTP 代理</option>' +
          '</select>' +
          '<input type="text" class="text-input" id="proxyUrlInput" value="' + escapeAttr(proxyUrl) + '" autocomplete="off" spellcheck="false">' +
          '<button type="button" class="btn btn-primary" id="proxySaveBtn">应用</button>' +
          '<span id="proxyFeedback" role="status" hidden style="font-size:12px;line-height:1.3;"></span>' +
        '</div>';
      }
      case 'credential':
        return '<div style="display:flex;flex-direction:column;gap:6px;width:100%;">' +
          '<input type="password" class="text-input" id="deepseekApiKeyInput" value=""' + (placeholder ? ' placeholder="' + placeholder + '"' : ' placeholder="输入新的 API Key"') + '>' +
          '<button type="button" class="btn btn-primary" id="deepseekApiKeySaveBtn">验证并保存</button>' +
          '<span id="deepseekApiKeyFeedback" role="status" hidden style="font-size:12px;line-height:1.3;"></span>' +
        '</div>';
      case 'historySync':
        return '<div style="display:flex;flex-direction:column;gap:6px;width:100%;">' +
          '<button type="button" class="btn btn-primary" id="historySyncBtn">同步历史数据</button>' +
          '<span id="historySyncProgress" role="status" hidden style="font-size:12px;line-height:1.3;"></span>' +
          '<span id="historySyncResult" role="status" hidden style="font-size:12px;line-height:1.5;white-space:pre-line;"></span>' +
          '<button type="button" class="btn" id="historySyncRetentionBtn" hidden></button>' +
        '</div>';
      case 'diagnostics':
        return '<button type="button" class="btn btn-primary" id="openDiagnosticsBtn" style="width:100%;">打开诊断中心</button>';
      case 'mcpServer':
        return '<div style="display:flex;flex-direction:column;gap:6px;width:100%;">' +
          '<input type="text" class="text-input" id="mcpServerUrl" readonly value="加载中…" autocomplete="off" spellcheck="false">' +
          '<input type="text" class="text-input" id="mcpServerToken" readonly value="" autocomplete="off" spellcheck="false">' +
          '<div style="display:flex;gap:6px;">' +
            '<button type="button" class="btn btn-primary" id="mcpCopyBtn" disabled>复制连接信息</button>' +
            '<button type="button" class="btn" id="mcpRotateBtn">重新生成 token</button>' +
          '</div>' +
        '</div>';
      case 'ingestServer':
        return '<div style="display:flex;flex-direction:column;gap:6px;width:100%;">' +
          '<input type="text" class="text-input" id="ingestServerUrl" readonly value="加载中…" autocomplete="off" spellcheck="false">' +
          '<input type="text" class="text-input" id="ingestServerToken" readonly value="" autocomplete="off" spellcheck="false">' +
          '<span id="ingestStatus" role="status" hidden style="font-size:12px;line-height:1.3;"></span>' +
          '<div style="display:flex;gap:6px;">' +
            '<button type="button" class="btn btn-primary" id="ingestCopyBtn" disabled>复制接收地址</button>' +
            '<button type="button" class="btn" id="ingestRotateBtn">重新生成 token</button>' +
          '</div>' +
        '</div>';
      case 'password':
        return '<input type="password" class="text-input" data-key="' + def.key + '" value="' + v + '"' + (placeholder ? ' placeholder="' + placeholder + '"' : '') + '>';
      default:
        return '';
    }
  }

  function buildPanel(settings) {
    var groups = {};
    var visibleDefinitions = definitions.filter(function (d) {
      if (!d.visibleWhen) return true;
      return getNested(settings, d.visibleWhen.key) === d.visibleWhen.equals;
    });
    visibleDefinitions.forEach(function (d) {
      if (!groups[d.group]) groups[d.group] = [];
      groups[d.group].push(d);
    });
    var html = '';
    Object.keys(groups).forEach(function (g) {
      html += '<div class="settings-section"><div class="settings-section-title">' + g + '</div>' +
        groups[g].map(function (d) {
          var placeholder = '';
          if (d.key === 'apiKey' && settings.providers && settings.providers.deepseek && settings.providers.deepseek.apiKeySet) {
            placeholder = '已保存,输入新 Key 以更换';
          }
          var vertical = d.type === 'slider' || d.type === 'credential' || d.type === 'proxy' || d.type === 'historySync' || d.type === 'diagnostics' || d.type === 'mcpServer' || d.type === 'ingestServer' || d.type === 'miniRowOrder';
          var value = d.key ? getNested(settings, d.key) : undefined;
          return '<div class="setting-row' + (vertical ? ' vertical' : '') + '"><div><span class="setting-label">' + d.label + '</span></div>' + render(d, value, placeholder) + '</div>';
        }).join('') + '</div>';
    });
    return html;
  }

  function bindWindowEvents() {
    document.getElementById('settingsCloseBtn').addEventListener('click', requestSettingsClose);
    document.getElementById('settingsDoneBtn').addEventListener('click', requestSettingsClose);
    document.getElementById('resetBtn').addEventListener('click', function () {
      if (!window.confirm('确定要重置外观与布局设置吗?\nAPI Key、平台登录与用量数据都会保留。')) return;
      var resetButton = document.getElementById('resetBtn');
      resetButton.disabled = true;
      showSaveError('');
      settingsUpdateQueue.flush().then(function () {
        window.api.send('settings:reset');
        resetButton.disabled = false;
      }).catch(function () {
        resetButton.disabled = false;
        showSaveError('设置保存失败，请重试后再重置。');
      });
    });
  }

  function bindEvents() {
    var reloginBtn = document.getElementById('sessionReloginBtn');
    if (reloginBtn) {
      reloginBtn.addEventListener('click', function () { window.api.send('session:relogin'); });
    }

    var kimiWebLoginBtn = document.getElementById('kimiWebLoginBtn');
    if (kimiWebLoginBtn) {
      kimiWebLoginBtn.addEventListener('click', function () { window.api.send('kimi:web-login'); });
    }

    var deepseekApiKeySaveBtn = document.getElementById('deepseekApiKeySaveBtn');
    if (deepseekApiKeySaveBtn) {
      deepseekApiKeySaveBtn.addEventListener('click', submitDeepseekApiKey);
    }

    var proxyModeSelect = document.getElementById('proxyModeSelect');
    if (proxyModeSelect) {
      proxyModeSelect.addEventListener('change', syncProxyControls);
    }
    var proxySaveBtn = document.getElementById('proxySaveBtn');
    if (proxySaveBtn) {
      proxySaveBtn.addEventListener('click', submitProxySetting);
    }

    var historySyncBtn = document.getElementById('historySyncBtn');
    if (historySyncBtn) {
      historySyncBtn.addEventListener('click', submitHistorySync);
    }

    var openDiagnosticsBtn = document.getElementById('openDiagnosticsBtn');
    if (openDiagnosticsBtn) {
      var diagnosticsAction = definitions.find(function (definition) {
        return definition.type === 'diagnostics';
      });
      openDiagnosticsBtn.addEventListener('click', function () {
        if (diagnosticsAction && diagnosticsAction.channel) {
          window.api.send(diagnosticsAction.channel);
        }
      });
    }

    var mcpCopyBtn = document.getElementById('mcpCopyBtn');
    if (mcpCopyBtn) {
      mcpCopyBtn.addEventListener('click', mcpConnection.copy);
    }
    var mcpRotateBtn = document.getElementById('mcpRotateBtn');
    if (mcpRotateBtn) {
      mcpRotateBtn.addEventListener('click', mcpConnection.rotate);
    }

    var ingestCopyBtn = document.getElementById('ingestCopyBtn');
    if (ingestCopyBtn) ingestCopyBtn.addEventListener('click', ingestConnection.copy);
    var ingestRotateBtn = document.getElementById('ingestRotateBtn');
    if (ingestRotateBtn) ingestRotateBtn.addEventListener('click', ingestConnection.rotate);

    // 小窗项目顺序:上移/下移后按 DOM 中的最新顺序整体保存,设置广播会重渲染本列表
    document.querySelectorAll('.mini-order-list').forEach(function (list) {
      var key = list.dataset.key;
      list.querySelectorAll('.mini-order-btn').forEach(function (btn) {
        btn.addEventListener('click', function () {
          // 点击后立即移动既有节点，避免广播回来前仍显示旧顺序
      var currentItems = Array.prototype.slice.call(list.querySelectorAll('.mini-order-item'));
      var currentOrder = currentItems.map(function (it) { return it.dataset.pid; });
      var index = currentItems.indexOf(btn.closest('.mini-order-item'));
      var target = index + Number(btn.dataset.dir);
      if (index < 0 || target < 0 || target >= currentOrder.length) return;
      var tmp = currentOrder[index];
      currentOrder[index] = currentOrder[target];
      currentOrder[target] = tmp;
      list.dataset.dirty = 'true';
      syncMiniOrder(list, currentOrder);
      settingsUpdateQueue.schedule(key, currentOrder.join(','));
        });
      });
    });

    document.querySelectorAll('input[data-key]').forEach(function (el) {
      el.addEventListener('input', function () { handleChange(el); });
      if (el.type === 'checkbox') {
        el.addEventListener('change', function () { handleChange(el); });
      }
    });

    document.querySelectorAll('.custom-select').forEach(function (sel) {
      var trigger = sel.querySelector('.custom-select-trigger');
      trigger.addEventListener('click', function (e) {
        e.stopPropagation();
        var wasOpen = sel.classList.contains('open');
        closeAllSelects();
        if (!wasOpen) {
          // 可视空间不足时向上展开,避免被 settings-body 的滚动边界裁切
          var body = document.querySelector('.settings-body');
          var spaceBelow = body.getBoundingClientRect().bottom - trigger.getBoundingClientRect().bottom;
          var menuHeight = sel.querySelectorAll('.custom-select-option').length * 34 + 12;
          sel.classList.toggle('drop-up', spaceBelow < menuHeight);
          sel.classList.add('open');
        }
      });
      sel.querySelectorAll('.custom-select-option').forEach(function (opt) {
        opt.addEventListener('click', function (e) {
          e.stopPropagation();
          sel.querySelectorAll('.custom-select-option').forEach(function (o) { o.classList.remove('selected'); });
          opt.classList.add('selected');
          sel.querySelector('.custom-select-label').textContent = opt.textContent;
          sel.classList.remove('open');
          handleSelectChange(sel.dataset.key, opt.dataset.value);
        });
      });
    });
  }

  function closeAllSelects() {
    document.querySelectorAll('.custom-select.open').forEach(function (sel) {
      sel.classList.remove('open');
    });
  }

  function clearLocalDirty(key, value) {
    document.querySelectorAll('[data-key]').forEach(function (el) {
      if (el.dataset.key !== key) return;
      var current = el.value;
      if (el.type === 'checkbox') current = el.checked;
      if (el.classList.contains('mini-order-list')) {
        current = Array.prototype.map.call(el.querySelectorAll('.mini-order-item'), function (item) {
          return item.dataset.pid;
        }).join(',');
      }
      if (el.classList.contains('custom-select')) {
        var selected = el.querySelector('.custom-select-option.selected');
        current = selected ? selected.dataset.value : '';
      }
      // 同一个键已有更新输入时，旧写入的确认不能清除新输入的 dirty 标记。
      if (String(current) === String(value)) delete el.dataset.dirty;
    });
  }

  function handleSelectChange(key, value) {
    document.querySelectorAll('.custom-select').forEach(function (sel) {
      if (sel.dataset.key === key) sel.dataset.dirty = 'true';
    });
    settingsUpdateQueue.schedule(key, value);
    // 主题模式与跟随系统开关联动,避免手动选择被 followSystemTheme 主开关覆盖
    ThemeModeLink.linkedWrites(key, value).forEach(function (linked) {
      settingsUpdateQueue.schedule(linked.key, linked.value);
    });
  }

  function handleChange(el) {
    var key = el.dataset.key;
    var value;
    el.dataset.dirty = 'true';
    if (el.type === 'checkbox') {
      value = el.checked;
    } else if (el.type === 'range') {
      value = parseInt(el.value, 10);
      var span = el.parentElement.querySelector('.slider-value');
      if (span) {
        var def = definitions.find(function (d) { return d.key === key; });
        span.textContent = value + (def ? (def.unit || '') : '');
      }
    } else {
      value = el.value;
    }
    settingsUpdateQueue.schedule(key, value);
  }

  function renderAll(settings) {
    currentSettings = settings || {};
    lastCustomProxyUrl = getNested(currentSettings, 'providers.proxyUrlLastCustom') || '';
    document.getElementById('settingsBody').innerHTML = buildSessionSection(currentSettings) + buildPanel(currentSettings);
    bindEvents();
    bindSpecialInputGuards();
    syncProxyControls();
    mcpConnection.load();
    ingestConnection.load();
    updateSessionSection();
    applyInitialTheme(currentSettings);
  }

  var currentSettings = null;
  var settingsRevision = 0;
  var initialSettingsRevision = settingsRevision;

  function renderStructureSignature(settings) {
    var visibleKeys = definitions.filter(function (d) {
      return !d.visibleWhen || getNested(settings, d.visibleWhen.key) === d.visibleWhen.equals;
    }).map(function (d) { return d.key || d.type; });
    var kimiLinked = !!(settings && settings.providers && settings.providers.kimi && settings.providers.kimi.webLinked);
    return JSON.stringify([visibleKeys, kimiLinked]);
  }

  function syncMiniOrder(list, order) {
    var items = Array.prototype.slice.call(list.querySelectorAll('.mini-order-item'));
    var byProvider = Object.create(null);
    items.forEach(function (item) { byProvider[item.dataset.pid] = item; });
    var parsed = parseMiniRowOrder(order);
    parsed.forEach(function (pid, index) {
      var item = byProvider[pid];
      if (!item) return;
      list.appendChild(item);
      var buttons = item.querySelectorAll('.mini-order-btn');
      buttons.forEach(function (button) {
        button.disabled = Number(button.dataset.dir) < 0 ? index === 0 : index === parsed.length - 1;
      });
    });
  }

  function syncControls(settings, onlyKey) {
    function selected(key) { return !onlyKey || onlyKey === key; }
    document.querySelectorAll('input[data-key]').forEach(function (el) {
      if (!selected(el.dataset.key) || el.dataset.dirty === 'true') return;
      var def = definitions.find(function (d) { return d.key === el.dataset.key; });
      var value = getNested(settings, el.dataset.key);
      if (value === undefined && def) value = def.default;
      if (el.type === 'checkbox') el.checked = value === true;
      if (el.type === 'range') {
        el.value = value;
        var span = el.parentElement.querySelector('.slider-value');
        if (span) span.textContent = value + (def ? (def.unit || '') : '');
      }
    });
    document.querySelectorAll('.custom-select').forEach(function (sel) {
      if (!selected(sel.dataset.key) || sel.dataset.dirty === 'true') return;
      var def = definitions.find(function (d) { return d.key === sel.dataset.key; });
      var value = getNested(settings, sel.dataset.key);
      if (value === undefined && def) value = def.default;
      var option = def && def.options.find(function (o) { return String(o.value) === String(value); });
      sel.querySelectorAll('.custom-select-option').forEach(function (o) {
        o.classList.toggle('selected', String(o.dataset.value) === String(value));
      });
      sel.querySelector('.custom-select-label').textContent = option ? option.label : String(value);
    });
    document.querySelectorAll('.mini-order-list').forEach(function (list) {
      if (selected(list.dataset.key) && list.dataset.dirty !== 'true') {
        syncMiniOrder(list, getNested(settings, list.dataset.key));
      }
    });
    var proxyMode = document.getElementById('proxyModeSelect');
    var proxyInput = document.getElementById('proxyUrlInput');
    if (selected('providers.proxyUrl')) {
      var proxyValue = getNested(settings, 'providers.proxyUrl');
      var mode = proxyModeFromValue(proxyValue);
      if (proxyMode && proxyMode.dataset.dirty !== 'true') proxyMode.value = mode;
      if (proxyInput && proxyInput.dataset.dirty !== 'true') proxyInput.value = mode === 'custom' ? proxyValue : '';
      if (proxyMode && proxyInput) {
        var custom = proxyMode.value === 'custom';
        proxyInput.disabled = !custom;
        proxyInput.placeholder = custom ? 'http://127.0.0.1:7890' : '仅自定义模式需要地址';
      }
    }
    var apiKeyInput = document.getElementById('deepseekApiKeyInput');
    if (apiKeyInput && apiKeyInput.dataset.dirty !== 'true' && getNested(settings, 'providers.deepseek.apiKeySet')) {
      apiKeyInput.placeholder = '已保存,输入新 Key 以更换';
    }
  }

  // 结构确实变化时才重建，并保留特殊输入、异步操作反馈、进行中状态和滚动位置。
  var transientElementIds = [
    'deepseekApiKeyInput', 'deepseekApiKeySaveBtn', 'deepseekApiKeyFeedback',
    'proxyModeSelect', 'proxyUrlInput', 'proxySaveBtn', 'proxyFeedback',
    'historySyncBtn', 'historySyncProgress', 'historySyncResult', 'historySyncRetentionBtn',
    'mcpCopyBtn', 'mcpRotateBtn', 'mcpServerUrl', 'mcpServerToken',
    'ingestCopyBtn', 'ingestRotateBtn', 'ingestServerUrl', 'ingestServerToken', 'ingestStatus',
    'sessionReloginBtn'
  ];
  function captureTransientState() {
    var body = document.querySelector('.settings-body');
    return {
      scrollTop: body ? body.scrollTop : 0,
      elements: transientElementIds.map(function (id) {
        var el = document.getElementById(id);
        return el && {
          id: id, value: el.value, placeholder: el.placeholder, disabled: el.disabled,
          textContent: el.textContent, hidden: el.hidden, color: el.style.color,
          dirty: el.dataset.dirty, onclick: el.onclick
        };
      }).filter(Boolean)
    };
  }
  function restoreTransientState(snapshot) {
    snapshot.elements.forEach(function (saved) {
      var el = document.getElementById(saved.id);
      if (!el) return;
      if (saved.value !== undefined) el.value = saved.value;
      if (saved.placeholder !== undefined) el.placeholder = saved.placeholder;
      el.disabled = saved.disabled;
      el.textContent = saved.textContent;
      el.hidden = saved.hidden;
      el.style.color = saved.color;
      if (saved.dirty) el.dataset.dirty = saved.dirty;
      if (saved.onclick) el.onclick = saved.onclick;
    });
    var body = document.querySelector('.settings-body');
    if (body) body.scrollTop = snapshot.scrollTop;
  }

  function syncSettings(settings) {
    var structureChanged = renderStructureSignature(currentSettings) !== renderStructureSignature(settings);
    var transient = structureChanged ? captureTransientState() : null;
    if (structureChanged) {
      renderAll(settings);
      restoreTransientState(transient);
    } else {
      currentSettings = settings || {};
      syncControls(currentSettings);
      updateSessionSection();
      applyInitialTheme(currentSettings);
    }
  }

  function bindSpecialInputGuards() {
    ['deepseekApiKeyInput', 'proxyUrlInput', 'proxyModeSelect'].forEach(function (id) {
      var el = document.getElementById(id);
      if (!el) return;
      el.addEventListener('input', function () { el.dataset.dirty = 'true'; });
      el.addEventListener('change', function () { el.dataset.dirty = 'true'; });
    });
  }

  function receiveSettings(settings) {
    if (currentSettings === null) renderAll(settings || {});
    else syncSettings(settings || {});
  }

  bindWindowEvents();

  window.api.on('settings:loaded', function (settings) {
    settingsRevision += 1;
    receiveSettings(settings);
  });

  window.api.invoke('get:settings').then(function (settings) {
    if (settingsRevision === initialSettingsRevision) receiveSettings(settings);
  }).catch(function () {
    if (settingsRevision === initialSettingsRevision) showSaveError('设置读取失败，请关闭后重试。');
  });

  window.api.on('session:changed', function (state) {
    sessionState = state || { loggedIn: false, error: null };
    updateSessionSection();
  });

  window.api.on('sync:progress', function (p) {
    if (!p) return;
    var stageLabel = { deepseek: 'DeepSeek', codex: 'Codex', kimi: 'Kimi' }[p.stage] || p.stage;
    showHistorySyncProgress('正在同步 ' + stageLabel + ' ' + (p.detail || '') + ' …');
  });

  window.api.invoke('get:session-state').then(function (state) {
    if (state) sessionState = state;
    updateSessionSection();
  }).catch(function () {});

  // 主题与主窗口一致:followSystemTheme 为主开关(语义同 renderer/src/theme-sync.js),
  // 依据持久化设置 + 系统暗色媒体查询解析;theme:changed 仅作唤醒信号,负载不作权威。
  var themeSettings = null;
  var systemThemeMedia = window.matchMedia('(prefers-color-scheme: dark)');

  function applyTheme() {
    var windowValues = (themeSettings && themeSettings.window) || {};
    var theme = ThemeModeLink.resolveTheme(windowValues, systemThemeMedia.matches);
    var isDark = theme === 'dark' || theme === 'acrylic-dark';
    // 共享注册表挂在 :root；body 上保留原有标记，兼容设置窗既有结构。
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = isDark ? 'dark' : 'light';
    document.body.classList.toggle('dark', isDark);
    document.body.dataset.theme = theme;
  }

  // 失焦实心化(Accent 未生效时主进程才下发)
  window.api.on('window:focus-state', function (focused) {
    var active = String(focused !== false);
    document.documentElement.dataset.windowActive = active;
    document.body.dataset.windowActive = active;
  });

  function applyInitialTheme(settings) {
    themeSettings = settings || themeSettings;
    applyTheme();
  }

  window.api.on('theme:changed', function () {
    applyTheme();
  });

  systemThemeMedia.addEventListener('change', function () {
    applyTheme();
  });

  var resizeState = null;
  var resizeCursor = '';
  var resizeFrameId = null;
  var lastEvent = null;

  function flushResizeMove() {
    resizeFrameId = null;
    if (!resizeState || !lastEvent) return;
    window.api.send('resize:move', {
      screenX: lastEvent.screenX,
      screenY: lastEvent.screenY
    });
  }

  function onResizeStart(e, edge) {
    e.preventDefault();
    e.stopPropagation();
    resizeState = edge;
    lastEvent = { screenX: e.screenX, screenY: e.screenY };
    resizeCursor = getComputedStyle(document.querySelector('.resize-' + edge)).cursor;
    document.body.style.cursor = resizeCursor;
    document.body.style.userSelect = 'none';
    window.api.send('resize:start', { edge: edge, screenX: e.screenX, screenY: e.screenY });
  }

  function onResizeMove(e) {
    if (!resizeState) return;
    lastEvent = { screenX: e.screenX, screenY: e.screenY };
    if (resizeFrameId !== null) return;
    resizeFrameId = requestAnimationFrame(flushResizeMove);
  }

  function onResizeEnd() {
    if (!resizeState) return;
    if (resizeFrameId !== null) {
      cancelAnimationFrame(resizeFrameId);
      resizeFrameId = null;
    }
    flushResizeMove();
    resizeState = null;
    lastEvent = null;
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    window.api.send('resize:end');
  }

  var edges = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'];
  edges.forEach(function (edge) {
    var el = document.querySelector('.resize-' + edge);
    if (el) {
      el.addEventListener('mousedown', function (e) { onResizeStart(e, edge); });
    }
  });
  document.addEventListener('mousemove', onResizeMove);
  document.addEventListener('mouseup', onResizeEnd);

  document.addEventListener('click', closeAllSelects);
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') closeAllSelects();
  });
})();
