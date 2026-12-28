(function () {
  'use strict';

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
      if (typeof ds.costMonthsFetched === 'number') {
        var failed = ds.costMonthsFailed || [];
        lines.push('DeepSeek 费用已同步 ' + ds.costMonthsFetched + ' 个月' +
          (failed.length ? '，失败月份为 ' + failed.join('、') : ''));
      }
    }
    ['codex', 'kimi', 'dsh'].forEach(function (pid) {
      var r = summary[pid];
      if (!r) return;
      var label = { codex: 'Codex', kimi: 'Kimi', dsh: 'DeepSeek Harness' }[pid];
      if (r.skipped) {
        if (r.reason === 'push') {
          lines.push(label + ' 正在接收推送，已跳过本机重扫');
        } else if (r.reason === 'wsl-unavailable' || r.reason === 'incomplete') {
          var added = r.incremental && typeof r.incremental.records === 'number'
            ? ',已增量追加 ' + r.incremental.records + ' 条本机记录' : '';
          var reason = r.reason === 'wsl-unavailable' ? 'WSL 日志源不可用' : '日志不完整';
          lines.push(label + ':已跳过完整重建(' + reason + ')' + added);
        } else if (r.reason === 'failed') {
          lines.push(label + ' 同步失败，可在诊断中心查看原因');
        } else {
          lines.push(label + ':已跳过');
        }
        return;
      }
      lines.push(label + ':重建 ' + r.daysRebuilt + ' 天' +
        (r.compressedFiles ? '，已读取 ' + r.compressedFiles + ' 个压缩日志' : '') +
        (r.reducedDays ? '，其中 ' + r.reducedDays + ' 天去重重算后用量下调' : '') +
        (r.earliestDate ? ',最早 ' + r.earliestDate : ''));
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
        text += '\n当前保留 ' + hint.historyDays + ' 天。最早记录为 ' + hint.earliestDate +
          '，建议至少保留 ' + hint.suggestedDays + ' 天';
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
          btn.disabled = true;
          return window.api.invoke('settings:save', { key: 'data.historyDays', value: hint.suggestedDays }).then(function () {
            btn.hidden = true;
            showHistorySyncProgress('历史保留天数已调整为 ' + hint.suggestedDays + ' 天,可再次同步补齐被清理的数据。');
          }).catch(function () {
            showHistorySyncProgress('保留天数保存失败，请重试。');
          }).finally(function () { btn.disabled = false; });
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

  window.SettingsHistory = { submitHistorySync: submitHistorySync, showHistorySyncProgress: showHistorySyncProgress };
})();
