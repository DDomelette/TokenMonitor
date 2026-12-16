const test = require('node:test');
const assert = require('node:assert/strict');
const { createBackdropMaterialController } = require('../src/main/core/backdrop-material.js');

function harness(options = {}) {
  const calls = [];
  const win = {
    isDestroyed: () => false,
    setBackgroundMaterial(value) { calls.push(['material', value]); }
  };
  const controller = createBackdropMaterialController({
    applyAccent(target, { argb }) {
      calls.push(['enable', target, argb]);
      return options.accentResult === undefined ? true : options.accentResult;
    },
    clearAccent(target) {
      calls.push(['disable', target]);
      return options.clearResult === undefined ? true : options.clearResult;
    },
    tintForTheme(theme) { return `tint:${theme}`; }
  });
  return { controller, win, calls };
}

test('ordinary themes never reset backgroundMaterial before an official fallback was used', () => {
  const h = harness();
  h.controller.apply(h.win, 'light', false);
  h.controller.apply(h.win, 'dark', false);
  assert.deepEqual(h.calls, []);
  assert.equal(h.controller.hasAccent(h.win), false);
});

test('ordinary to acrylic round trips use Accent without resetting DWM backdrop type', () => {
  const h = harness();
  h.controller.apply(h.win, 'light', false);
  h.controller.apply(h.win, 'acrylic-light', true);
  h.controller.apply(h.win, 'dark', false);
  h.controller.apply(h.win, 'acrylic-dark', true);

  assert.deepEqual(h.calls, [
    ['enable', h.win, 'tint:acrylic-light'],
    ['disable', h.win],
    ['enable', h.win, 'tint:acrylic-dark']
  ]);
  assert.equal(h.controller.hasAccent(h.win), true);
});

test('an Accent failure falls back to official material and cleans it for a solid theme', () => {
  const h = harness({ accentResult: false });
  h.controller.apply(h.win, 'acrylic-light', true);
  h.controller.apply(h.win, 'light', false);
  assert.deepEqual(h.calls, [
    ['enable', h.win, 'tint:acrylic-light'],
    ['material', 'acrylic'],
    ['material', 'none']
  ]);
  assert.equal(h.controller.hasAccent(h.win), false);
});

test('a window reset from official material keeps using the reliable fallback later', () => {
  const h = harness({ accentResult: false });
  h.controller.apply(h.win, 'acrylic-light', true);
  h.controller.apply(h.win, 'light', false);
  h.controller.apply(h.win, 'acrylic-dark', true);
  h.controller.apply(h.win, 'acrylic-light', true);

  assert.deepEqual(h.calls, [
    ['enable', h.win, 'tint:acrylic-light'],
    ['material', 'acrylic'],
    ['material', 'none'],
    ['material', 'acrylic'],
    ['material', 'acrylic']
  ]);
});

test('a failed tint update clears the old Accent before enabling official material', () => {
  let shouldEnable = true;
  const calls = [];
  const win = {
    isDestroyed: () => false,
    setBackgroundMaterial(value) { calls.push(['material', value]); }
  };
  const controller = createBackdropMaterialController({
    applyAccent(target, { argb }) {
      calls.push(['enable', argb]);
      return shouldEnable;
    },
    clearAccent() { calls.push(['disable']); return true; },
    tintForTheme(theme) { return theme; }
  });
  controller.apply(win, 'acrylic-light', true);
  shouldEnable = false;
  controller.apply(win, 'acrylic-dark', true);
  assert.deepEqual(calls, [
    ['enable', 'acrylic-light'],
    ['enable', 'acrylic-dark'],
    ['disable'],
    ['material', 'acrylic']
  ]);
  assert.equal(controller.hasAccent(win), false);
});
