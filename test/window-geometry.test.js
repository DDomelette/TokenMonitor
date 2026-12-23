const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createWindowGeometry, fitBounds } = require('../src/main/core/window-geometry');

const primary = { scaleFactor: 1.5, workArea: { x: 0, y: 0, width: 1280, height: 680 } };
const left = { scaleFactor: 1, workArea: { x: -1920, y: -200, width: 1920, height: 1040 } };

test('preserves a valid negative position and clamps large windows using DIP once', () => {
  const bounds = { x: -1510, y: -160, width: 460, height: 600 };
  assert.deepEqual(fitBounds(bounds, [primary, left]), bounds);
  assert.deepEqual(fitBounds({ ...bounds, width: 1800, height: 970 }, [primary]),
    { x: 0, y: 0, width: 1280, height: 680 });
  assert.deepEqual(fitBounds({ width: 520, height: 850 }, [primary]), { width: 520, height: 680 });
  assert.deepEqual(fitBounds(bounds, []), bounds);
});

test('monitor removal restores only live windows and unsubscribes at shutdown', () => {
  const screen = new EventEmitter();
  screen.getAllDisplays = () => [primary];
  let bounds = { x: -1050, y: 100, width: 520, height: 600 };
  const win = {
    isDestroyed: () => false, isMaximized: () => false, isFullScreen: () => false,
    getBounds: () => bounds, setBounds: value => { bounds = value; }
  };
  const geometry = createWindowGeometry({
    screen, store: { get: () => bounds }, getMainWindow: () => win, getEdgeDock: () => null
  });
  const off = geometry.watchDisplays();
  assert.equal(screen.listenerCount('display-removed'), 1);
  assert.deepEqual(geometry.getWinBounds(), { x: 0, y: 80, width: 520, height: 600 });
  geometry.recoverWindow();
  assert.deepEqual(bounds, { x: 0, y: 80, width: 520, height: 600 });
  assert.deepEqual(geometry.normalizeMainBounds({ edge: 'nw', width: 420, height: 520 }),
    { x: 100, y: 160, width: 420, height: 520 });
  off();
  assert.equal(screen.listenerCount('display-removed'), 0);
  assert.equal(screen.listenerCount('display-metrics-changed'), 0);
});

test('a collapsed mini window remembers its expanded position without changing full bounds', () => {
  const expandedBounds = { x: 0, y: 100, width: 195, height: 156 };
  const writes = [];
  const geometry = createWindowGeometry({
    store: { set: (...args) => writes.push(args) },
    getMainWindow: () => ({ isDestroyed: () => false, getBounds: () => ({ ...expandedBounds, x: -192 }) }),
    getEdgeDock: () => ({ getDockMeta: () => ({ expandedBounds }) }),
    getMiniMode: () => ({ isActive: () => true, getSize: () => expandedBounds })
  });
  geometry.persistMainWindowBounds();
  assert.deepEqual(writes, [['window.miniBounds', expandedBounds]]);
});

test('dragging reads no settings per frame and only writes changed bounds once', () => {
  let reads = 0;
  const writes = [];
  const initial = { x: 14, y: 32, width: 420, height: 600 };
  const next = { ...initial, x: 240 };
  const geometry = createWindowGeometry({
    screen: { getAllDisplays: () => [primary] },
    store: { get() { reads++; return initial; }, set: patch => writes.push(patch) },
    getMainWindow: () => ({ isDestroyed: () => false, getBounds: () => next }),
    getEdgeDock: () => null, getMiniMode: () => null
  });
  geometry.getWinBounds();
  for (let i = 0; i < 30; i++) geometry.persistMainWindowBounds();
  assert.equal(reads, 1);
  assert.deepEqual(writes, [{ 'window.x': 240, 'window.y': 32, 'window.width': 420, 'window.height': 600 }]);
});
