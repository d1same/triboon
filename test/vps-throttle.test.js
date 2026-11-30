'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const transcode = require('../server/transcode');
const { bootServer, httpJson, setupAdmin } = require('./helpers');

function withEnv(vars, fn) {
  const prev = {};
  for (const k of Object.keys(vars)) {
    prev[k] = process.env[k];
    if (vars[k] === undefined || vars[k] === null) delete process.env[k];
    else process.env[k] = String(vars[k]);
  }
  const restore = () => {
    for (const k of Object.keys(vars)) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  };
  try {
    const out = fn();
    if (out && typeof out.then === 'function') return out.finally(restore);
    restore();
    return out;
  } catch (e) {
    restore();
    throw e;
  }
}

test('TRIBOON_FFMPEG_THREADS: adds -threads to libx264 live video args only when set; leaves copy remux untouched', () => {
  withEnv({ TRIBOON_FFMPEG_THREADS: undefined }, () => {
    assert.strictEqual(transcode.ffmpegThreads(), 0);
    const enc = transcode.liveVideoArgs(true);
    assert.ok(!enc.includes('-threads'), 'unset TRIBOON_FFMPEG_THREADS emits no -threads flag');
    assert.deepStrictEqual(transcode.liveVideoArgs(false), ['-c:v', 'copy']);
  });
  withEnv({ TRIBOON_FFMPEG_THREADS: '2' }, () => {
    assert.strictEqual(transcode.ffmpegThreads(), 2);
    const enc = transcode.liveVideoArgs(true);
    const idx = enc.indexOf('-threads');
    assert.ok(idx >= 0 && enc[idx + 1] === '2', 'TRIBOON_FFMPEG_THREADS=2 injects -threads 2 into libx264 args');
    assert.deepStrictEqual(transcode.liveVideoArgs(false), ['-c:v', 'copy'], 'copy remux stays untouched');
  });
});

test('TRIBOON_MAX_TRANSCODES: caps concurrent slots and releases exactly once on exit/close/error', () => {
  withEnv({ TRIBOON_MAX_TRANSCODES: '2' }, () => {
    assert.strictEqual(transcode.maxVideoTranscodes(), 2);
    const before = transcode.activeVideoTranscodes();
    assert.strictEqual(transcode.tryAcquireVideoTranscodeSlot(), true);
    const c1 = new EventEmitter();
    transcode.trackVideoTranscodeProcess(c1);
    assert.strictEqual(transcode.tryAcquireVideoTranscodeSlot(), true);
    const c2 = new EventEmitter();
    transcode.trackVideoTranscodeProcess(c2);
    assert.strictEqual(transcode.activeVideoTranscodes(), before + 2);
    assert.strictEqual(transcode.tryAcquireVideoTranscodeSlot(), false, '3rd concurrent video transcode is rejected');

    // Emit multiple terminal events on c1 — must only release ONE slot.
    c1.emit('exit', 0);
    c1.emit('close', 0);
    c1.emit('error', new Error('late'));
    assert.strictEqual(transcode.activeVideoTranscodes(), before + 1, 'terminal events release once only');
    assert.strictEqual(transcode.tryAcquireVideoTranscodeSlot(), true, 'freed slot can be re-acquired');
    transcode.releaseVideoTranscodeSlot();
    c2.emit('error', new Error('spawn failed'));
    assert.strictEqual(transcode.activeVideoTranscodes(), before, 'all slots cleanly released');
  });
});

test('TRIBOON_DISABLE_VIDEO_TRANSCODE & setVideoTranscodeEnabled: disables 4K/video transcode while keeping Direct Play & remux', () => {
  const prevAllow4k = transcode.allowSoftware4k();
  try {
    transcode.setAllowSoftware4k(true);
    transcode.setVideoTranscodeEnabled(true);
    withEnv({ TRIBOON_DISABLE_VIDEO_TRANSCODE: undefined }, () => {
      assert.strictEqual(transcode.videoTranscodeEnabled(), true);
      if (transcode.detectEncoder()) {
        assert.strictEqual(transcode.canTranscode4k(), true);
      }
      // Direct Play & remux unaffected when toggled off via Settings
      transcode.setVideoTranscodeEnabled(false);
      assert.strictEqual(transcode.videoTranscodeEnabled(), false);
      assert.strictEqual(transcode.canTranscode4k(), false);
      const low4k = transcode.decidePlayback('Movie.2024.2160p.HEVC.mkv', { lowPower: true, hevc: false });
      assert.notStrictEqual(low4k.method, 'transcode', '4K playback never picks transcode when disabled');
      assert.strictEqual(low4k.skip4k, true);
      const directMp4 = transcode.decidePlayback('Movie.2024.1080p.AAC.mp4', { mp4: true, aac: true });
      assert.strictEqual(directMp4.method, 'direct', 'Direct Play stays untouched');
    });
    transcode.setVideoTranscodeEnabled(true);
    withEnv({ TRIBOON_DISABLE_VIDEO_TRANSCODE: '1' }, () => {
      assert.strictEqual(transcode.videoTranscodeEnvDisabled(), true);
      assert.strictEqual(transcode.videoTranscodeEnabled(), false);
      assert.strictEqual(transcode.canTranscode4k(), false);
    });
  } finally {
    transcode.setVideoTranscodeEnabled(true);
    transcode.setAllowSoftware4k(prevAllow4k);
  }
});

test('TRIBOON_HLS_MAX_SEGMENTS: parses and floors valid caps; 0 when unset', () => {
  withEnv({ TRIBOON_HLS_MAX_SEGMENTS: undefined }, () => {
    assert.strictEqual(transcode.hlsMaxSegments(), 0);
  });
  withEnv({ TRIBOON_HLS_MAX_SEGMENTS: '2' }, () => {
    assert.strictEqual(transcode.hlsMaxSegments(), 3, 'minimum safe rolling HLS segment cap is 3');
  });
  withEnv({ TRIBOON_HLS_MAX_SEGMENTS: '20' }, () => {
    assert.strictEqual(transcode.hlsMaxSegments(), 20);
  });
});

test('Server API: server-wide videoTranscodeEnabled toggle, env lock, status diagnostics, and invite allowTranscode policy', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-vpsthr-'));
  let srv;
  try {
    srv = await bootServer({
      TRIBOON_DATA: dataDir,
      NNTP_HOST: null,
      TMDB_BASE: null,
      TRIBOON_FFMPEG_THREADS: '2',
      TRIBOON_MAX_TRANSCODES: '1',
      TRIBOON_HLS_MAX_SEGMENTS: '20',
    });
    const admin = await setupAdmin(srv.port, 'owner', 'hunter22');

    // 1. Admin /api/status and /api/settings expose guardrail diagnostics (no secrets)
    const st = (await httpJson(srv.port, 'GET', '/api/status', null, admin)).json;
    assert.strictEqual(st.videoTranscodeEnabled, true);
    assert.strictEqual(st.videoTranscodeEnvDisabled, false);
    assert.strictEqual(st.ffmpegThreads, 2);
    assert.strictEqual(st.maxVideoTranscodes, 1);
    assert.strictEqual(st.hlsMaxSegments, 20);

    // 2. Admin can toggle server-wide video transcoding off and back on via /api/settings
    const off = await httpJson(srv.port, 'POST', '/api/settings', { videoTranscodeEnabled: false, transcode4kHardwareOnly: true }, admin);
    assert.strictEqual(off.status, 200);
    assert.strictEqual(off.json.videoTranscodeEnabled, false);
    const getOff = (await httpJson(srv.port, 'GET', '/api/settings', null, admin)).json;
    assert.strictEqual(getOff.videoTranscodeEnabled, false);
    assert.strictEqual(getOff.videoTranscodeSavedEnabled, false);

    const on = await httpJson(srv.port, 'POST', '/api/settings', { videoTranscodeEnabled: true }, admin);
    assert.strictEqual(on.status, 200);
    assert.strictEqual(on.json.videoTranscodeEnabled, true);

    // 3. Invite policy supports allowTranscode: false right at invite creation, and admin can flip it later
    const inv = await httpJson(srv.port, 'POST', '/api/invites', {
      policy: { maxResolutionRank: 3, maxMaturityLevel: 4, allowTranscode: false },
    }, admin);
    assert.strictEqual(inv.status, 200);
    const acc = await httpJson(srv.port, 'POST', '/api/invite/accept', {
      token: inv.json.token, name: 'DirectOnlyUser', password: 'directuser123',
    });
    assert.strictEqual(acc.status, 200);
    assert.strictEqual(acc.json.user.policy.allowTranscode, false, 'invited user inherits allowTranscode=false');
    const toggled = await httpJson(srv.port, 'PATCH', `/api/users/${acc.json.user.id}`, {
      policy: { allowTranscode: true },
    }, admin);
    assert.strictEqual(toggled.status, 200);
    assert.strictEqual(toggled.json.policy.allowTranscode, true, 'admin can re-enable transcoding for user');

    // 4. Static contract: mountPayload respects per-user allowTranscode and Live TV tracks video transcode slots
    const srvSrc = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
    assert.match(srvSrc, /const userAllowsTranscode = !\(ownerUser && ownerUser\.policy && ownerUser\.policy\.allowTranscode === false\);[\s\S]{0,1600}transcodeUrl: \(videoTranscodeEnabled\(\) && userAllowsTranscode/);
    assert.match(srvSrc, /if \(useLiveTranscode\) trackVideoTranscodeProcess\(ff\);/);
    assert.match(srvSrc, /if \(useStdinTranscode\) trackVideoTranscodeProcess\(ff\);/);
  } finally {
    if (srv) await srv.shutdown();
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  }
});
