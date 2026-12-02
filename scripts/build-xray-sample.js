#!/usr/bin/env node
// Builds the sample X-ray transcripts that /x-ray's
// "See a sample X-ray" button runs through the analyzer:
// redesign/assets/x-ray/sample/sample-NN.jsonl, served at
// /assets/x-ray/sample/.
//
// Everything here is made up. The story: one engineer, `jane`, runs four
// coding agents side by side on `demo-app` for a working week (Mon to Fri,
// 20 sessions) on a 1M-context model. That is a heavy but real way to work,
// and it is where the waste adds up to thousands of dollars at API list
// prices: long contexts resent every turn, big contexts rebuilt after every
// meeting, and the same failed calls in every session. Every section of the
// results has something in it:
//   - wasted tool calls: a flag that doesn't exist (which the session's own
//     instructions spell out), a missing `timeout`, edits that didn't match,
//     sleep-and-poll loops, rereads, many lookups for one answer, and a
//     sandbox denial rerun outside the sandbox;
//   - oversized tool results;
//   - contexts rebuilt after idle, and long stretches past 200k;
//   - one fake GitHub token in a tool result (masked by the page).
//
// Run: node scripts/build-xray-sample.js
// tests/xray-analyzer.test.js checks that the committed files match this
// script's output and that the analyzer finds every section in them.
//
// The files come to about 5 MB but compress to under 400 KB, and /assets
// serves .jsonl as text so it goes out gzipped (server.js).
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const OUT_DIR = path.join(__dirname, '..', 'redesign', 'assets', 'x-ray', 'sample');
const CWD = '/Users/jane/dev/demo-app';
const MODEL = 'claude-fable-5';
// Shaped like a GitHub token so the analyzer flags it; not a real one.
const FAKE_GITHUB_TOKEN = 'ghp_' + 'DEMOfakeTokenForTheXraySample0000000';

const DAYS = ['2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20'];
const AGENTS_PER_DAY = 4;
const STEPS = 420;            // model requests per session
const COMPACT_AT = 520000;    // the agent compacts its context past this
const COMPACT_TO = 110000;    // and carries on from a summary this big

// A small deterministic generator, so the files are the same on every run.
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const TASKS = [
  'Add CSV export to the reports page',
  'Split the billing module into smaller files',
  'Speed up the nightly import job',
  'Fix the flaky date tests',
  'Add audit logging to the admin API',
  'Move settings to the new form library',
  'Add retries to the webhook sender',
  'Paginate the activity feed',
  'Upgrade the test runner',
  'Add rate limits to the public API',
  'Clean up unused feature flags',
  'Add dark mode to the dashboard',
  'Fix the timezone bug in invoices',
  'Cache the pricing lookups',
  'Add a health check for the queue worker',
];
const FILES = ['src/reports/export.ts', 'src/billing/invoice.ts', 'src/jobs/import.ts', 'src/api/admin.ts',
  'src/db/queries.ts', 'src/ui/Settings.tsx', 'src/webhooks/send.ts', 'src/feed/Activity.tsx',
  'tests/reports/export.test.ts', 'tests/billing/invoice.test.ts', 'src/lib/dates.ts', 'src/api/limits.ts'];

// A long test log: one result of ~12k tokens.
const BIG_LOG = Array.from({ length: 560 }, (_, i) =>
  `  ✓ reports/export.test.js > formats row ${i} as CSV with quoted fields (${(i % 9) + 1} ms)`).join('\n');

// One session: STEPS model requests, each with one tool call (a few with
// none). Context grows with what each request writes and outputs, is
// compacted past COMPACT_AT, and is rebuilt from scratch after an idle gap.
function session(n, day, slot) {
  const rand = rng(1000 + n * 7919);
  const pick = (a) => a[Math.floor(rand() * a.length)];
  const between = (lo, hi) => lo + Math.floor(rand() * (hi - lo));
  const task = TASKS[n % TASKS.length];
  // Agents start staggered through the morning (US Eastern), and every
  // session ends the same day in UTC, US and European time zones, so the
  // day-by-day chart shows the five working days wherever it is drawn.
  const t0 = Date.parse(`${day}T12:30:00.000Z`) + slot * 14 * 60000;
  // Two or three meetings a day leave the session idle past its cache.
  const idleAt = new Set([between(70, 120), between(170, 230), ...(rand() < 0.6 ? [between(290, 350)] : [])]);
  // Every other session's instructions spell out a flag gh doesn't have.
  const badDocs = n % 2 === 0;
  const prompt = task + '. Open a PR when the tests pass' +
    (badDocs ? ' and read its description with `gh pr view --body` to check it.' : '.');

  const lines = [{ type: 'user', timestamp: new Date(t0).toISOString(), cwd: CWD, message: { role: 'user', content: prompt } }];
  let ctx = between(90000, 140000);
  let t = t0;
  let req = 0;
  const queue = [];   // planted calls, drawn before normal work
  let lastRead = null;

  const push = (call, opts = {}) => {
    t += (opts.gap || between(25, 60)) * 1000;
    const cold = !!opts.cold;
    const out = opts.out || between(3000, 11000);
    const write = opts.write || between(4000, 14000);
    const usage = cold
      ? { input_tokens: 400, cache_read_input_tokens: 0, output_tokens: out, cache_creation: { ephemeral_1h_input_tokens: ctx + write } }
      : { input_tokens: 400, cache_read_input_tokens: ctx, output_tokens: out, cache_creation: { ephemeral_1h_input_tokens: write } };
    ctx += write + out;
    const id = `${n}_${req++}`;
    const ts = new Date(t).toISOString();
    lines.push({ type: 'assistant', timestamp: ts, message: { id: 'm' + id, role: 'assistant', model: MODEL, usage,
      content: call ? [{ type: 'tool_use', id: 't' + id, name: call.tool || 'Bash', input: call.input || { command: call.cmd } }] : [] } });
    if (call) {
      lines.push({ type: 'user', timestamp: ts, message: { role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 't' + id, is_error: !!call.err, content: call.err || call.result || 'ok' }] } });
    }
    if (ctx > COMPACT_AT) {
      lines.push({ type: 'system', subtype: 'compact_boundary', timestamp: ts });
      ctx = COMPACT_TO;
    }
  };

  // Normal work: reads of new ranges, edits, passing tests, searches.
  const work = (i) => {
    const f = pick(FILES);
    const k = i % 5;
    if (k === 0) { lastRead = { f, offset: 1 + 80 * between(0, 30) }; return { tool: 'Read', input: { file_path: `${CWD}/${f}`, offset: lastRead.offset, limit: 80 } }; }
    if (k === 1 || k === 3) return { tool: 'Edit', input: { file_path: `${CWD}/${f}`, old_string: `step${i}`, new_string: `step${i + 1}` } };
    if (k === 2) return { cmd: 'npm test -- --silent ' + f.replace(/^src\//, 'tests/').replace(/\.tsx?$/, ''), result: 'Tests: 48 passed, 48 total' };
    return { tool: 'Grep', input: { pattern: 'step' + i, path: `${CWD}/src` }, result: `src/${pick(['a', 'b', 'c'])}.ts:${i}` };
  };

  // Waste, planted through the session.
  const plant = (i) => {
    const r = rand();
    if (r < 0.16) {
      const pr = 40 + n;
      queue.push({ cmd: `gh pr view ${pr} --body`, err: 'unknown flag: --body\n\nUsage:  gh pr view [<number> | <url> | <branch>] [flags]' },
        { cmd: `gh pr view ${pr} --json body`, result: '{"body":"…"}' });
    } else if (r < 0.30) {
      for (let k = 0; k < between(3, 6); k++) queue.push({ cmd: `sleep 60 && gh run view ${9800 + n}`, result: 'in_progress' });
    } else if (r < 0.46 && lastRead) {
      queue.push({ tool: 'Read', input: { file_path: `${CWD}/${lastRead.f}`, offset: lastRead.offset, limit: 80 } });
    } else if (r < 0.60) {
      const f = pick(FILES);
      queue.push({ tool: 'Edit', input: { file_path: `${CWD}/${f}`, old_string: `const x${i} =`, new_string: `const y${i} =` }, err: 'String to replace not found in file.' });
    } else if (r < 0.70) {
      queue.push({ cmd: 'timeout 300 npm test', err: 'zsh: command not found: timeout' });
    } else if (r < 0.78) {
      for (let k = 0; k < 6; k++) queue.push({ cmd: `gh issue view ${200 + k + n * 10}`, result: 'issue' });
    } else if (r < 0.84) {
      const cmd = 'curl -s https://status.example.com/api/v2/status.json';
      queue.push({ cmd, err: 'curl: (7) Failed to connect to status.example.com: Operation not permitted' },
        { cmd, input: { command: cmd, dangerouslyDisableSandbox: true }, result: '{"status":"ok"}' });
    }
  };

  for (let i = 0; i < STEPS; i++) {
    if (idleAt.has(i)) {
      // Back from a meeting: the cache has expired and the whole context is written again.
      push({ cmd: 'git status', result: 'On branch feature/' + n }, { gap: between(65, 95) * 60, cold: true });
      continue;
    }
    if (n === 0 && i === 150) { push({ cmd: 'gh auth token', result: FAKE_GITHUB_TOKEN + '\n' }); continue; }
    if ([3, 8, 12].includes(n) && i === 120) { push({ cmd: 'npm test 2>&1', result: BIG_LOG }); continue; }
    if (queue.length) { push(queue.shift()); continue; }
    if (i % 13 === 4) plant(i);
    push(i % 23 === 22 ? null : work(i));
  }
  if (new Date(t).toISOString().slice(0, 10) !== day || new Date(t).getUTCHours() >= 23) throw new Error(`session ${n} runs too late: ${new Date(t).toISOString()}`);
  return '# Sample transcript for the Tool-Call X-ray. Made up: project demo-app, user jane. Not real data.\n' +
    lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
}

function build() {
  const out = {};
  let n = 0;
  DAYS.forEach((day) => {
    for (let slot = 0; slot < AGENTS_PER_DAY; slot++, n++) {
      out[`sample-${String(n + 1).padStart(2, '0')}.jsonl`] = session(n, day, slot);
    }
  });
  return out;
}

const SAMPLE_FILES = Object.keys(build());

if (require.main === module) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  for (const f of fs.readdirSync(OUT_DIR)) if (f.endsWith('.jsonl')) fs.unlinkSync(path.join(OUT_DIR, f));
  let total = 0;
  for (const [file, text] of Object.entries(build())) {
    fs.writeFileSync(path.join(OUT_DIR, file), text);
    total += text.length;
  }
  console.log(`wrote ${SAMPLE_FILES.length} files to ${path.relative(process.cwd(), OUT_DIR)} (${(total / 1e6).toFixed(1)} MB)`);
}

module.exports = { build, OUT_DIR, FAKE_GITHUB_TOKEN, SAMPLE_FILES };
