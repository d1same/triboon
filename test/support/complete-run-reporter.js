'use strict';
// `npm test` reporter that fails the run when any test file's results did not fully arrive.
//
// Each test file runs in a child process that streams its events to the runner. The child's last
// event is its own test:summary (data.file = that file). If the stream is cut short (a child that
// exits with output still queued, see test/support/blocking-stdio.js, or one that calls
// process.exit mid-file), the runner still exits 0 and simply counts fewer tests. That summary
// is the one event that proves the whole stream arrived, so every file that started must have one.
//
// It writes nothing on a complete run; on an incomplete one it names each file and sets a
// non-zero exit code, which the runner keeps through --test-force-exit.

const fs = require('node:fs');
const path = require('node:path');

function normFileKey(absPath) {
  return process.platform === 'win32' ? absPath.toLowerCase() : absPath;
}

// Distinguish real glob expressions (`*.test.js`, `{a,b}.test.js`, `[ab].test.js`) from literal
// filesystem paths whose parent directory happens to contain braces or brackets (such as Windows
// temp directories like `C:\Temp\{GUID}\missing.test.js` or `[ci]\foo.test.js`) (Issue 22).
function isGlobArg(raw) {
  if (!raw || typeof raw !== 'string') return false;
  if (/[*?]/.test(raw)) return true;
  if (!/[[\]{}]/.test(raw)) return false;
  const resolved = path.resolve(raw);
  if (fs.existsSync(resolved)) return false;
  const dir = path.dirname(resolved);
  const base = path.basename(resolved);
  if (fs.existsSync(dir)) {
    return /\{[^}]*(?:,|\.\.)[^}]*\}|\[[^\]]+\]/.test(base);
  }
  return /\{[^}]*(?:,|\.\.)[^}]*\}|\[[^\]]+\]/.test(raw);
}

function findIncompleteFiles(events, expectedFiles = []) {
  const started = new Map();
  const summarized = new Set();
  for (const raw of (Array.isArray(expectedFiles) ? expectedFiles : [])) {
    if (!raw || typeof raw !== 'string') continue;
    if (raw.startsWith('-') || isGlobArg(raw) || !/\.(?:[cm]?js)$/i.test(raw)) continue;
    const abs = path.resolve(raw);
    const key = normFileKey(abs);
    if (!started.has(key)) started.set(key, abs);
  }
  for (const event of events) {
    const raw = event && event.data && event.data.file;
    if (!raw) continue;
    // The runner tags a file's stdout/stderr lines with its relative path; the child uses the
    // absolute one. Both name the same file.
    const file = path.resolve(raw);
    const key = normFileKey(file);
    if (event.type === 'test:summary') summarized.add(key);
    else if (!started.has(key)) started.set(key, file);
  }
  return [...started.entries()]
    .filter(([key]) => !summarized.has(key))
    .map(([, abs]) => abs)
    .sort();
}

async function* completeRunReporter(source) {
  const events = [];
  for await (const event of source) {
    const data = event && event.data;
    if (data && data.file) events.push({ type: event.type, data: { file: data.file } });
  }
  const expectedFiles = (process.argv || []).slice(1)
    .filter((arg) => arg && !arg.startsWith('-') && !isGlobArg(arg) && /\.(?:[cm]?js)$/i.test(arg));
  const incomplete = findIncompleteFiles(events, expectedFiles);
  if (!incomplete.length) return;
  process.exitCode = 1;
  yield '\n✖ incomplete test run: these files were missing or ended before all of their results arrived, so the\n'
    + '  test count above is short and this run proves nothing about the missing tests:\n';
  for (const file of incomplete) yield `  - ${file}\n`;
}

module.exports = completeRunReporter;
module.exports.findIncompleteFiles = findIncompleteFiles;
module.exports.isGlobArg = isGlobArg;
