const fs = require('node:fs');
const zlib = require('node:zlib');
const { pipeline } = require('node:stream/promises');
const { DEFAULT_MAX_LOGICAL_LINE_BYTES, incrementDiagnostic } = require('../../core/locallog');

const COMPRESSED_MATCH = /rollout-.*\.jsonl\.zst$/i;

// 返回 null 表示帧头尚未读完。帧头完整时也可能没有声明原始长度（RFC 8878 §3.1.1.1）。
function readFrameHeader(bytes) {
  if (bytes.length < 5) return null;
  if (bytes.readUInt32LE(0) !== 0xfd2fb528) throw new Error('Invalid Zstandard frame');
  const flags = bytes[4];
  if (flags & 8) throw new Error('Reserved Zstandard frame header bit');
  const single = (flags & 32) !== 0;
  const offset = (single ? 5 : 6) + [0, 1, 2, 4][flags & 3];
  const width = [single ? 1 : 0, 2, 4, 8][flags >> 6];
  if (bytes.length < offset + width) return null;
  let size = null;
  if (width === 8) size = Number(bytes.readBigUInt64LE(offset));
  else if (width) size = bytes.readUIntLE(offset, width) + (width === 2 ? 256 : 0);
  return { bytes: offset + width, checksumBytes: flags & 4 ? 4 : 0, size };
}

// Node 解码器可能在截断处正常结束。沿压缩流检查每一帧的块边界和末块标记，
// 仅拼接跨读取边界的帧头或块头，实际解码和校验和验证由 zlib 完成。
function createFrameValidator() {
  let header = null;
  let partial = Buffer.alloc(0);
  let frames = 0;
  let declared = 0;
  let remaining = 0;
  let last = false;
  function check(chunk) {
    const data = partial.length ? Buffer.concat([partial, chunk]) : chunk;
    let pos = 0;
    while (pos < data.length) {
      if (!header) {
        header = readFrameHeader(data.subarray(pos));
        if (!header) break;
        pos += header.bytes;
        if (header.size === null) declared = null;
        else if (declared !== null) declared += header.size;
      }
      if (!remaining) {
        if (pos + 3 > data.length) break;
        const block = data.readUIntLE(pos, 3);
        pos += 3;
        const type = (block >> 1) & 3;
        if (type === 3) throw new Error('Reserved Zstandard block type');
        // RFC 8878 §3.1.1.2 中 RLE 块只存储一个字节。
        remaining = type === 1 ? 1 : block >> 3;
        last = !!(block & 1);
        if (last) remaining += header.checksumBytes;
      }
      const consumed = Math.min(data.length - pos, remaining);
      pos += consumed;
      remaining -= consumed;
      if (last && !remaining) {
        frames++;
        header = null;
      }
    }
    partial = data.subarray(pos);
  }
  function finish(decodedBytes) {
    if (!frames || header || partial.length || (declared !== null && declared !== decodedBytes)) {
      throw new Error('Incomplete Zstandard frame');
    }
  }
  return { check, finish };
}

// 压缩归档只在完整重建时顺序读取一次。保留解压后的换行位置和文件头，
// 会话重新变回 JSONL 时可直接用同一个 UUID 游标续读。全程不落盘。
async function readCompressedRollout(candidate, { headLimit, hash, diagnostics, onLine }) {
  if (typeof zlib.createZstdDecompress !== 'function') {
    throw Object.assign(new Error('Zstandard unavailable'), { code: 'CODEX_ZSTD_UNAVAILABLE' });
  }
  const cursor = { offset: 0, size: 0, mtimeMs: candidate.mtimeMs, lastEventFingerprint: null };
  const head = Buffer.alloc(headLimit);
  const limit = DEFAULT_MAX_LOGICAL_LINE_BYTES;
  const frame = createFrameValidator();
  let pending = Buffer.alloc(0);
  let discard = false;
  try {
    const input = fs.createReadStream(candidate.filePath);
    await pipeline(input, async function* validate(chunks) {
      for await (const chunk of chunks) {
        frame.check(chunk);
        yield chunk;
      }
    }, zlib.createZstdDecompress({ chunkSize: 65536 }), async chunks => {
      for await (const chunk of chunks) {
        if (cursor.size < headLimit) chunk.copy(head, cursor.size, 0, headLimit - cursor.size);
        let start = 0;
        while (start < chunk.length) {
          const end = chunk.indexOf(10, start);
          const part = chunk.subarray(start, end < 0 ? chunk.length : end);
          if (!discard && pending.length + part.length > limit) {
            incrementDiagnostic(diagnostics, 'oversizedLine');
            discard = true;
            pending = Buffer.alloc(0);
          }
          if (!discard) pending = pending.length ? Buffer.concat([pending, part]) : part;
          if (end < 0) break;
          cursor.offset = cursor.size + end + 1;
          if (!discard && pending.length) onLine(pending.toString('utf8'), cursor);
          pending = Buffer.alloc(0);
          discard = false;
          start = end + 1;
        }
        cursor.size += chunk.length;
      }
    });
    frame.finish(cursor.size);
  } catch (error) {
    if (['EACCES', 'EPERM', 'ENOENT', 'EIO'].includes(error.code)) throw error;
    throw Object.assign(new Error('Invalid compressed rollout'), { code: 'CODEX_ZSTD_INVALID' });
  }
  if (pending.length || discard) incrementDiagnostic(diagnostics, 'truncatedTail');
  cursor.headBytes = Math.min(cursor.size, headLimit);
  cursor.headFingerprint = cursor.headBytes ? hash(head.subarray(0, cursor.headBytes)) : null;
  return cursor;
}

module.exports = { COMPRESSED_MATCH, readCompressedRollout, readFrameHeader, createFrameValidator };
