const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const main = fs.readFileSync(path.join(root, 'src/main/index.js'), 'utf8');
const titleBar = fs.readFileSync(path.join(root, 'renderer/src/components/TitleBar.jsx'), 'utf8');
const stylesCss = require('./helpers/renderer-source.cjs').styles();
const apiJs = fs.readFileSync(path.join(root, 'renderer/src/api.js'), 'utf8');
const preload = fs.readFileSync(path.join(root, 'src/preload/preload.js'), 'utf8');

test('renderer api wraps get:providers / get:dashboard / get:heatmap and providers:changed', () => {
  assert.match(apiJs, /get:providers/);
  assert.match(apiJs, /get:dashboard/);
  assert.match(apiJs, /get:heatmap/);
  assert.match(apiJs, /providers:changed/);
});

test('main window uses native resizing without a renderer overlay', () => {
  assert.match(main, /resizable:\s*true/);
  assert.doesNotMatch(stylesCss, /\.resize-layer|\.resize-handle/);
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'renderer/src/App.jsx'), 'utf8'), /ResizeHandles/);
});

test('styles.css has no square-corner rules for drag resize', () => {
  assert.doesNotMatch(stylesCss, /html\.is-window-resizing/);
});

test('TitleBar wires refresh / settings / minimize buttons to their IPC channels', () => {
  assert.match(titleBar, /await refreshDashboard\(\)/);
  assert.match(apiJs, /invoke\('refresh:dashboard'\)/);
  assert.match(titleBar, /open:settings/);
  assert.match(titleBar, /window:minimize/);
});

test('preload exposes get:heatmap for the heatmap api', () => {
  assert.match(preload, /'get:heatmap'/);
});

test('Dashboard imports every policy symbol its grid change handler uses', () => {
  const dashboard = fs.readFileSync(path.join(root, 'renderer/src/grid/layout-snapshot.js'), 'utf8');
  // onChange 持久化路径依赖 validateLayout,缺失会在拖动网格时抛 ReferenceError
  assert.match(dashboard, /validateLayout\(bp,/);
  assert.match(dashboard, /import \{[\s\S]*?validateLayout[\s\S]*?\} from '\.\/policy\.js'/);
});
