'use strict';

const fs = require('node:fs/promises');
const { parseHeader, readSize } = require('./mkvsubs');
const CLUSTER = Buffer.from('1f43b675', 'hex');

// Some recorder MKVs never got their duration and index finalized. Use the
// last cluster time as a conservative estimate, not file size / bitrate.
// Require consecutive, structurally linked clusters to reject marker bytes
// inside compressed frames. The final cluster itself may be incomplete.
function tailDuration(buf, scale) {
  if (!(scale > 0)) return null;
  let next = -1, previous = -1, last = 0;
  for (let i = buf.indexOf(CLUSTER); i >= 0; i = buf.indexOf(CLUSTER, i + 4)) {
    const size = readSize(buf, i + 4);
    if (!Number.isSafeInteger(size?.value)) continue;
    const start = i + 4 + size.len;
    if (buf[start] !== 0xe7) continue; // Cluster Timestamp
    const width = readSize(buf, start + 1);
    if (!(width?.value >= 1 && width.value <= 6)) continue;
    const pos = start + 1 + width.len;
    if (pos + width.value > Math.min(buf.length, start + size.value)) continue;
    const time = buf.readUIntBE(pos, width.value) * scale / 1e9;
    if (i === next && time > previous && time - previous <= 30 && time <= 86400) last = time;
    next = start + size.value;
    previous = time;
    i = next - 4;
  }
  return last || null;
}

async function readTiming(file) {
  const handle = await fs.open(file, 'r');
  try {
    const head = Buffer.allocUnsafe(64 * 1024);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    const info = parseHeader(head.subarray(0, bytesRead));
    if (!info || info.notMkv || info.duration > 0) return null;
    const { size } = await handle.stat();
    const tail = Buffer.allocUnsafe(Math.min(size, 1024 * 1024));
    const read = await handle.read(tail, 0, tail.length, size - tail.length);
    return { duration: tailDuration(tail.subarray(0, read.bytesRead), info.scale) };
  } finally {
    await handle.close();
  }
}

function missingLocalTiming(vf) {
  if (!vf._local?.file || !/\.mkv$/i.test(vf.name)) return null;
  // A mount is keyed by path, size and mtime. Retain only the result, never
  // the buffers. A slow or unavailable share must not block normal playback.
  vf._localTiming ??= readTiming(vf._local.file).catch(() => null);
  return new Promise(resolve => {
    const timer = setTimeout(resolve, 350, null);
    vf._localTiming.then(result => { clearTimeout(timer); resolve(result); });
  });
}

module.exports = { missingLocalTiming, tailDuration };
