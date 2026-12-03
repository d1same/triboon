'use strict';
// ZIP parsing over a remote volume: read the end-of-central-directory from the tail, then the
// central directory, then each local header to find exact data offsets. Store entries are
// directly streamable; deflate entries are detected and tagged, not streamed (Phase 1).

const EOCD_SIG = 0x06054b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const CENTRAL_SIG = 0x02014b50;
const MAX_ZIP_CENTRAL_DIRECTORY = 128 * 1024 * 1024;
const MAX_ZIP_NAME_EXTRA_COMMENT = 1024 * 1024;
const MAX_ZIP_ENTRIES = 4096;
const LOCAL_HEADER_CONCURRENCY = 8;

function readUInt64LE(buf, off) {
  const n = Number(buf.readBigUInt64LE(off));
  if (!Number.isSafeInteger(n)) throw new Error('zip: 64-bit value exceeds safe integer range');
  return n;
}

function parseZip64Extra(extra, { needUsize, needCsize, needLocalOff }) {
  let q = 0;
  while (q + 4 <= extra.length) {
    const id = extra.readUInt16LE(q);
    const sz = extra.readUInt16LE(q + 2);
    q += 4;
    if (q + sz > extra.length) break;
    if (id === 0x0001) {
      let cur = q;
      const end = q + sz;
      const out = {};
      if (needUsize && cur + 8 <= end) { out.usize = readUInt64LE(extra, cur); cur += 8; }
      if (needCsize && cur + 8 <= end) { out.csize = readUInt64LE(extra, cur); cur += 8; }
      if (needLocalOff && cur + 8 <= end) { out.localOff = readUInt64LE(extra, cur); cur += 8; }
      return out;
    }
    q += sz;
  }
  return {};
}

async function parseZip(vol) {
  const tailLen = Math.min(vol.size, 66000); // EOCD + max comment
  const tail = await vol.readAt(vol.size - tailLen, tailLen);
  if (tail.length < 22) throw new Error('zip: truncated (no room for end-of-central-directory)');
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === EOCD_SIG) { eocd = i; break; }
  }
  if (eocd === -1) throw new Error('zip: end-of-central-directory not found');
  let cdSize = tail.readUInt32LE(eocd + 12);
  let cdOff = tail.readUInt32LE(eocd + 16);
  if ((cdSize === 0xffffffff || cdOff === 0xffffffff) && eocd >= 20 && tail.readUInt32LE(eocd - 20) === ZIP64_LOCATOR_SIG) {
    const z64Off = readUInt64LE(tail, eocd - 12);
    if (z64Off + 56 > vol.size) throw new Error('zip: zip64 end-of-central-directory outside volume');
    const z64 = await vol.readAt(z64Off, 56);
    if (z64.length < 56 || z64.readUInt32LE(0) !== ZIP64_EOCD_SIG) throw new Error('zip: bad zip64 end-of-central-directory');
    cdSize = readUInt64LE(z64, 40);
    cdOff = readUInt64LE(z64, 48);
  }
  if (cdSize > MAX_ZIP_CENTRAL_DIRECTORY) throw new Error('zip: central-directory too large');
  if (cdOff > vol.size || cdOff + cdSize > vol.size) throw new Error('zip: central-directory outside volume');

  const cd = await vol.readAt(cdOff, cdSize);
  if (cd.length < cdSize) throw new Error('zip: truncated central directory');
  const rawEntries = [];
  let p = 0;
  while (p + 46 <= cd.length && cd.readUInt32LE(p) === CENTRAL_SIG) {
    if (rawEntries.length >= MAX_ZIP_ENTRIES) throw new Error('zip: too many entries in central directory');
    const flags = cd.readUInt16LE(p + 8);
    const method = cd.readUInt16LE(p + 10);
    let csize = cd.readUInt32LE(p + 20);
    let usize = cd.readUInt32LE(p + 24);
    const nameLen = cd.readUInt16LE(p + 28);
    const extraLen = cd.readUInt16LE(p + 30);
    const commentLen = cd.readUInt16LE(p + 32);
    let localOff = cd.readUInt32LE(p + 42);
    const entryHeaderLen = 46 + nameLen + extraLen + commentLen;
    if (entryHeaderLen > MAX_ZIP_NAME_EXTRA_COMMENT || p + entryHeaderLen > cd.length) {
      throw new Error(`zip: truncated central entry at ${cdOff + p}`);
    }
    const name = cd.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    if (usize === 0xffffffff || csize === 0xffffffff || localOff === 0xffffffff) {
      const extra = cd.subarray(p + 46 + nameLen, p + 46 + nameLen + extraLen);
      const z64 = parseZip64Extra(extra, {
        needUsize: usize === 0xffffffff,
        needCsize: csize === 0xffffffff,
        needLocalOff: localOff === 0xffffffff,
      });
      if (z64.usize !== undefined) usize = z64.usize;
      if (z64.csize !== undefined) csize = z64.csize;
      if (z64.localOff !== undefined) localOff = z64.localOff;
    }
    if (localOff > vol.size || localOff + 30 > vol.size) throw new Error(`zip: local header outside volume at ${localOff}`);
    rawEntries.push({ name, flags, method, csize, usize, localOff });
    p += entryHeaderLen;
  }

  // Read local headers in small concurrent batches instead of serial N+1 round trips.
  const files = new Array(rawEntries.length);
  for (let start = 0; start < rawEntries.length; start += LOCAL_HEADER_CONCURRENCY) {
    const slice = rawEntries.slice(start, start + LOCAL_HEADER_CONCURRENCY);
    await Promise.all(slice.map(async (ent, idx) => {
      const local = await vol.readAt(ent.localOff, 30);
      if (local.length < 30) throw new Error(`zip: truncated local header at ${ent.localOff}`);
      if (local.readUInt32LE(0) !== 0x04034b50) throw new Error(`zip: bad local header at ${ent.localOff}`);
      const lNameLen = local.readUInt16LE(26);
      const lExtraLen = local.readUInt16LE(28);
      if (30 + lNameLen + lExtraLen > MAX_ZIP_NAME_EXTRA_COMMENT) throw new Error(`zip: local name/extra too large at ${ent.localOff}`);
      if (ent.localOff + 30 + lNameLen + lExtraLen + ent.csize > vol.size) throw new Error(`zip: file data outside volume at ${ent.localOff}`);
      files[start + idx] = {
        name: ent.name,
        size: ent.usize,
        method: ent.method === 0 ? 'store' : 'compressed',
        encrypted: !!(ent.flags & 0x0001),
        extents: [{ vol: 0, offset: ent.localOff + 30 + lNameLen + lExtraLen, length: ent.csize }],
      };
    }));
  }
  return { files };
}

module.exports = { parseZip };
