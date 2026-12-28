const test = require('node:test');
const assert = require('node:assert/strict');
const { createHistorySyncService } = require('../src/main/core/history-sync-service');
const { createHistorySyncStatus } = require('../src/main/core/history-sync-status');
const { createHistoryChecks } = require('../src/main/core/diagnostics/checks/history');
const { createDiagnostics } = require('../src/main/core/diagnostics');
const { createDiagnosticsController } = require('../src/main/core/diagnostics/controller');
const { createCodexUsageRuntime } = require('../src/main/providers/codex/runtime');
const { sanitizeSettings } = require('../src/main/core/settings-security');

function fixture() {
  const data = {};
  const store = { get: k => data[k], set: (k, v) => { data[k] = v; } };
  const historySyncStatus = createHistorySyncStatus(store);
  const checks = createHistoryChecks({ historySyncStatus });
  const run = id => checks.find(check => check.id === 'history.' + id).run();
  return { data, store, historySyncStatus, run };
}

test('手动同步失败独立于成功轮询，重启保留覆盖计数，再次成功后清除', async () => {
  const { data, store, historySyncStatus, run } = fixture();
  const runtime = createCodexUsageRuntime({
    store,
    rebuildCodexUsage: async () => {
      throw Object.assign(new Error('private-message'), {
        code: 'LOCAL_LOG_SOURCE_INCOMPLETE',
        coverage: { missingDays: 7, missingFiles: 2, shortenedFiles: 'private-path', path: 'private-path' }
      });
    }
  });
  const provider = { readLocalLog() {} };
  const deps = { store, historySyncStatus, codexUsageRuntime: runtime,
    registry: { get: id => id === 'codex' ? provider : null },
    scheduler: { pollAll: async () => {}, getSnapshot: () => [{ id: 'codex', lastError: null }] } };
  const sync = createHistorySyncService(deps);
  assert.equal(run('codex').status, 'skipped');
  const summary = await sync();
  assert.match(summary.warnings[0], /7 天缺少日志.*2 个日志文件缺失/);
  assert.equal(run('codex').status, 'fail');
  assert.equal(run('codex').errorCode, 'LOCAL_LOG_SOURCE_INCOMPLETE');
  assert.doesNotMatch(JSON.stringify([summary, data]), /private-/);
  assert.equal(sanitizeSettings(data).historySyncStatus, undefined);
  const restarted = createHistoryChecks({ historySyncStatus: createHistorySyncStatus(store) });
  assert.deepEqual(restarted.find(c => c.id === 'history.codex').run(), run('codex'));
  runtime.rebuild = async () => ({ daysRebuilt: 3 });
  await sync();
  assert.equal(run('codex').status, 'pass');
  assert.equal(run('codex').metadata.missingDays, undefined);
});

test('部分重建、费用失败和 WSL 降级均能定位到平台，主动推送与未登录不误报', () => {
  const { data, historySyncStatus, run } = fixture();
  historySyncStatus.record({
    codex: { daysRebuilt: 12, compressedFiles: 3, reducedDays: 2 },
    kimi: { skipped: true, reason: 'wsl-unavailable', wslDistros: ['private-name'], incremental: { deferredFiles: 4 } },
    deepseek: { monthsFailed: ['private-month'], costMonthsFailed: ['a', 'b'] },
    dsh: { skipped: true, reason: 'push' }
  });
  assert.match(run('codex').summary, /2 天去重重算后用量下调/);
  assert.equal(run('codex').metadata.compressedFiles, 3);
  assert.equal(run('codex').status, 'pass');
  assert.equal(run('kimi').errorCode, 'WSL_LOG_ROOT_UNAVAILABLE');
  assert.match(run('kimi').summary, /4.*WSL/);
  assert.equal(run('deepseek').metadata.usageMonthsFailed, 1);
  assert.equal(run('deepseek').metadata.costMonthsFailed, 2);
  assert.equal(run('dsh').status, 'skipped');
  assert.doesNotMatch(JSON.stringify(data), /private-/);
  historySyncStatus.record({
    deepseek: { skipped: true, reason: 'not-logged-in' },
    kimi: { skipped: true, reason: 'wsl-unavailable', incrementalError: 'private-path' },
    dsh: { skipped: true, reason: 'failed', errorCode: 'EACCES' }
  });
  assert.equal(run('deepseek').status, 'skipped');
  assert.equal(run('kimi').errorCode, 'LOCAL_LOG_INCREMENTAL_FAILED');
  assert.equal(run('dsh').errorCode, 'EACCES');
  assert.doesNotMatch(JSON.stringify(data), /private-/);
});

test('Kimi 迁移后部分文件变短时继续增量读取可用会话，诊断显示暂缓文件数', async () => {
  const { data, store, historySyncStatus, run } = fixture();
  data['localLogMigrations.kimiTotalIncludesCached'] = true;
  data['localLogCursors.kimi'] = { old: { offset: 800, relocated: true } };
  let increments = 0;
  const kimi = {
    async readLocalLog(ctx, opts) {
      if (opts?.retainAll) {
        ctx.store.set('localLogCursors.kimi', { old: { offset: 20 } });
        return { complete: true, records: [] };
      }
      increments++;
      return { complete: true, records: [{}], deferredFiles: 1 };
    }
  };
  const sync = createHistorySyncService({ store, historySyncStatus, registry: { get: id => id === 'kimi' ? kimi : null } });
  const summary = await sync();
  assert.equal(summary.kimi.incremental.records, 1);
  assert.equal(increments, 1);
  assert.equal(data['localLogCursors.kimi'].old.offset, 800);
  assert.equal(run('kimi').errorCode, 'LOCAL_LOG_PARTIAL');
  assert.equal(run('kimi').metadata.deferredFiles, 1);
  const diagnostics = createDiagnostics({ scheduler: { getSnapshot: () => [
    { id: 'kimi', lastError: null, localLogStatus: { state: 'ready', deferredFiles: 1 } }
  ] } });
  assert.equal(diagnostics.checks.find(c => c.id === 'scheduler.kimi').run().errorCode, 'KIMI_LOGS_DEFERRED');
});

test('Codex 启动重建失败和提交后的补扫失败可见，恢复后不残留错误', async () => {
  const { store } = fixture();
  let fail = true;
  const runtime = createCodexUsageRuntime({
    store, rebuildCodexUsage: async () => {
      if (fail) throw Object.assign(new Error('private'), { code: 'EIO' });
      return { daysRebuilt: 2 };
    },
    incrementalScan: async () => { throw Object.assign(new Error('private'), { code: 'EIO' }); }
  });
  const check = createHistoryChecks({ codexUsageRuntime: runtime }).find(c => c.id === 'history.codex');
  await runtime.startMigration();
  assert.equal(check.run().errorCode, 'EIO');
  fail = false;
  const result = await runtime.rebuild();
  assert.equal(result.catchUpErrorCode, 'EIO');
  assert.equal(runtime.getStatus().lastErrorCode, null);
  assert.equal(check.run().errorCode, 'CODEX_CATCH_UP_FAILED');
  await runtime.runIncremental(() => ({ complete: true }));
  assert.equal(check.run().status, 'skipped');
});

test('同步后自动更新已打开的诊断窗口和报告，且不再次访问远程服务', async () => {
  const { store, historySyncStatus } = fixture();
  const events = [];
  let remoteCalls = 0;
  let report;
  const checks = createHistoryChecks({ historySyncStatus });
  checks.push({ id: 'other.probe', phase: 'remote', group: 'Other', title: 'Other', guideId: 'app-runtime',
    run() { remoteCalls++; return { status: 'pass' }; } });
  const diagnostics = createDiagnosticsController({ checks, clipboard: { writeText: value => { report = value; } } });
  const sender = { id: 1, send: (_, event) => events.push(event.check) };
  const { runId } = diagnostics.start(sender);
  await new Promise(resolve => setImmediate(resolve));
  const codex = () => events.filter(c => c.id === 'history.codex').at(-1);
  assert.equal(codex().status, 'skipped');
  const sync = createHistorySyncService({ store, historySyncStatus, diagnostics,
    registry: { get: id => id === 'codex' ? { readLocalLog() {} } : null },
    codexUsageRuntime: { rebuild: async () => {
      throw Object.assign(new Error(), { code: 'LOCAL_LOG_SOURCE_INCOMPLETE', coverage: { missingDays: 7 } });
    } }
  });
  await sync();
  assert.equal(codex().errorCode, 'LOCAL_LOG_SOURCE_INCOMPLETE');
  assert.equal(remoteCalls, 1);
  assert.equal((await diagnostics.copy(sender, runId)).ok, true);
  assert.match(report, /7 天缺少日志/);
  diagnostics.dispose(sender.id);
  const count = events.length;
  await sync();
  assert.equal(events.length, count);
});
