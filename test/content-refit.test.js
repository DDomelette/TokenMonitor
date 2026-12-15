const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

async function signature(provider) {
  const moduleUrl = pathToFileURL(path.resolve(__dirname, '../renderer/src/grid/content-signature.js')).href;
  const { quotaContentSignature } = await import(moduleUrl);
  return quotaContentSignature(provider);
}

function provider() {
  return {
    id: 'codex', displayName: 'Codex', authStatus: 'ok', quotaFetchedAt: 100,
    quota: { planName: 'Pro', windows: [{ kind: 'weekly', remaining: 50, limit: 100, resetsAt: null }] }
  };
}

test('quota polling timestamps alone do not invalidate grid measurements', async () => {
  const before = provider();
  const after = { ...provider(), quotaFetchedAt: 200, lastPollAt: 300 };
  assert.equal(await signature(before), await signature(after));
  assert.notEqual(await signature({ ...before, authStatus: 'expired' }), await signature({ ...after, authStatus: 'expired' }));
});

test('visible quota content still invalidates grid measurements', async () => {
  const before = provider();
  const changed = provider();
  changed.quota.windows[0].remaining = 25;
  assert.notEqual(await signature(before), await signature(changed));
});

test('background loading transitions do not invalidate fee or heatmap measurements', () => {
  const runtime = fs.readFileSync(path.resolve(__dirname, '../renderer/src/grid/widget-runtime.jsx'), 'utf8');
  const feeHook = runtime.slice(runtime.indexOf('function useDeepSeekDashboard'), runtime.indexOf('function FeeWidget'));
  assert.match(feeHook, /\[dashboard, query\.error, onContentChange\]/);
  assert.doesNotMatch(feeHook, /query\.loading/);

  const heatmap = fs.readFileSync(path.resolve(__dirname, '../renderer/src/components/TokenHeatmap.jsx'), 'utf8');
  assert.match(heatmap, /const initialLoading = query\.loading && !query\.hasValue/);
  assert.match(heatmap, /\[data, query\.error, initialLoading, mode, selProvider, onContentChange\]/);
  assert.match(heatmap, /\{initialLoading \? <div className="embed-empty"/);
});
