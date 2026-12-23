const { snapshotReader } = require('../../../core/log-state');
// ingest 业务入口。所有写操作(分类/记账/注册表/source 状态)在同一 commitExclusive 内完成。
const { IngestError, normalizeBatchEnvelope, mapBatchRows, computeBodyHash } = require('./validate');
const { commitDshPushRecords } = require('../push-store');
const {
  REGISTRY_KEY, DEFAULT_BATCH_TTL_MS, classifyBatch, pruneRegistry
} = require('./registry');

const SOURCES_KEY = 'ingest.dsh.sources';

function readStore(store, key) {
  return (store && typeof store.get === 'function') ? store.get(key) : undefined;
}

function normalizeSources(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function readBatchTtlMs(store) {
  const days = Number(readStore(store, 'ingest.dsh.batchTtlDays'));
  return Number.isFinite(days) && days > 0 ? days * 24 * 60 * 60 * 1000 : DEFAULT_BATCH_TTL_MS;
}

function markSourceActive(sources, sourceId, rootId, nowMs, hasBatch) {
  const next = JSON.parse(JSON.stringify(sources));
  const prev = next[sourceId] || {};
  next[sourceId] = {
    rootId,
    lastIngestAt: nowMs,
    ...(hasBatch
      ? { ingestStartedAt: prev.ingestStartedAt || nowMs }
      : { ingestStartedAt: prev.ingestStartedAt || null })
  };
  return next;
}

function createIngestApply(options = {}) {
  const store = options.store;
  const commitExclusive = options.commitExclusive || ((fn) => fn());
  const now = options.now || Date.now;
  const onAccepted = options.onAccepted || (() => {});
  const onRejected = options.onRejected || (() => {});

  function commitSingle(view, key, value) {
    if (view.commit) view.commit({ [key]: value });
    else view.set(key, value);
  }

  return {
    async handle(body) {
      const nowMs = now();
      const env = normalizeBatchEnvelope(body);
      // 在同一写队列内读取最新来源表，避免排队期间其他客户端的心跳被覆盖。
      const nextSources = view => markSourceActive(
        normalizeSources(readStore(view, SOURCES_KEY)),
        env.sourceId, env.rootId, nowMs, !env.heartbeat
      );

      if (env.heartbeat) {
        await commitExclusive(() => {
          const view = snapshotReader(store);
          commitSingle(view, SOURCES_KEY, nextSources(view));
        });
        return { ok: true, heartbeat: true };
      }

      const diagnostics = {};
      const records = mapBatchRows(env.rows, diagnostics, nowMs);
      const bodyHash = computeBodyHash(env.rows);

      const outcome = await commitExclusive(() => {
        const view = snapshotReader(store);
        const registry = normalizeSources(readStore(view, REGISTRY_KEY));
        const classified = classifyBatch(registry, {
          sourceId: env.sourceId,
          batchId: env.batchId,
          rowCount: records.length,
          bodyHash
        }, nowMs, readBatchTtlMs(view));

        if (classified.status === 'conflict') {
          onRejected({ sourceId: env.sourceId, code: 'batch-conflict' });
          throw new IngestError(409, 'batch-conflict', 'batchId was already used with different rows');
        }
        if (classified.status === 'full') {
          onRejected({ sourceId: env.sourceId, code: 'registry-full' });
          throw new IngestError(503, 'registry-full', 'batch registry capacity exhausted');
        }
        if (classified.status === 'duplicate') {
          commitSingle(view, SOURCES_KEY, nextSources(view));
          return { accepted: 0, duplicates: records.length, changed: false };
        }
        commitDshPushRecords(view, records, {
          diagnostics,
          nowMs,
          rootId: env.rootId,
          extraWrites: {
            [REGISTRY_KEY]: classified.registry,
            [SOURCES_KEY]: nextSources(view)
          }
        });
        return { accepted: records.length, duplicates: 0, changed: true };
      });

      onAccepted({
        sourceId: env.sourceId,
        accepted: outcome.accepted,
        duplicates: outcome.duplicates,
        records,
        changed: outcome.changed
      });
      return { ok: true, accepted: outcome.accepted, duplicates: outcome.duplicates };
    },

    pruneStoredRegistry() {
      if (!store) return;
      const view = snapshotReader(store);
      const registry = normalizeSources(readStore(view, REGISTRY_KEY));
      const result = pruneRegistry(registry, now(), readBatchTtlMs(view));
      if (result.pruned) commitSingle(view, REGISTRY_KEY, result.registry);
    }
  };
}

module.exports = { createIngestApply, SOURCES_KEY };
