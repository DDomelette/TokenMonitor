window.createSettingsConnections = function (showSaveError) {
  'use strict';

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

  return { mcp: mcpConnection, ingest: ingestConnection };
};
