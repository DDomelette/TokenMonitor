const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.resolve(__dirname, '..');
const miniView = fs.readFileSync(path.join(root, 'renderer/src/components/MiniView.jsx'), 'utf8');
const settingsDefinitions = fs.readFileSync(path.join(root, 'src/renderer/js/settings-definitions.js'), 'utf8');
const settingsWindow = fs.readFileSync(path.join(root, 'src/renderer/js/settings-window.js'), 'utf8');
const registry = require('../src/renderer/js/layout/component-registry.js');
const { PROVIDER_IDS, parseRowOrder } = require('../src/shared/mini-row-order');

test('mini view rows are orderable via window.miniRowOrder with four known providers', () => {
  assert.deepEqual(PROVIDER_IDS, ['deepseek', 'codex', 'kimi', 'dsh']);
  assert.match(miniView, /globalThis.MiniRowOrder/);
  assert.match(miniView, /window\.miniRowOrder|miniRowOrder/);
  // 未知项丢弃、缺失项补尾的归一逻辑必须存在
  assert.match(miniView, /parseRowOrder/);
});

test('row normalization removes duplicates and unknown ids without mutating the input', () => {
  const input = [' kimi ', 'unknown', 'kimi', 'deepseek'];
  assert.deepEqual(parseRowOrder(input), ['kimi', 'deepseek', 'codex', 'dsh']);
  assert.deepEqual(input, [' kimi ', 'unknown', 'kimi', 'deepseek']);
  assert.deepEqual(parseRowOrder('dsh,codex,dsh'), ['dsh', 'codex', 'deepseek', 'kimi']);
  assert.deepEqual(parseRowOrder(null), PROVIDER_IDS);
});

test('mini view shows DeepSeek balance and dsh today cost on separate amount rings', () => {
  assert.match(miniView, /RING_FULL_YUAN = 100/);
  assert.match(miniView, /frac: amountFrac\(amount\)/);
  assert.match(miniView, /dshQuery\.value\.stats\.cost\.todayCost/);
  assert.match(miniView, /deepseek: amountVisual\('deepseek', balanceTotal, '余额'\)/);
  assert.match(miniView, /dsh: amountVisual\('dsh', dshTodayCost, '今日费用'\)/);
  // 金额环与额度环都复用 QuotaRing，仅数据准备方式不同
  assert.match(miniView, /import QuotaRing from '\.\/QuotaRing\.jsx'/);
  assert.match(miniView, /segments=\{\[\{ key: pid, label, frac: amountFrac\(amount\) \}\]\}/);
});

test('settings expose the mini row order editor bound to window.miniRowOrder', () => {
  const context = { window: { ComponentRegistry: registry } };
  vm.runInNewContext(settingsDefinitions, context, { filename: 'settings-definitions.js' });
  const definitions = Array.from(context.window.SettingsDefinitions);
  const def = definitions.find((item) => item.key === 'window.miniRowOrder');
  assert.ok(def);
  assert.equal(def.type, 'miniRowOrder');
  assert.equal(def.default, 'deepseek,codex,kimi,dsh');
  // 设置窗口渲染该类型并绑定上移/下移保存
  assert.match(settingsWindow, /case 'miniRowOrder'/);
  assert.match(settingsWindow, /mini-order-btn/);
  assert.match(settingsWindow, /currentOrder\.join\(','\)/);
  assert.match(settingsWindow, /syncMiniOrder\(list, currentOrder\)/);
});

test('shared mini ring tracks use registered gray tracks in light and Shen themes', () => {
  const palette = fs.readFileSync(path.join(root, 'src/shared/palette.css'), 'utf8');
  const quotaRing = fs.readFileSync(path.join(root, 'renderer/src/components/QuotaRing.jsx'), 'utf8');

  assert.match(quotaRing, /TRACK_COLOR = 'var\(--mini-ring-track, var\(--border\)\)'/);
  assert.doesNotMatch(miniView, /innerColor|INNER_R|KIMI_INNER_COLOR|PROVIDER_META\[pid\]\.color|meta\.color/);
  assert.match(miniView, /providerColor\(pid\)/);
  assert.match(palette, /--mini-ring-track:\s*#CBD5E1;/i);
  assert.match(palette, /:root\[data-theme\$='dark'\]\s*\{[^}]*--mini-ring-track:\s*#4B5563;/i);
  const shen = palette.match(/:root\[data-theme='shen-chan'\]\s*\{([^}]+)\}/);
  assert.ok(shen);
  assert.doesNotMatch(shen[1], /--mini-ring-track\s*:/, '小深酱继承浅色中性灰轨道，不使用水蓝色');
});
