const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.resolve(__dirname, '../src/renderer/js/settings-history.js'), 'utf8');

// 只加载同步提示相关函数，在最小 DOM 桩上验证用户实际看到的文案。
function loadSubmitHarness(invoke) {
  const elements = {
    historySyncBtn: { disabled: false, textContent: '同步历史数据' },
    historySyncProgress: { textContent: '', hidden: true },
    historySyncResult: { textContent: '', hidden: true },
    historySyncRetentionBtn: { hidden: true, textContent: '', onclick: null }
  };
  const context = {
    window: {
      api: {
        invoke: () => invoke()
      }
    },
    document: {
      getElementById: (id) => elements[id] || null
    }
  };
  vm.createContext(context);
  vm.runInContext(source, context);
  return { context: context.window.SettingsHistory, elements };
}

async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

test('WSL 日志源不可用时显示跳过提示而不是同步失败', async () => {
  const summary = {
    deepseek: { monthsFetched: 0, monthsFailed: [], earliestDate: '2026-04-17' },
    codex: { daysRebuilt: 20, earliestDate: '2026-10-26' },
    kimi: {
      skipped: true,
      reason: 'wsl-unavailable',
      wslDistros: ['Ubuntu-24.04'],
      incremental: { records: 3, passes: 2, bytesRead: 128, complete: true }
    },
    dsh: { daysRebuilt: 60, earliestDate: '2026-09-13' },
    warnings: [
      '在 WSL（Ubuntu-24.04）中未找到 Kimi 日志，对应程序可能未启动或已不再使用；已跳过该来源，现有 Kimi 历史已保留。'
    ]
  };
  const { context, elements } = loadSubmitHarness(() => Promise.resolve(summary));
  context.submitHistorySync();
  await flush();
  const result = elements.historySyncResult.textContent;
  assert.equal(elements.historySyncResult.hidden, false);
  assert.match(result, /Kimi:.*跳过/);
  assert.match(result, /WSL/);
  assert.match(result, /未找到/);
  assert.match(result, /^提示：/m);
  assert.doesNotMatch(result, /Kimi:重建/);
  assert.equal(elements.historySyncProgress.textContent, '');
  assert.equal(elements.historySyncBtn.disabled, false);
});

test('同步结果显示压缩日志和去重修正天数，并给出同步失败的诊断入口', async () => {
  const { context, elements } = loadSubmitHarness(async () => ({
    codex: { daysRebuilt: 12, compressedFiles: 3, reducedDays: 2 },
    dsh: { reason: 'failed', skipped: true }
  }));
  context.submitHistorySync();
  await flush();
  const text = elements.historySyncResult.textContent;
  assert.match(text, /Codex:重建 12 天.*3 个压缩日志.*2 天去重重算后用量下调/);
  assert.match(text, /DeepSeek Harness 同步失败.*诊断中心/);
});

test('本机日志重扫未完成时显示扫描未完成原因', async () => {
  const { context, elements } = loadSubmitHarness(() => Promise.reject(new Error(
    "Error invoking remote method 'sync:history': Error: Local log rescan incomplete for kimi"
  )));
  context.submitHistorySync();
  await flush();
  assert.equal(
    elements.historySyncProgress.textContent,
    '同步失败：本机日志扫描未在限定轮次内完成，请稍后重试。'
  );
  assert.equal(elements.historySyncBtn.disabled, false);
});

test('Codex 本机日志重建失败时显示具体原因', async () => {
  const { context, elements } = loadSubmitHarness(() => Promise.reject(new Error(
    "Error invoking remote method 'sync:history': Error: Codex usage migration failed"
  )));
  context.submitHistorySync();
  await flush();
  assert.equal(
    elements.historySyncProgress.textContent,
    '同步失败：Codex 本机日志读取失败，请稍后重试。'
  );
});

test('未知同步失败保留通用兜底提示', async () => {
  const { context, elements } = loadSubmitHarness(() => Promise.reject(new Error(
    "Error invoking remote method 'sync:history': Error: unexpected failure"
  )));
  context.submitHistorySync();
  await flush();
  assert.equal(elements.historySyncProgress.textContent, '同步失败,请稍后重试。');
});

test('同步结果区分费用失败月份和 Harness 推送，保存保留天数失败可以重试', async () => {
  let calls = 0;
  const { context, elements } = loadSubmitHarness(async () => {
    if (calls++) throw new Error('disk full');
    return {
      deepseek: { monthsFetched: 3, costMonthsFetched: 2, costMonthsFailed: ['2026-03'] },
      dsh: { skipped: true, reason: 'push' },
      retentionHint: { historyDays: 7, suggestedDays: 21, earliestDate: '2026-03-01' }
    };
  });
  context.submitHistorySync();
  await flush();
  assert.match(elements.historySyncResult.textContent, /费用已同步 2 个月，失败月份为 2026-03/);
  assert.match(elements.historySyncResult.textContent, /Harness 正在接收推送/);
  await elements.historySyncRetentionBtn.onclick();
  assert.equal(elements.historySyncRetentionBtn.disabled, false);
  assert.equal(elements.historySyncRetentionBtn.hidden, false);
  assert.match(elements.historySyncProgress.textContent, /保存失败/);
});
