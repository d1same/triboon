#!/usr/bin/env node
'use strict';

// Builds the deterministic, executable-free Triboon app update bundle
// (triboon-app-vX.Y.Z.tar.gz + byte-identical stable alias triboon-app.tar.gz)
// used by Triboon's in-place Windows Server updater.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { buildAppBundle, unpackUstarTarGz } = require('../server/self-update');

const root = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

let tag = `v${pkg.version}`;
let outDir = path.join(root, 'dist');
for (let i = 2; i < process.argv.length; i++) {
  const arg = process.argv[i];
  if (arg === '--tag' && process.argv[i + 1]) tag = process.argv[++i];
  else if (arg === '--out-dir' && process.argv[i + 1]) outDir = path.resolve(process.argv[++i]);
}

if (tag !== `v${pkg.version}`) {
  console.error(`Tag ${tag} does not match package.json version v${pkg.version}`);
  process.exit(1);
}

const gz = buildAppBundle(root);
// Round-trip verify through the exact runtime extractor before writing artifacts.
const parsed = unpackUstarTarGz(gz);
const parsedPkg = JSON.parse(parsed.get('package.json').toString('utf8'));
if (parsedPkg.version !== pkg.version) {
  console.error(`Extracted package.json version mismatch: ${parsedPkg.version} !== ${pkg.version}`);
  process.exit(1);
}

fs.mkdirSync(outDir, { recursive: true });
const versioned = path.join(outDir, `triboon-app-${tag}.tar.gz`);
const stable = path.join(outDir, 'triboon-app.tar.gz');
fs.writeFileSync(versioned, gz);
fs.writeFileSync(stable, gz);

const sha = crypto.createHash('sha256').update(gz).digest('hex');
console.log(`Built ${path.basename(versioned)} + ${path.basename(stable)} (${parsed.size} files, ${(gz.length / 1024).toFixed(1)} KB, sha256=${sha})`);
