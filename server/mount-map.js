'use strict';
// Saved RAR/ZIP map for one NZB body. The next Play skips the header walk.
// The key is a hash of the NZB text. The password is never stored here.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function mapKey(nzbXml) {
  return crypto.createHash('sha256').update(String(nzbXml || '')).digest('hex');
}

// What the saved map was chosen FOR (E2-2). One season-pack NZB holds many episodes, and the map
// records the one inner file that was picked. Same validity rule as mountIdentity in
// pipeline.js: an episode needs integer s >= 0 and integer e > 0. Null = a plain request.
function mapScope(opts = {}) {
  const we = opts && opts.wantedEpisode;
  const s = Number(we && we.s), e = Number(we && we.e);
  const ep = Number.isInteger(s) && s >= 0 && Number.isInteger(e) && e > 0 ? `s${s}e${e}` : null;
  return { ep, audiobook: !!(opts && opts.audiobook) };
}

// A plain request keeps exactly mapKey(nzbXml), so every saved movie map stays valid. An episode
// or audiobook request gets its own key; old records (no scope) are never found for those.
function scopedMapKey(nzbXml, opts = {}) {
  const { ep, audiobook } = mapScope(opts);
  if (!ep && !audiobook) return mapKey(nzbXml);
  return crypto.createHash('sha256')
    .update(String(nzbXml || '')).update(`\u0000|${ep || '-'}|a${audiobook ? 1 : 0}`)
    .digest('hex');
}

const MAX_MEM_MAPS = 128;
const MAX_DISK_MAPS = 512;
const MAX_DISK_BYTES = 64 * 1024 * 1024;

class MountMapStore {
  constructor(dir, maxMem = MAX_MEM_MAPS, { maxFiles = MAX_DISK_MAPS, maxBytes = MAX_DISK_BYTES } = {}) {
    this.dir = dir;
    this.maxMem = Math.max(8, Number(maxMem) || MAX_MEM_MAPS);
    this.maxFiles = Math.max(16, Number(maxFiles) || MAX_DISK_MAPS);
    this.maxBytes = Math.max(1024 * 1024, Number(maxBytes) || MAX_DISK_BYTES);
    this.mem = new Map();
    this._tmpSeq = 0;
    this._pruning = false;
  }

  _remember(key, val) {
    if (this.mem.has(key)) this.mem.delete(key);
    this.mem.set(key, val);
    while (this.mem.size > this.maxMem) {
      const oldest = this.mem.keys().next().value;
      if (oldest === undefined) break;
      this.mem.delete(oldest);
    }
  }

  keyFor(nzbXml) {
    return mapKey(nzbXml);
  }

  async getAsync(nzbXmlOrKey) {
    const key = /^[a-f0-9]{64}$/.test(String(nzbXmlOrKey || '')) ? nzbXmlOrKey : mapKey(nzbXmlOrKey);
    if (!key || !this.dir) return null;
    if (this.mem.has(key)) {
      const hit = this.mem.get(key);
      this._remember(key, hit);
      return hit;
    }
    try {
      const raw = await fs.promises.readFile(path.join(this.dir, key), 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.volumes)) return null;
      if (parsed.password) return null;
      this._remember(key, parsed);
      return parsed;
    } catch {
      return null;
    }
  }

  get(nzbXmlOrKey) {
    const key = /^[a-f0-9]{64}$/.test(String(nzbXmlOrKey || '')) ? nzbXmlOrKey : mapKey(nzbXmlOrKey);
    if (!key || !this.dir) return null;
    if (this.mem.has(key)) {
      const hit = this.mem.get(key);
      this._remember(key, hit);
      return hit;
    }
    try {
      const raw = fs.readFileSync(path.join(this.dir, key), 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.volumes)) return null;
      if (parsed.password) return null;
      this._remember(key, parsed);
      return parsed;
    } catch {
      return null;
    }
  }

  put(nzbXmlOrKey, record) {
    if (!this.dir || !record || record.password) return;
    const key = /^[a-f0-9]{64}$/.test(String(nzbXmlOrKey || '')) ? nzbXmlOrKey : mapKey(nzbXmlOrKey);
    if (!key) return;
    const clean = { ...record };
    delete clean.password;
    this._remember(key, clean);
    const payload = JSON.stringify(clean);
    if (Buffer.byteLength(payload) > this.maxBytes) return;
    fs.promises.mkdir(this.dir, { recursive: true }).then(() => {
      const dest = path.join(this.dir, key);
      const tmp = `${dest}.${process.pid}.${++this._tmpSeq}.tmp`;
      return fs.promises.writeFile(tmp, payload)
        .then(() => fs.promises.rename(tmp, dest))
        .catch((err) => fs.promises.rm(tmp, { force: true }).catch(() => {}).then(() => { throw err; }))
        .then(() => this._pruneDisk());
    }).catch(() => {});
  }

  async _pruneDisk() {
    if (this._pruning || !this.dir) return;
    this._pruning = true;
    try {
      const names = await fs.promises.readdir(this.dir);
      const files = [];
      let total = 0;
      for (const name of names) {
        if (!/^[a-f0-9]{64}$/.test(name)) continue;
        try {
          const st = await fs.promises.stat(path.join(this.dir, name));
          files.push({ name, size: st.size, at: st.mtimeMs });
          total += st.size;
        } catch {}
      }
      if (files.length <= this.maxFiles && total <= this.maxBytes) return;
      files.sort((a, b) => a.at - b.at);
      let count = files.length;
      for (const f of files) {
        if (count <= this.maxFiles && total <= this.maxBytes) break;
        if (count <= 1) break;
        await fs.promises.rm(path.join(this.dir, f.name), { force: true }).catch(() => {});
        count--;
        total = Math.max(0, total - f.size);
      }
    } catch {}
    finally { this._pruning = false; }
  }
}

let active = null;

function getMountMap() {
  return active;
}

function configureMountMap(dir) {
  if (!dir) { active = null; return null; }
  if (active && active.dir === dir) return active;
  active = new MountMapStore(dir);
  return active;
}

module.exports = { MountMapStore, mapKey, mapScope, scopedMapKey, getMountMap, configureMountMap };
