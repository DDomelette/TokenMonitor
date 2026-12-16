const test = require('node:test');
const assert = require('node:assert/strict');
const {
  HIDDEN_SETTLE_MS,
  REVEAL_SETTLE_MS,
  createBackdropTransitionManager
} = require('../src/main/core/backdrop-transition.js');

function harness() {
  let now = 0;
  let sequence = 0;
  const tasks = [];
  const events = [];
  const manager = createBackdropTransitionManager({
    setTimeout(fn, delay) {
      const task = { id: ++sequence, at: now + delay, fn, cancelled: false };
      tasks.push(task);
      return task.id;
    },
    clearTimeout(id) {
      const task = tasks.find((candidate) => candidate.id === id);
      if (task) task.cancelled = true;
    }
  });
  const win = {
    visible: false,
    focused: false,
    destroyed: false,
    isVisible() { return this.visible; },
    isFocused() { return this.focused; },
    isDestroyed() { return this.destroyed; },
    hide() { this.visible = false; events.push('hide'); },
    show() { this.visible = true; events.push('show'); },
    showInactive() { this.visible = true; events.push('showInactive'); }
  };
  function advance(ms) {
    const target = now + ms;
    while (true) {
      const next = tasks
        .filter((task) => !task.cancelled && !task.done && task.at <= target)
        .sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!next) break;
      next.done = true;
      now = next.at;
      next.fn();
    }
    now = target;
  }
  return { manager, win, events, advance, tasks };
}

test('visible transition waits for hidden composition before applying native material', () => {
  const h = harness();
  h.manager.apply(h.win, 'solid', () => h.events.push('apply:solid'));
  h.win.visible = true;
  h.win.focused = true;

  h.manager.apply(h.win, 'acrylic-light', () => h.events.push('apply:acrylic'));
  assert.deepEqual(h.events, ['apply:solid', 'hide']);
  h.advance(HIDDEN_SETTLE_MS - 1);
  assert.deepEqual(h.events, ['apply:solid', 'hide']);
  h.advance(1);
  assert.deepEqual(h.events, ['apply:solid', 'hide', 'apply:acrylic']);
  h.advance(REVEAL_SETTLE_MS - 1);
  assert.equal(h.win.visible, false);
  h.advance(1);
  assert.deepEqual(h.events, ['apply:solid', 'hide', 'apply:acrylic', 'show']);
});

test('duplicate theme notifications do not restart a pending transition', () => {
  const h = harness();
  h.manager.apply(h.win, 'solid', () => {});
  h.win.visible = true;
  const apply = () => h.events.push('apply:acrylic');
  h.manager.apply(h.win, 'acrylic-dark', apply);
  const taskCount = h.tasks.length;
  h.manager.apply(h.win, 'acrylic-dark', apply);
  assert.equal(h.tasks.length, taskCount);
  h.advance(HIDDEN_SETTLE_MS + REVEAL_SETTLE_MS);
  assert.deepEqual(h.events, ['hide', 'apply:acrylic', 'showInactive']);
});

test('a newer theme cancels stale native application and stale reveal', () => {
  const h = harness();
  h.manager.apply(h.win, 'solid', () => {});
  h.win.visible = true;
  h.manager.apply(h.win, 'acrylic-light', () => h.events.push('apply:light'));
  h.advance(HIDDEN_SETTLE_MS);
  h.manager.apply(h.win, 'acrylic-dark', () => h.events.push('apply:dark'));
  h.advance(HIDDEN_SETTLE_MS + REVEAL_SETTLE_MS);
  assert.deepEqual(h.events, ['hide', 'apply:light', 'hide', 'apply:dark', 'showInactive']);
});

test('switching back while hidden still restores the original theme and visibility', () => {
  const h = harness();
  h.manager.apply(h.win, 'solid', () => {});
  h.win.visible = true;
  h.manager.apply(h.win, 'acrylic-light', () => h.events.push('apply:acrylic'));
  h.manager.apply(h.win, 'solid', () => h.events.push('apply:solid'));
  assert.equal(h.win.visible, false);
  h.advance(HIDDEN_SETTLE_MS + REVEAL_SETTLE_MS);
  assert.deepEqual(h.events, ['hide', 'apply:solid', 'showInactive']);
  assert.equal(h.win.visible, true);
});

test('new or intentionally hidden windows apply immediately without being shown', () => {
  const h = harness();
  h.manager.apply(h.win, 'acrylic-light', () => h.events.push('apply:acrylic'));
  assert.deepEqual(h.events, ['apply:acrylic']);
  assert.equal(h.win.visible, false);
  assert.equal(h.tasks.length, 0);
});

test('main and settings windows keep independent transition state', () => {
  const h = harness();
  const settings = Object.create(h.win);
  settings.visible = false;
  settings.focused = true;
  settings.events = [];
  settings.hide = function () { this.visible = false; h.events.push('settings:hide'); };
  settings.show = function () { this.visible = true; h.events.push('settings:show'); };
  settings.showInactive = function () { this.visible = true; h.events.push('settings:showInactive'); };
  h.manager.apply(h.win, 'solid', () => {});
  h.manager.apply(settings, 'solid', () => {});
  h.win.visible = true;
  settings.visible = true;
  h.manager.apply(h.win, 'acrylic-light', () => h.events.push('main:apply'));
  h.manager.apply(settings, 'acrylic-light', () => h.events.push('settings:apply'));
  h.advance(HIDDEN_SETTLE_MS + REVEAL_SETTLE_MS);
  assert.deepEqual(h.events, [
    'hide', 'settings:hide',
    'main:apply', 'settings:apply',
    'showInactive', 'settings:show'
  ]);
});
