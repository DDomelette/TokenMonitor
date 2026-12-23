const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const quotaCard = fs.readFileSync(path.join(root, 'renderer/src/components/QuotaCard.jsx'), 'utf8');
const styles = require('./helpers/renderer-source.cjs').styles();
const compactStart = styles.indexOf('@container (max-height: 249px)');
const compactStyles = compactStart >= 0 ? styles.slice(compactStart) : '';

const countDrivenClass = /windows\.length >= 3 \? 'quota-card quota-card--compact' : 'quota-card'/;

test('three windows without a banner opt into compact quota layout', () => {
  assert.ok(compactStart >= 0, 'low-height container query should exist');
  assert.match(quotaCard, countDrivenClass);
  assert.match(compactStyles, /\.quota-card--compact \.quota-window \{/);
});

test('a stale banner cannot make two windows enter three-window compact layout', () => {
  assert.match(quotaCard, countDrivenClass);
  assert.doesNotMatch(styles, /\.quota-card:has\(\.quota-window:nth-of-type\(4\)\)/);
});

test('low-height compact layout keeps the decoration in a reserved safe area', () => {
  assert.match(
    compactStyles,
    /\.quota-card--compact \.quota-bar \{[^}]*margin: 26px 0 0;/s
  );
  const runner = compactStyles.match(
    /:root\[data-theme='shen-chan'\] \.quota-card--compact \.shen-runner \{([^}]+)\}/
  );
  assert.ok(runner, 'compact theme should size the runner instead of removing it');
  assert.match(runner[1], /bottom: 6px;/);
  assert.match(runner[1], /width: 24px;/);
  assert.doesNotMatch(runner[1], /display:\s*none/);
});
