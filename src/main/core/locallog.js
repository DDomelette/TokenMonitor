// localLog 通道核心:异步增量文件扫描 + 按日聚合(纯函数可测)。
const fs = require('fs');
const path = require('path');
const { localDayStr, localTzSec } = require('./beijing-calendar');

const fsp = fs.promises;
const MIN_TIMESTAMP_MS = Date.UTC(2000, 0, 1);
const MAX_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000;
const DEFAULT_SCAN_CHUNK_BYTES = 64 * 1024;
const DEFAULT_SCAN_BUDGET_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_LOGICAL_LINE_BYTES = 256 * 1024;

function incrementDiagnostic(diagnostics, key) {
  if (!diagnostics || typeof diagnostics !== 'object') return;
  diagnostics[key] = (Number(diagnostics[key]) || 0) + 1;
}

function evaluationTimeMs(value) {
  const now = Number(value);
  return Number.isFinite(now) ? now : Date.now();
}

function normalizeTimestampMs(value, nowMs) {
  const ts = Number(value);
  const now = evaluationTimeMs(nowMs);
  if (!Number.isFinite(ts) || !Number.isInteger(ts)) return null;
  if (ts < MIN_TIMESTAMP_MS || ts > now + MAX_FUTURE_SKEW_MS) return null;
  return ts;
}

function positiveInteger(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}

function defaultYieldToLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function pathExists(targetPath, canAccessPath) {
  // null 表示主动跳过,不能作为文件已删除的证据。
  if (canAccessPath && !(await canAccessPath(targetPath))) return null;
  try {
    await fsp.access(targetPath);
    return true;
  } catch (_) {
    return false;
  }
}

async function walkFiles(root, match, canAccessPath) {
  const out = [];

  async function walk(dir) {
    if (canAccessPath && !(await canAccessPath(dir))) return;
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (_) {
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      match.lastIndex = 0;
      if (match.test(entry.name)) out.push(full);
    }
  }

  if (root) await walk(root);
  return out;
}

// 通用候选扫描原语:接收按序排列的候选快照 [{ identity, filePath, cursor }],
// 通过注入的回调获取/提交游标,只在每个完整换行之后提交游标,累计 bytesRead,
// 并按 Task 1 的规则返回 complete。解析失败时只提交失败行之前的完整换行边界。
// onRecord({ record, cursor, identity, records }) 决定发出/跳过并返回下一游标元数据;
// 当 size/head 证明文件被替换时调用 resetCursor(cursor, stat, headInfo) 生成从头读取的游标。
async function scanCandidateBatch({
  candidates,
  parseLine,
  onRecord,
  resetCursor,
  setCursor,
  isReplaced,
  computeHead,
  openCandidate,
  canAccessPath,
  getCursor,
  validateCursor,
  preserveOffsets,
  diagnostics,
  nowMs,
  chunkBytes,
  maxBytesPerScan,
  maxLineBytes,
  yieldToLoop
}) {
  const records = [];
  const evaluationNowMs = evaluationTimeMs(nowMs);
  const readChunkBytes = positiveInteger(chunkBytes, DEFAULT_SCAN_CHUNK_BYTES);
  const maximumLineBytes = positiveInteger(maxLineBytes, DEFAULT_MAX_LOGICAL_LINE_BYTES);
  let remainingBudget = positiveInteger(maxBytesPerScan, DEFAULT_SCAN_BUDGET_BYTES);
  const yieldBlock = typeof yieldToLoop === 'function' ? yieldToLoop : defaultYieldToLoop;
  let complete = true;
  let bytesRead = 0;
  let shortenedFiles = 0;

  for (const candidate of candidates || []) {
    if (remainingBudget <= 0) {
      complete = false;
      break;
    }

    const identity = candidate.identity;
    let cursor = getCursor ? await getCursor(candidate) : candidate.cursor;
    if (!cursor) cursor = { offset: 0, mtimeMs: 0 };

    let stat;
    if (canAccessPath && !(await canAccessPath(candidate.filePath))) {
      complete = false;
      continue;
    }
    try {
      stat = candidate.stat || await fsp.stat(candidate.filePath);
    } catch (_) {
      continue;
    }

    // 单个迁移中的文件可以暂缓，其余会话仍在同一批中提交。
    if (validateCursor && validateCursor(cursor, stat, identity) === false) continue;
    // 同步后的轮询仍在原账本上追加。短文件可能只是旧文件的前半段，
    // 从零重读会把已入账的行再加一遍。等文件恢复，其余文件正常采集。
    if (preserveOffsets && stat.size < (candidate.previousOffset ?? cursor.offset)) {
      shortenedFiles++;
      continue;
    }
    let replaced;
    if (isReplaced) {
      replaced = await isReplaced(candidate, cursor, stat);
    } else {
      const legacyOffset = Number(cursor.offset) || 0;
      replaced = stat.size < legacyOffset
        || (cursor.mtimeMs && stat.mtimeMs < cursor.mtimeMs);
    }

    let workingCursor = cursor;
    if (replaced) {
      const headInfo = computeHead ? await computeHead(candidate, stat) : null;
      workingCursor = await resetCursor(cursor, stat, headInfo);
      // A replacement starts a new logical stream even when the prior file ended
      // while an oversized line was being discarded.
      delete workingCursor.discardingOversizedLine;
    }

    const offset = Number(workingCursor.offset) || 0;
    if (stat.size <= offset) {
      workingCursor.mtimeMs = stat.mtimeMs;
      await setCursor(candidate, workingCursor);
      continue;
    }

    let committedOffset = offset;
    let readPosition = offset;
    let pending = Buffer.alloc(0);
    let discardingOversizedLine = workingCursor.discardingOversizedLine === true;
    let handle = null;
    let failure = null;

    try {
      if (canAccessPath && !(await canAccessPath(candidate.filePath))) {
        complete = false;
        continue;
      }
      handle = openCandidate
        ? await openCandidate(candidate)
        : await fsp.open(candidate.filePath, 'r');
      if (!handle) continue;

      while (readPosition < stat.size) {
        if (remainingBudget <= 0 && (pending.length === 0 || discardingOversizedLine)) break;

        const finishingStartedLine = !discardingOversizedLine && remainingBudget <= 0;
        const fileRemaining = stat.size - readPosition;
        const budgetAllowance = finishingStartedLine
          ? readChunkBytes
          : remainingBudget;
        let readSize = Math.min(readChunkBytes, fileRemaining, budgetAllowance);
        if (!discardingOversizedLine) {
          // Read at most one byte beyond the logical-line ceiling. This preserves
          // the ordinary "finish a started line" budget exception without ever
          // accumulating an unbounded unterminated line.
          const bytesUntilLimitDecision = maximumLineBytes - pending.length + 1;
          readSize = Math.min(readSize, Math.max(1, bytesUntilLimitDecision));
        }
        if (readSize <= 0) break;

        const buffer = Buffer.alloc(readSize);
        const chunkStartOffset = readPosition;
        const result = await handle.read(buffer, 0, readSize, readPosition);
        if (!result.bytesRead) break;

        const chunk = buffer.subarray(0, result.bytesRead);
        readPosition += result.bytesRead;
        bytesRead += result.bytesRead;
        remainingBudget = Math.max(0, remainingBudget - result.bytesRead);

        if (discardingOversizedLine) {
          const newlineIndex = chunk.indexOf(0x0a);
          if (newlineIndex < 0) {
            // During discard, offset is deliberately a physical read position,
            // not a newline boundary. No discarded content is retained.
            workingCursor.offset = readPosition;
            workingCursor.mtimeMs = stat.mtimeMs;
            workingCursor.discardingOversizedLine = true;
            await setCursor(candidate, workingCursor);
            await yieldBlock();
            continue;
          }

          committedOffset = chunkStartOffset + newlineIndex + 1;
          workingCursor.offset = committedOffset;
          workingCursor.mtimeMs = stat.mtimeMs;
          delete workingCursor.discardingOversizedLine;
          discardingOversizedLine = false;
          pending = Buffer.from(chunk.subarray(newlineIndex + 1));
        } else {
          pending = pending.length
            ? Buffer.concat([pending, chunk])
            : Buffer.from(chunk);
        }

        let lineStart = 0;
        let completedLines = 0;
        while (true) {
          const newlineIndex = pending.indexOf(0x0a, lineStart);
          if (newlineIndex < 0) break;

          let record = null;
          if (newlineIndex - lineStart > maximumLineBytes) {
            incrementDiagnostic(diagnostics, 'oversizedLine');
          } else {
            const line = pending.subarray(lineStart, newlineIndex).toString('utf8');
            if (line) {
              record = parseLine(line, diagnostics, evaluationNowMs);
            }
          }

          committedOffset += newlineIndex + 1 - lineStart;
          lineStart = newlineIndex + 1;
          completedLines += 1;

          workingCursor.offset = committedOffset;
          workingCursor.mtimeMs = stat.mtimeMs;
          workingCursor = await onRecord({
            record,
            cursor: workingCursor,
            identity,
            records
          });

          if (finishingStartedLine) break;
        }

        if (lineStart > 0) {
          pending = Buffer.from(pending.subarray(lineStart));
        }
        if (pending.length > maximumLineBytes) {
          incrementDiagnostic(diagnostics, 'oversizedLine');
          pending = Buffer.alloc(0);
          discardingOversizedLine = true;
          workingCursor.offset = readPosition;
          workingCursor.mtimeMs = stat.mtimeMs;
          workingCursor.discardingOversizedLine = true;
        }
        await setCursor(candidate, workingCursor);

        await yieldBlock();
        if (finishingStartedLine && completedLines > 0) {
          // 完成已开始的行后,丢弃的尾块若仍含完整换行,说明还有未提交的完整行,
          // 本轮必须标记未完成,避免全量重建在 readPosition 已到 EOF 时误判完成。
          if (pending.length > 0 && pending.indexOf(0x0a) >= 0) complete = false;
          pending = Buffer.alloc(0);
          break;
        }
        if (remainingBudget <= 0 && pending.length === 0) break;
      }

      // 到达 EOF 后仍未提交的字节只能是缺少换行的尾行,不算未完成;
      // 其余情况(预算耗尽仍剩可读字节)标记本轮未完成。
      if (readPosition < stat.size) {
        complete = false;
      } else if (!discardingOversizedLine && pending.length > 0) {
        // EOF 处存在无换行残留字节 = 截断尾行(崩溃/写中断产物,已被丢弃,补齐后重读)。
        // 计数一次诊断,便于观测数据完整性;每个受影响文件每轮至多一次。
        incrementDiagnostic(diagnostics, 'truncatedTail');
      }
    } catch (error) {
      failure = error;
    } finally {
      if (handle) {
        try {
          await handle.close();
        } catch (closeError) {
          if (!failure) failure = closeError;
        }
      }
    }

    await setCursor(candidate, workingCursor);
    if (failure) throw failure;
  }

  return { records, complete, bytesRead, ...(shortenedFiles ? { shortenedFiles } : {}) };
}

// 兼容包装:单目录路径游标扫描(Kimi 与旧版 Codex 行为)。
async function scanFileBatch({
  root,
  canAccessPath,
  match,
  cursorStore,
  cursorKey,
  prioritizeRecent = false,
  initialSizes,
  acceptUsage,
  onUsage,
  pendingCursors,
  validateCursor,
  preserveOffsets,
  providerId,
  parseLine,
  diagnostics,
  nowMs,
  chunkBytes,
  maxBytesPerScan,
  maxLineBytes,
  yieldToLoop
}) {
  if (!root || !(await pathExists(root, canAccessPath))) {
    return { records: [], complete: true, bytesRead: 0 };
  }

  const cursors = pendingCursors || cursorStore.get(cursorKey) || {};
  const files = await walkFiles(root, match, canAccessPath);
  const candidates = files.map((filePath) => ({
    identity: filePath,
    filePath: filePath,
    cursor: cursors[filePath] || { offset: 0, mtimeMs: 0 }
  }));

  if (prioritizeRecent || initialSizes) {
    // 追赶开始时记录各文件的末尾，后续以完整行的结束位置区分历史与新请求。
    for (const item of candidates) {
      if (canAccessPath && !(await canAccessPath(item.filePath))) continue;
      try {
        item.stat = await fsp.stat(item.filePath);
        if (initialSizes) initialSizes.set(item.filePath, item.stat.size);
      } catch (_) { /* 扫描时再试 */ }
    }
    if (prioritizeRecent) candidates.sort((a, b) => (b.stat?.mtimeMs || 0) - (a.stat?.mtimeMs || 0));
  }

  let result;
  try {
    result = await scanCandidateBatch({
      candidates,
      canAccessPath,
      validateCursor,
      preserveOffsets,
      parseLine,
      onRecord({ record, cursor, identity, records }) {
        if (record) {
          const usageTotal = Number(record.usageTotal);
          const duplicate = Number.isFinite(usageTotal)
            && Number.isFinite(Number(cursor.lastUsageTotal))
            && usageTotal === Number(cursor.lastUsageTotal);
          if (!duplicate && (!acceptUsage || acceptUsage(record, cursor))) {
            records.push(Object.assign({ provider: providerId }, record));
            if (onUsage) onUsage(record, identity, cursor);
          }
          if (Number.isFinite(usageTotal)) cursor.lastUsageTotal = usageTotal;
        }
        return cursor;
      },
      resetCursor(cursor, stat) {
        return { offset: 0, mtimeMs: stat.mtimeMs };
      },
      setCursor(candidate, cursor) {
        cursors[candidate.identity] = cursor;
      },
      diagnostics,
      nowMs,
      chunkBytes,
      maxBytesPerScan,
      maxLineBytes,
      yieldToLoop
    });
  } catch (error) {
    if (!pendingCursors) cursorStore.set(cursorKey, cursors);
    throw error;
  }

  // 暂时下线或迁移中的来源不能丢弃已读位置。调用方在成功重建后替换旧游标。
  if (pendingCursors) return { ...result, fileCount: files.length };
  for (const cursorPath of Object.keys(cursors)) {
    // 多个根共享游标表,只清理当前根,不能顺带访问其它(可能已停止的 WSL)根。
    const relative = path.relative(root, cursorPath);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) continue;
    if (await pathExists(cursorPath, canAccessPath) === false) delete cursors[cursorPath];
  }
  cursorStore.set(cursorKey, cursors);
  return result;
}

// 兼容包装:现有单目录调用方在本任务期间仍取 records 数组。
async function scanFiles(options) {
  return (await scanFileBatch(options)).records;
}

function rollupDaily(records, diagnostics, nowMs) {
  const out = {};
  const evaluationNowMs = evaluationTimeMs(nowMs);
  (records || []).forEach((rec) => {
    const ts = normalizeTimestampMs(rec && rec.ts, evaluationNowMs);
    if (ts === null) {
      incrementDiagnostic(diagnostics, 'invalidTimestamp');
      return;
    }
    const day = localDayStr(ts);
    const key = rec.provider + ':' + day;
    const entry = out[key] || { input: 0, cached: 0, output: 0, total: 0 };
    const usage = rec.usage || {};
    entry.input += Number(usage.input) || 0;
    entry.cached += Number(usage.cached) || 0;
    entry.output += Number(usage.output) || 0;
    entry.total += Number(usage.total) || (Number(usage.input) || 0) + (Number(usage.output) || 0);
    out[key] = entry;
  });
  return out;
}

module.exports = {
  scanCandidateBatch,
  scanFileBatch,
  scanFiles,
  rollupDaily,
  localDayStr,
  localTzSec,
  walkFiles,
  normalizeTimestampMs,
  incrementDiagnostic,
  MIN_TIMESTAMP_MS,
  MAX_FUTURE_SKEW_MS,
  DEFAULT_SCAN_CHUNK_BYTES,
  DEFAULT_SCAN_BUDGET_BYTES,
  DEFAULT_MAX_LOGICAL_LINE_BYTES
};
