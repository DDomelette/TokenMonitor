const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../src/renderer/js/settings-window.js'), 'utf8');

test('ordinary settings broadcasts synchronize controls without rebuilding the panel', () => {
  const checkbox = { dataset: { key: 'window.alwaysOnTop' }, type: 'checkbox', checked: false };
  const appliedThemes = [];
  let renders = 0;
  const definitions = [{ key: 'window.alwaysOnTop', type: 'toggle' }];
  const context = {
    definitions,
    currentSettings: { window: { alwaysOnTop: false } },
    document: {
      querySelectorAll(selector) {
        if (selector === 'input[data-key]') return [checkbox];
        return [];
      },
      getElementById() { return null; }
    },
    getNested: (object, key) => key.split('.').reduce((value, part) => value && value[part], object),
    proxyModeFromValue: (value) => value === 'system' ? 'system' : value ? 'custom' : 'direct',
    renderAll() { renders += 1; },
    updateSessionSection() {},
    applyInitialTheme(settings) { appliedThemes.push(settings); },
    syncMiniOrder() {}
  };
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('  function renderStructureSignature'), source.indexOf('  // 结构确实变化时才重建')), context);
  vm.runInContext(source.slice(source.indexOf('  function syncSettings'), source.indexOf('  function bindSpecialInputGuards')), context);
  const next = { window: { alwaysOnTop: true } };
  context.syncSettings(next);
  assert.equal(renders, 0);
  assert.equal(checkbox.checked, true);
  assert.equal(context.currentSettings, next);
  assert.deepEqual(appliedThemes, [next]);
});

test('structural rebuild restores dirty inputs, pending controls and scroll position', () => {
  const body = { scrollTop: 160 };
  const onclick = () => {};
  const input = {
    value: 'sk-uncommitted', placeholder: '输入新的 API Key', disabled: true,
    textContent: '', hidden: false, style: { color: '' }, dataset: { dirty: 'true' }, onclick: null
  };
  const historyButton = {
    value: undefined, placeholder: undefined, disabled: true,
    textContent: '同步中…', hidden: false, style: { color: '' }, dataset: {}, onclick
  };
  const elements = { deepseekApiKeyInput: input, historySyncBtn: historyButton };
  let renders = 0;
  const context = {
    definitions: [{ key: 'window.advanced', type: 'toggle', visibleWhen: { key: 'window.advanced', equals: true } }],
    currentSettings: { window: { advanced: false } },
    document: {
      querySelector(selector) { return selector === '.settings-body' ? body : null; },
      querySelectorAll() { return []; },
      getElementById(id) { return elements[id] || null; }
    },
    getNested: (object, key) => key.split('.').reduce((value, part) => value && value[part], object),
    renderAll(settings) {
      renders += 1;
      context.currentSettings = settings;
      input.value = '';
      input.disabled = false;
      delete input.dataset.dirty;
      historyButton.disabled = false;
      historyButton.textContent = '同步历史数据';
      historyButton.onclick = null;
      body.scrollTop = 0;
    },
    restoreTransientState: null,
    updateSessionSection() {},
    applyInitialTheme() {}
  };
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('  function renderStructureSignature'), source.indexOf('  function bindSpecialInputGuards')), context);
  context.syncSettings({ window: { advanced: true } });
  assert.equal(renders, 1);
  assert.equal(input.value, 'sk-uncommitted');
  assert.equal(input.disabled, true);
  assert.equal(input.dataset.dirty, 'true');
  assert.equal(historyButton.disabled, true);
  assert.equal(historyButton.textContent, '同步中…');
  assert.equal(historyButton.onclick, onclick);
  assert.equal(body.scrollTop, 160);
});

test('mini row synchronization reuses nodes and updates both move buttons', () => {
  const nodes = ['deepseek', 'codex', 'kimi'].map((pid) => ({
    dataset: { pid },
    buttons: [-1, 1].map((dir) => ({ dataset: { dir: String(dir) }, disabled: false })),
    querySelectorAll() { return this.buttons; }
  }));
  const appended = [];
  const list = {
    querySelectorAll() { return nodes; },
    appendChild(node) { appended.push(node.dataset.pid); }
  };
  const context = {
    parseMiniRowOrder: (value) => String(value).split(','),
    document: { querySelectorAll() { return []; } }
  };
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('  function syncMiniOrder'), source.indexOf('  function syncControls')), context);
  context.syncMiniOrder(list, 'kimi,deepseek,codex');
  assert.deepEqual(appended, ['kimi', 'deepseek', 'codex']);
  assert.equal(nodes[2].buttons[0].disabled, true);
  assert.equal(nodes[2].buttons[1].disabled, false);
  assert.equal(nodes[0].buttons[1].disabled, false);
  assert.equal(nodes[1].buttons[1].disabled, true);
});

test('settings startup accepts a live broadcast before the slow initial response', async () => {
  let resolveInitial;
  const listeners = new Map();
  let received;
  const context = {
    window: {
      api: {
        on(channel, listener) { listeners.set(channel, listener); },
        invoke(channel) {
          assert.equal(channel, 'get:settings');
          return new Promise((resolve) => { resolveInitial = resolve; });
        }
      }
    },
    renderAll(settings) { context.currentSettings = settings; received = settings; },
    syncSettings(settings) { context.currentSettings = settings; received = settings; },
    bindWindowEvents() {},
    showSaveError() {}
  };
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('  var currentSettings = null;'), source.indexOf('  function renderStructureSignature')), context);
  vm.runInContext(source.slice(source.indexOf('  function receiveSettings'), source.indexOf("  window.api.on('session:changed'")), context);
  const live = { window: { darkMode: 'dark' } };
  listeners.get('settings:loaded')(live);
  resolveInitial({ window: { darkMode: 'light' } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(received, live);
});

test('ordinary broadcasts have no direct full-render path and reset flushes writes first', () => {
  const listener = source.match(/window\.api\.on\('settings:loaded', function \(settings\) \{([\s\S]*?)\}\);/);
  assert.ok(listener);
  assert.doesNotMatch(listener[1], /renderAll/);
  assert.match(listener[1], /settingsRevision \+= 1/);
  const reset = source.match(/getElementById\('resetBtn'\)\.addEventListener\('click', function \(\) \{([\s\S]*?)\}\);/);
  assert.ok(reset);
  assert.ok(reset[1].indexOf('settingsUpdateQueue.flush()') < reset[1].indexOf("window.api.send('settings:reset')"));
  assert.match(reset[1], /\.catch\(function \(\)/);
});
