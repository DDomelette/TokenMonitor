const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../src/renderer/js/settings-window.js'), 'utf8');

function harness(flush) {
  const elements = Object.fromEntries(['settingsCloseBtn', 'settingsDoneBtn', 'resetBtn', 'settingsBody']
    .map((id) => [id, new EventTarget()]));
  const events = { confirmations: 0, resets: 0, errors: [] };
  const context = {
    document: {
      getElementById: (id) => elements[id] || null,
      querySelectorAll: () => [],
      querySelector: () => null
    },
    window: {
      confirm() { events.confirmations++; return true; },
      api: { send(channel) { if (channel === 'settings:reset') events.resets++; } }
    },
    settingsUpdateQueue: { flush },
    showSaveError(message) { events.errors.push(message); },
    requestSettingsClose() {},
    getNested() {},
    buildSessionSection: () => '',
    buildPanel: () => '',
    syncProxyControls() {},
    mcpConnection: { load() {} },
    ingestConnection: { load() {} },
    updateSessionSection() {},
    applyInitialTheme() {}
  };
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('  function bindWindowEvents()'), source.indexOf('  function closeAllSelects()')), context);
  vm.runInContext(source.slice(source.indexOf('  function renderAll(settings)'), source.indexOf("  window.api.on('settings:loaded'")), context);
  return { context, elements, events };
}

function flushEvents() {
  return new Promise((resolve) => setImmediate(resolve));
}

test('settings rerenders do not multiply the reset confirmation or reset operation', async () => {
  const { context, elements, events } = harness(() => Promise.resolve());
  for (let i = 0; i < 3; i++) context.renderAll({});
  elements.resetBtn.dispatchEvent(new Event('click'));
  await flushEvents();
  assert.equal(events.confirmations, 1);
  assert.equal(events.resets, 1);
  assert.equal(elements.resetBtn.disabled, false);
});

test('reset waits for all pending writes before sending the reset operation', async () => {
  let finishFlush;
  const flushed = new Promise((resolve) => { finishFlush = resolve; });
  const { elements, events } = harness(() => flushed);
  elements.resetBtn.dispatchEvent(new Event('click'));
  await flushEvents();
  assert.equal(events.resets, 0);
  assert.equal(elements.resetBtn.disabled, true);
  finishFlush();
  await flushEvents();
  assert.equal(events.resets, 1);
  assert.equal(elements.resetBtn.disabled, false);
});

test('a failed pending write prevents reset and leaves a visible error', async () => {
  const { elements, events } = harness(() => Promise.reject(new Error('write failed')));
  elements.resetBtn.dispatchEvent(new Event('click'));
  await flushEvents();
  assert.equal(events.resets, 0);
  assert.equal(elements.resetBtn.disabled, false);
  assert.equal(events.errors.at(-1), '设置保存失败，请重试后再重置。');
});
