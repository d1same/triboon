'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

function pngSize(rel) {
  const buf = fs.readFileSync(path.join(root, rel));
  assert.strictEqual(buf.slice(1, 4).toString('ascii'), 'PNG', `${rel} should be a valid PNG`);
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

test('Microsoft Store MSIX: packager embeds Partner Center identity and LGPL libmpv payload', () => {
  const script = read('clients/windows-px8/scripts/build-msix.ps1');
  assert.match(script, /Disame\.Triboon/);
  assert.match(script, /CN=CC350014-1964-4C3C-BCF7-6D4262F0EC93/);
  assert.match(script, /PublisherDisplayName = 'Disame'/);
  assert.match(script, /libmpv-2\.dll/);
  assert.match(script, /LIBMPV-LICENSE\.LGPL/);
  assert.match(script, /rescap:Capability Name="runFullTrust"/);
  assert.match(script, /privateNetworkClientServer/);
  assert.deepStrictEqual(pngSize('clients/windows-px8/ms-store/Wide310x150Logo.png'), { width: 310, height: 150 });
  assert.ok(fs.existsSync(path.join(root, '.github/workflows/ms-store.yml')));
  assert.ok(fs.existsSync(path.join(root, 'clients/windows-px8/ms-store/MS_STORE_LISTING.md')));
});

test('Microsoft Store Windows client: MSIX installs hide GitHub EXE updates while direct EXE stays unchanged', () => {
  const rust = read('clients/windows-px8/src-tauri/src/main.rs');
  assert.match(rust, /fn GetCurrentPackageFullName/);
  assert.match(rust, /"distribution": "msstore"/);
  assert.match(rust, /ms-windows-store:\/\/pdp\/\?ProductId=9N12LTV21B88/);

  const html = read('web/index.html');
  assert.match(html, /function isMicrosoftStoreWindowsShell\(\)/);
  assert.match(html, /ver\.distribution === 'msstore'/);
  assert.match(html, /Triboon updates automatically through the Microsoft Store\./);
});

test('Microsoft Store CI auto-publish: ms-store.yml builds on v* tags, pins actions by SHA, and wires Partner Center API uploader', () => {
  const wf = read('.github/workflows/ms-store.yml');
  assert.match(wf, /tags:\s*\['v\*'\]/);
  assert.match(wf, /startsWith\(github\.ref,\s*'refs\/tags\/v'\)/);
  assert.match(wf, /MS_STORE_TENANT_ID/);
  assert.match(wf, /MS_STORE_CLIENT_ID/);
  assert.match(wf, /MS_STORE_CLIENT_SECRET/);
  assert.match(wf, /node clients\/windows-px8\/scripts\/upload-ms-store\.js/);
  const usesRefs = [...wf.matchAll(/^\s*-\s+uses:\s+([^\s#]+)/gm)].map((m) => m[1]);
  assert.ok(usesRefs.length > 0);
  for (const ref of usesRefs) {
    assert.ok(/@[0-9a-f]{40}$/.test(ref), `ms-store.yml action pinned by full SHA: ${ref}`);
  }
});

test('Microsoft Store API uploader: builds Entra token params, marks old packages PendingDelete, and detects active certification states', () => {
  const uploader = require('../clients/windows-px8/scripts/upload-ms-store.js');
  const params = uploader.buildTokenParams({ clientId: 'cid-123', clientSecret: 'sec-456' });
  assert.strictEqual(params.get('grant_type'), 'client_credentials');
  assert.strictEqual(params.get('client_id'), 'cid-123');
  assert.strictEqual(params.get('client_secret'), 'sec-456');
  assert.strictEqual(params.get('resource'), 'https://manage.devcenter.microsoft.com');

  assert.strictEqual(uploader.isActiveCertificationState('Certification'), true);
  assert.strictEqual(uploader.isActiveCertificationState('PreProcessing'), true);
  assert.strictEqual(uploader.isActiveCertificationState('PendingCommit'), false);
  assert.strictEqual(uploader.isActiveCertificationState('CommitFailed'), false);

  const next = uploader.prepareSubmissionPayload({
    id: 'sub-2',
    applicationPackages: [{ fileName: 'Triboon-Windows-Store-v3.5.14.msix', fileStatus: 'Uploaded' }],
  }, 'Triboon-Windows-Store-v3.6.1.msix');
  assert.strictEqual(next.applicationPackages.length, 2);
  assert.strictEqual(next.applicationPackages[0].fileStatus, 'PendingDelete');
  assert.deepStrictEqual(next.applicationPackages[1], {
    fileName: 'Triboon-Windows-Store-v3.6.1.msix',
    fileStatus: 'PendingUpload',
  });
  // Ensure POST /submissions omits body so Partner Center clones the last published listings
  const uploaderSrc = read('clients/windows-px8/scripts/upload-ms-store.js');
  assert.doesNotMatch(uploaderSrc, /\/submissions`[\s\S]{0,120}body:\s*'\{\}'/);
});

test('Microsoft Store API uploader (F19): preserves manual PendingCommit drafts and fails closed on 503 status lookup', async () => {
  const os = require('node:os');
  const uploader = require('../clients/windows-px8/scripts/upload-ms-store.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-msstore-'));
  const fakeMsix = path.join(tmpDir, 'Triboon-Windows-Store-v3.7.22.msix');
  fs.writeFileSync(fakeMsix, 'fake-msix-payload');
  const origFetch = global.fetch;

  const makeRes = (status, json) => ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => (json == null ? '' : JSON.stringify(json)),
  });

  try {
    // 1) Existing manual draft (PendingCommit) without --replace-draft must be skipped without DELETE
    const calls1 = [];
    global.fetch = async (url, opts = {}) => {
      const method = opts.method || 'GET';
      calls1.push({ method, url: String(url) });
      if (String(url).includes('oauth2/token')) return makeRes(200, { access_token: 'tok-1' });
      if (String(url).endsWith('/applications/9N12LTV21B88')) return makeRes(200, { pendingApplicationSubmission: { id: 'sub-manual' } });
      if (String(url).endsWith('/submissions/sub-manual') && method === 'GET') return makeRes(200, { id: 'sub-manual', status: 'PendingCommit' });
      throw new Error(`Unexpected MS Store call: ${method} ${url}`);
    };
    const res1 = await uploader.publishMsix({
      appId: '9N12LTV21B88', tenantId: 'tid', clientId: 'cid', clientSecret: 'sec', msixPath: fakeMsix, commit: true,
    });
    assert.strictEqual(res1.skipped, true);
    assert.strictEqual(res1.reason, 'PendingCommit');
    assert.strictEqual(calls1.some((c) => c.method === 'DELETE'), false, 'manual PendingCommit draft must NEVER be deleted');

    // 2) Failed pending submission lookup (HTTP 503) must fail closed without DELETE
    const calls2 = [];
    global.fetch = async (url, opts = {}) => {
      const method = opts.method || 'GET';
      calls2.push({ method, url: String(url) });
      if (String(url).includes('oauth2/token')) return makeRes(200, { access_token: 'tok-2' });
      if (String(url).endsWith('/applications/9N12LTV21B88')) return makeRes(200, { pendingApplicationSubmission: { id: 'sub-503' } });
      if (String(url).endsWith('/submissions/sub-503') && method === 'GET') return makeRes(503, { message: 'Service Unavailable' });
      throw new Error(`Unexpected MS Store call on 503: ${method} ${url}`);
    };
    await assert.rejects(
      () => uploader.publishMsix({
        appId: '9N12LTV21B88', tenantId: 'tid', clientId: 'cid', clientSecret: 'sec', msixPath: fakeMsix, commit: true,
      }),
      /503/
    );
    assert.strictEqual(calls2.some((c) => c.method === 'DELETE'), false, 'HTTP 503 status lookup must NEVER trigger DELETE');

    // 3) Missing status field must also fail closed without DELETE
    const calls3 = [];
    global.fetch = async (url, opts = {}) => {
      const method = opts.method || 'GET';
      calls3.push({ method, url: String(url) });
      if (String(url).includes('oauth2/token')) return makeRes(200, { access_token: 'tok-3' });
      if (String(url).endsWith('/applications/9N12LTV21B88')) return makeRes(200, { pendingApplicationSubmission: { id: 'sub-nostatus' } });
      if (String(url).endsWith('/submissions/sub-nostatus') && method === 'GET') return makeRes(200, { id: 'sub-nostatus' });
      throw new Error(`Unexpected MS Store call on missing status: ${method} ${url}`);
    };
    await assert.rejects(
      () => uploader.publishMsix({
        appId: '9N12LTV21B88', tenantId: 'tid', clientId: 'cid', clientSecret: 'sec', msixPath: fakeMsix, commit: true,
      }),
      /missing status/i
    );
    assert.strictEqual(calls3.some((c) => c.method === 'DELETE'), false);

    // 4) Mid-upload failure after POST /submissions cleans up ONLY the self-created draft (NEW-P1-11)
    const calls4 = [];
    global.fetch = async (url, opts = {}) => {
      const method = opts.method || 'GET';
      calls4.push({ method, url: String(url) });
      if (String(url).includes('oauth2/token')) return makeRes(200, { access_token: 'tok-4' });
      if (String(url).endsWith('/applications/9N12LTV21B88')) return makeRes(200, {});
      if (String(url).endsWith('/submissions') && method === 'POST') {
        return makeRes(200, { id: 'sub-fresh-4', fileUploadUrl: 'https://blob.example/upload', applicationPackages: [] });
      }
      if (String(url).endsWith('/submissions/sub-fresh-4') && method === 'PUT') return makeRes(500, { message: 'PUT failed' });
      if (String(url).endsWith('/submissions/sub-fresh-4') && method === 'DELETE') return makeRes(200, {});
      throw new Error(`Unexpected MS Store call on cleanup test: ${method} ${url}`);
    };
    await assert.rejects(
      () => uploader.publishMsix({
        appId: '9N12LTV21B88', tenantId: 'tid', clientId: 'cid', clientSecret: 'sec', msixPath: fakeMsix, commit: true,
      }),
      /Update submission sub-fresh-4 failed/
    );
    assert.strictEqual(
      calls4.some((c) => c.method === 'DELETE' && c.url.endsWith('/submissions/sub-fresh-4')),
      true,
      'failed upload must clean up the fresh submission draft it just created'
    );

    // 5) CertificationFailed and CommitFailed are rejected by default (Issue 21), allowed only when --replace-draft is set
    assert.strictEqual(uploader.parseArgs([]).replaceDraft, false, 'parseArgs defaults replaceDraft to false');
    assert.strictEqual(uploader.parseArgs(['--replace-draft']).replaceDraft, true);
    for (const failState of ['CertificationFailed', 'CommitFailed']) {
      const delCalls = [];
      global.fetch = async (url, opts = {}) => {
        const method = opts.method || 'GET';
        if (method === 'DELETE') delCalls.push(String(url));
        if (String(url).includes('oauth2/token')) return makeRes(200, { access_token: 'tok-5' });
        if (String(url).endsWith('/applications/9N12LTV21B88')) return makeRes(200, { pendingApplicationSubmission: { id: 'sub-cf' } });
        if (String(url).endsWith('/submissions/sub-cf') && method === 'GET') {
          return makeRes(200, { id: 'sub-cf', status: failState, statusDetails: { errors: [{ code: 'InvalidPackage' }] } });
        }
        throw new Error(`Unexpected call: ${method} ${url}`);
      };
      await assert.rejects(
        () => uploader.publishMsix({
          appId: '9N12LTV21B88', tenantId: 'tid', clientId: 'cid', clientSecret: 'sec', msixPath: fakeMsix, commit: true,
        }),
        new RegExp(failState)
      );
      assert.strictEqual(delCalls.length, 0, `${failState} must NOT be deleted without --replace-draft`);
    }

    // 6) ms-store.yml exposes replace_draft, does not shadow GITHUB_REF_NAME, and fails closed when publish_to_ms_store lacks secrets
    const wf = read('.github/workflows/ms-store.yml');
    assert.match(wf, /replace_draft:/);
    assert.match(wf, /--replace-draft/);
    assert.doesNotMatch(wf, /^\s*GITHUB_REF_NAME:/m, 'ms-store.yml must not shadow built-in GITHUB_REF_NAME');
    assert.match(wf, /PUBLISH_REQUESTED.*true/);
  } finally {
    global.fetch = origFetch;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
