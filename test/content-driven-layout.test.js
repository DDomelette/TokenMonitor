const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const dashboard = require('./helpers/renderer-source.cjs').dashboard();
const styles = require('./helpers/renderer-source.cjs').styles();
const frame = fs.readFileSync(path.join(root, 'renderer/src/components/UsageChartFrame.jsx'), 'utf8');

test('intrinsic content stays at natural height instead of being flex-clipped', () => {
  assert.match(
    styles,
    /\.component-intrinsic-content\s*\{[^}]*flex:\s*none;[^}]*min-width:\s*0;/s
  );
  assert.match(
    styles,
    /\.component-intrinsic-content\s*>\s*\.widget-query-wrap\s*\{[^}]*flex:\s*none;/s
  );
  assert.match(dashboard, /component-intrinsic-content/);
});

test('charts combine a natural chrome with a flexible body and registered minimum', () => {
  assert.ok(frame.indexOf('className="usage-chart-chrome"') < frame.indexOf('className="usage-chart-body"'));
  assert.match(styles, /\.usage-chart-chrome\s*\{[^}]*flex:\s*none;/s);
  assert.match(styles, /\.usage-chart-body\s*\{[^}]*min-height:\s*var\(--component-min-body-height, 0px\)/s);
  assert.match(dashboard, /'--component-min-body-height': component\.minBodyHeight/);
  assert.match(dashboard, /chartHeight\(root\) \+ verticalPadding\(content\)/);
  assert.match(dashboard, /chrome\.getBoundingClientRect\(\)\.height \+ minimum/);
});

test('content observers invalidate only the affected component and retain same-frame settling', () => {
  assert.match(dashboard, /const contentObserver = new ResizeObserver/);
  assert.match(dashboard, /changed\.forEach\(\(id\) => refitContent\(id\)\)/);
  assert.match(dashboard, /const ids = fitAll \? null : new Set\(dirtyIds\)/);
  assert.match(dashboard, /settleGridItemHeights\(/);
  assert.match(dashboard, /if \(editingRef\.current && !force\) return/);
});

test('drop and edit exit perform deliberate one-shot fitting without drag-time updates', () => {
  assert.match(dashboard, /runFit\(new Set\(\[id\]\), true\)/);
  assert.match(dashboard, /fitItemAfterResize\(node\.id, node\.heightMode !== 'manual'\)/);
  assert.match(dashboard, /fitRef\.current\(null, \{ immediate: true \}\)/);
  const editingEffect = dashboard.slice(
    dashboard.indexOf('  useLayoutEffect(() => {', dashboard.indexOf('// 编辑模式:')),
    dashboard.indexOf('  const onWidgetContentChange')
  );
  assert.match(editingEffect, /useLayoutEffect/);
  assert.match(editingEffect, /immediate: true/);
});

test('persistence reads user dimensions rather than runtime-expanded node dimensions', () => {
  const persist = fs.readFileSync(path.join(root, 'renderer/src/grid/layout-snapshot.js'), 'utf8');
  assert.match(dashboard, /snapshotLayout\(\{/);
  assert.match(persist, /const userSize = node && node\.userSize/);
  assert.match(persist, /w: userSize \? userSize\.w : item\.w/);
  assert.match(persist, /h: userSize \? userSize\.h : item\.h/);
  assert.match(persist, /savedItem\.heightMode = 'manual'/);
  assert.doesNotMatch(persist, /preset/);
});

test('manual heights stay clipped until the user explicitly restores automatic fitting', () => {
  assert.match(dashboard, /node\.heightMode === 'manual'\) return/);
  assert.match(dashboard, /node\.heightMode = heightModeAfterResize\(start, node\)/);
  assert.match(dashboard, /const restoreAutoHeight = \(event\) =>/);
  assert.match(dashboard, /node\.heightMode = 'auto'/);
  assert.match(dashboard, /fitItemAfterResize\(node\.id, true\)/);
  assert.match(dashboard, /component\.resizeMinSize \|\| component\.minSize/);
  assert.match(dashboard, /双击恢复内容自动适配/);
});
