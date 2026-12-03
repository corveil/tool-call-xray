// Unit tests for the Tool-Call X-ray analyzer:
// redesign/assets/js/xray-analyzer.js, served at /assets/js/xray-analyzer.js
// and run in the browser by /x-ray. Every transcript here is synthetic, built
// line by line below; no real session, path or project is in this file.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

const X = require('../redesign/assets/js/xray-analyzer.js');

// ------------------------------------------------------------ builders ----
const T0 = Date.parse('2026-11-02T15:00:00Z');
const at = (min) => new Date(T0 + min * 60000).toISOString();
const ZERO = { input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 };

// A Claude Code session. Each step is one model request making zero or more
// tool calls, each with its result.
function claude(steps, opts = {}) {
  const lines = [];
  const model = opts.model || 'claude-opus-5-5';
  if (opts.instructions) {
    lines.push({ type: 'user', timestamp: at(0), cwd: opts.cwd || '/Users/jane/dev/acme-api', message: { role: 'user', content: opts.instructions } });
  }
  steps.forEach((s, i) => {
    const min = s.min !== undefined ? s.min : i + 1;
    const calls = s.calls || [];
    lines.push({
      type: 'assistant', timestamp: at(min), cwd: opts.cwd || '/Users/jane/dev/acme-api',
      message: {
        id: `msg_${i}`, role: 'assistant', model,
        usage: s.usage || { input_tokens: 100, cache_read_input_tokens: 0, output_tokens: 100 },
        content: calls.map((c, k) => ({ type: 'tool_use', id: `tu_${i}_${k}`, name: c.name || 'Bash', input: c.input || { command: c.cmd } })),
      },
    });
    if (calls.length) {
      lines.push({
        type: 'user', timestamp: at(min),
        message: {
          role: 'user',
          content: calls.map((c, k) => ({ type: 'tool_result', tool_use_id: `tu_${i}_${k}`, is_error: !!c.err, content: c.out !== undefined ? c.out : (c.err || 'ok') })),
        },
      });
    }
  });
  return lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
}

// One Bash call per request.
const bash = (cmd, err, extra = {}) => ({ calls: [Object.assign({ cmd, err }, extra)] });

function codex(calls, opts = {}) {
  const lines = [{ type: 'session_meta', timestamp: at(0), payload: { cwd: '/home/sam/work/billing', model: opts.model || 'gpt-5-codex' } }];
  calls.forEach((c, i) => {
    lines.push({ type: 'response_item', timestamp: at(i + 1), payload: { type: 'function_call', name: 'shell', call_id: `c${i}`, arguments: JSON.stringify({ command: ['bash', '-lc', c.cmd] }) } });
    lines.push({ type: 'response_item', timestamp: at(i + 1), payload: { type: 'function_call_output', call_id: `c${i}`, output: JSON.stringify({ output: c.out || '', metadata: { exit_code: c.code || 0 } }) } });
    lines.push({ type: 'event_msg', timestamp: at(i + 1), payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 10000, cached_input_tokens: 8000, output_tokens: 200 } } } });
  });
  return lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
}

const scan = (text, name = 'session.jsonl') => X.analyzeText(text, name, name);
const kinds = (s) => s.findings.map((f) => f.kind).sort();
const find = (s, kind) => s.findings.find((f) => f.kind === kind);
const report = (...texts) => {
  const r = X.aggregate(texts.map((t, i) => scan(t, `s${i}.jsonl`)));
  r.patch = X.patches(r);
  return r;
};
const close = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg}: ${a} != ${b}`);

// --------------------------------------------------------------- rules ----
test('unknown_command: a subcommand the CLI does not have, flagged when instructions told the agent to run it', () => {
  const s = scan(claude([bash('gh pr frobnicate 12', 'unknown command "frobnicate" for "gh pr"')], { instructions: 'Run `gh pr frobnicate` before merging.' }));
  const f = find(s, 'unknown_command');
  assert.ok(f, kinds(s).join());
  assert.equal(f.verb, 'gh pr frobnicate');
  assert.equal(f.fromInstructions, true);
  assert.equal(f.wastedCalls, 1);
});

test('unknown_flag: a flag the command does not accept', () => {
  const f = find(scan(claude([bash('gh pr view 12 --body', 'unknown flag: --body')])), 'unknown_flag');
  assert.ok(f);
  assert.equal(f.verb, 'gh pr view');
  assert.equal(f.detail, 'unknown flag --body');
  assert.equal(f.fromInstructions, false);
});

test('unknown_flag: BSD "illegal option"', () => {
  const f = find(scan(claude([bash('sed -r s/a/b/ notes.txt', 'sed: illegal option -- r\nusage: sed script [-Ealnru] ...')])), 'unknown_flag');
  assert.ok(f);
  assert.equal(f.detail, 'unknown flag -r');
});

test('invalid_field: a JSON field the command does not return', () => {
  const f = find(scan(claude([bash('gh pr view 12 --json reviewers', 'Unknown JSON field: "reviewers"\nAvailable fields: ...')])), 'invalid_field');
  assert.ok(f);
  assert.equal(f.detail, 'unknown field "reviewers"');
});

test('command_not_found: a tool that is not installed', () => {
  const f = find(scan(claude([bash('timeout 60 make test', 'zsh: command not found: timeout')])), 'command_not_found');
  assert.ok(f);
  assert.equal(f.detail, 'command not found: timeout');
});

test('permission_denied: the sandbox refused the call', () => {
  const f = find(scan(claude([bash('curl -s https://example.com/health', 'curl: (7) Failed to connect: Operation not permitted')])), 'permission_denied');
  assert.ok(f);
  assert.equal(f.verb, 'curl');
});

test('edit_mismatch: an edit whose old text is not in the file', () => {
  const s = scan(claude([{ calls: [{ name: 'Edit', input: { file_path: '/Users/jane/dev/acme-api/app.js', old_string: 'x', new_string: 'y' }, err: 'String to replace not found in file.' }] }]));
  const f = find(s, 'edit_mismatch');
  assert.ok(f);
  assert.equal(f.detail, 'old text not found in the file');
});

test('tool_error: a failed MCP tool call', () => {
  const s = scan(claude([{ calls: [{ name: 'mcp__tracker__get_issue', input: { id: 7 }, err: 'Request timed out after 30s' }] }]));
  const f = find(s, 'tool_error');
  assert.ok(f);
  assert.equal(f.tool, 'mcp tracker');
  assert.equal(f.verb, 'get_issue');
  assert.equal(f.detail, 'timed out');
});

test('a shell command that merely exits non-zero (a search with no match) is normal work, not waste', () => {
  const s = scan(claude([bash('grep -rn TODO src', ' '), bash('npm test', 'Tests: 1 failed, 40 passed')]));
  assert.deepEqual(s.findings, []);
  assert.equal(s.totals.wastedCalls, 0);
  assert.equal(s.totals.failedCalls, 2);
});

test('retry: failed attempts of one command before it works', () => {
  const s = scan(claude([
    bash('gh pr view 12 --body', 'unknown flag: --body'),
    bash('gh pr view 12 --description', 'unknown flag: --description'),
    bash('gh pr view 12'),
  ]));
  const f = find(s, 'retry');
  assert.ok(f, kinds(s).join());
  assert.equal(f.verb, 'gh pr view');
  assert.equal(f.wastedCalls, 2);
  // Both failed calls are counted once each, though two rules match them.
  assert.equal(s.totals.wastedCalls, 2);
});

test('poll_loop: sleeping in one call and checking in the next', () => {
  const f = find(scan(claude([bash('sleep 30 && gh run view 99')])), 'poll_loop');
  assert.ok(f);
  assert.equal(f.detail, 'sleep');
});

test('poll_loop: a wait-until-ready loop in one call is the fix and does not count', () => {
  assert.deepEqual(scan(claude([bash('until curl -sf localhost:8080/healthz; do sleep 2; done')])).findings, []);
});

test('poll_loop: one identical command rerun 3+ times with no edit between', () => {
  const s = scan(claude([bash('gh run view 99'), bash('gh run view 99'), bash('gh run view 99')]));
  const f = s.findings.find((x) => x.kind === 'poll_loop' && x.detail === 'repeated identical command');
  assert.ok(f, kinds(s).join());
  assert.equal(f.wastedCalls, 2);
});

test('poll_loop: test, edit, test is work, not polling', () => {
  const s = scan(claude([
    bash('npm test'),
    { calls: [{ name: 'Edit', input: { file_path: 'a.js', old_string: 'a', new_string: 'b' } }] },
    bash('npm test'),
    { calls: [{ name: 'Edit', input: { file_path: 'a.js', old_string: 'b', new_string: 'c' } }] },
    bash('npm test'),
  ]));
  assert.equal(s.findings.filter((f) => f.kind === 'poll_loop').length, 0);
});

test('sandbox_escalation: denied in the sandbox, then rerun outside it', () => {
  const s = scan(claude([
    bash('docker ps', 'Cannot connect to the Docker daemon: Operation not permitted'),
    bash('docker ps', undefined, { input: { command: 'docker ps', dangerouslyDisableSandbox: true } }),
  ]));
  const f = find(s, 'sandbox_escalation');
  assert.ok(f, kinds(s).join());
  assert.equal(f.tool, 'docker');
  assert.equal(f.wastedCalls, 1);
});

test('call_run: 5+ lookups in a row with varying arguments', () => {
  const s = scan(claude([1, 2, 3, 4, 5, 6].map((n) => bash(`gh issue view ${n}`))));
  const f = find(s, 'call_run');
  assert.ok(f);
  assert.equal(f.verb, 'gh issue view');
  assert.equal(f.occurrences, 6);
  assert.equal(f.wastedCalls, 5);
});

test('call_run: build and test tools iterate legitimately and are left out', () => {
  const s = scan(claude([1, 2, 3, 4, 5, 6].map((n) => bash(`go test ./pkg${n}/...`))));
  assert.equal(find(s, 'call_run'), undefined);
});

test('reread: the same unchanged file range read again', () => {
  const read = { calls: [{ name: 'Read', input: { file_path: '/Users/jane/dev/acme-api/README.md' } }] };
  const s = scan(claude([read, read]));
  const f = find(s, 'reread');
  assert.ok(f);
  assert.equal(f.wastedCalls, 1);
  assert.equal(f.example, 'Read ~/dev/acme-api/README.md');
});

test('reread: a read after an edit to that file is not a reread', () => {
  const read = { calls: [{ name: 'Read', input: { file_path: 'src/a.js' } }] };
  const edit = { calls: [{ name: 'Edit', input: { file_path: 'src/a.js', old_string: 'a', new_string: 'b' } }] };
  assert.equal(find(scan(claude([read, edit, read])), 'reread'), undefined);
});

test('oversized_output: a huge result is charged the cache reads it causes on later requests', () => {
  const big = 'x'.repeat(48000); // 12k tokens at ~4 chars a token
  const steps = [bash('cat build.log', undefined, { out: big }), {}, {}, {}];
  const s = scan(claude(steps));
  const f = find(s, 'oversized_output');
  assert.ok(f);
  // 3 later requests each reread 12k tokens from cache at $0.20/MTok.
  close(f.wastedCost - 0, 12000 * 3 * 0.20 / 1e6, 'carry cost');
  assert.equal(f.wastedTokens, 36000);
});

// ---------------------------------------------------------- formulas -----
test('idle_cache_rebuild: write premium over a cache read, after a gap longer than the cache lifetime', () => {
  const s = scan(claude([
    { min: 0, usage: { input_tokens: 10, cache_read_input_tokens: 5000, output_tokens: 10 } },
    // 2 hours later, 30k tokens written to the 1-hour cache again.
    { min: 120, usage: { input_tokens: 10, cache_read_input_tokens: 0, output_tokens: 10, cache_creation: { ephemeral_1h_input_tokens: 30000, ephemeral_5m_input_tokens: 0 } } },
  ]));
  assert.equal(s.totals.idleCount, 1);
  // Opus 5.5: 1h write = 2 x $4, cache read $0.20.
  close(s.totals.idleCost, (30000 * 2 * 4 - 30000 * 0.20) / 1e6, 'idle cost');
  assert.equal(s.totals.idleTokens, 30000);
  assert.ok(find(s, 'idle_cache_rebuild'));
});

test('idle_cache_rebuild: a 5-minute write after a 30-minute gap counts; a 1-hour write after 30 minutes does not', () => {
  const run = (cw) => scan(claude([
    { min: 0 },
    { min: 30, usage: { input_tokens: 10, cache_read_input_tokens: 0, output_tokens: 10, cache_creation: cw } },
  ])).totals.idleCount;
  assert.equal(run({ ephemeral_5m_input_tokens: 25000 }), 1);
  assert.equal(run({ ephemeral_1h_input_tokens: 25000 }), 0);
  // Under IDLE_MIN_WRITE: too small to count.
  assert.equal(run({ ephemeral_5m_input_tokens: X.IDLE_MIN_WRITE - 1 }), 0);
});

test('long_context: the tokens past 200k, at the cache-read price', () => {
  const s = scan(claude([{ usage: { input_tokens: 1000, cache_read_input_tokens: 299000, output_tokens: 10 } }]));
  assert.equal(s.totals.longCount, 1);
  assert.equal(s.totals.longTokens, 300000 - X.LONG_CONTEXT);
  close(s.totals.longCost, 100000 * 0.20 / 1e6, 'long cost');
});

test('context costs leave out the share of a request already charged to wasted tool calls', () => {
  const usage = { input_tokens: 1000, cache_read_input_tokens: 299000, output_tokens: 10 };
  const s = scan(claude([{ usage, calls: [{ cmd: 'gh pr view 1 --body', err: 'unknown flag: --body' }, { cmd: 'ls' }] }]));
  // One of two calls was wasted, so half the long-context excess is left.
  assert.equal(s.totals.longTokens, 50000);
  close(s.totals.avoidableCost, s.totals.wastedCost + s.totals.idleCost + s.totals.longCost, 'avoidable = sum');
  assert.ok(s.totals.avoidableCost <= s.totals.cost);
});

test('spend: list prices per request, with Haiku 5.5 billed at its higher tier past 100k prompt tokens', () => {
  const small = scan(claude([{ usage: { input_tokens: 50000, cache_read_input_tokens: 0, output_tokens: 1000 } }], { model: 'claude-haiku-5-5' }));
  close(small.totals.cost, (50000 * 0.10 + 1000 * 0.50) / 1e6, 'haiku low tier');
  const big = scan(claude([{ usage: { input_tokens: 150000, cache_read_input_tokens: 0, output_tokens: 1000 } }], { model: 'claude-haiku-5-5' }));
  close(big.totals.cost, (150000 * 0.50 + 1000 * 2.50) / 1e6, 'haiku high tier');
});

test('prices: one dated table, cache reads match the published rates', () => {
  assert.match(X.PRICES_AS_OF, /^\d{4}-\d{2}-\d{2}$/);
  const p = (m) => X.priceFor(m);
  assert.deepEqual(p('claude-opus-5-5'), { input: 4, output: 20, cacheRead: 0.20 });
  assert.deepEqual(p('claude-sonnet-5-5'), { input: 2, output: 10, cacheRead: 0.10 });
  assert.deepEqual(p('claude-fable-5-2'), { input: 8, output: 40, cacheRead: 0.20 });
  assert.deepEqual(p('claude-fable-5-1'), { input: 10, output: 50, cacheRead: 0.25 });
  assert.deepEqual(p('claude-fable-5'), { input: 10, output: 50, cacheRead: 1 });
  assert.deepEqual(p('claude-opus-5'), { input: 5, output: 25, cacheRead: 0.50 });
  assert.deepEqual(p('claude-sonnet-4-5-20250929'), { input: 3, output: 15, cacheRead: 0.30 });
  assert.deepEqual(p('us.anthropic.claude-opus-4-1'), { input: 15, output: 75, cacheRead: 1.50 });
  assert.equal(p('gpt-5-codex'), null);
  assert.equal(p(''), null);
});

// -------------------------------------------------------------- Codex ----
test('Codex rollouts: tool-call findings in tokens, no dollars and no idle figures', () => {
  const s = scan(codex([
    { cmd: 'gh pr view 3 --body', out: 'unknown flag: --body', code: 1 },
    { cmd: 'gh pr view 3' },
  ]));
  assert.equal(s.harness, 'Codex');
  assert.equal(s.project, 'billing');
  assert.equal(s.totals.cost, 0);
  assert.equal(s.totals.idleCount, 0);
  const f = find(s, 'unknown_flag');
  assert.ok(f);
  assert.ok(f.wastedTokens > 0);
  assert.equal(f.wastedCost, 0);
});

test('aggregate: both harnesses, ranked by tokens when nothing is priced', () => {
  const r = report(codex([{ cmd: 'gh pr view 3 --body', out: 'unknown flag: --body', code: 1 }]));
  assert.deepEqual(r.harnesses, ['Codex']);
  assert.equal(r.totals.sessions, 1);
  assert.equal(r.items[0].rank, 1);
  const both = report(codex([{ cmd: 'ls' }]), claude([bash('ls')]));
  assert.deepEqual(both.harnesses.sort(), ['Claude Code', 'Codex']);
});

test('the per-kind breakdown counts each avoidable dollar once and sums to the total', () => {
  const dir = path.join(__dirname, 'fixtures', 'xray');
  const r = X.aggregate(fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => X.analyzeText(fs.readFileSync(path.join(dir, f), 'utf8'), f, f)));
  const sumCost = r.kinds.reduce((n, k) => n + k.cost, 0);
  const sumTok = r.kinds.reduce((n, k) => n + k.tokens, 0);
  close(Math.round(sumCost * 1e6), Math.round(r.totals.avoidableCost * 1e6), 'kinds cost');
  assert.ok(Math.abs(sumTok - r.totals.avoidableTokens) <= r.kinds.length, `kinds tokens ${sumTok} vs ${r.totals.avoidableTokens}`);
  // A call several rules match (denied, retried, rerun outside the sandbox) is in one kind only.
  const items = r.items.filter((i) => i.verb === 'curl' || i.tool === 'curl');
  assert.ok(items.length >= 2);
  assert.ok(r.items.reduce((n, i) => n + i.wastedCost, 0) > sumCost, 'items overlap; kinds must not');
});

test('the fixture transcripts the Playwright spec uploads are synthetic and produce findings', () => {
  const dir = path.join(__dirname, 'fixtures', 'xray');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
  assert.ok(files.length >= 2);
  const r = X.aggregate(files.map((f) => X.analyzeText(fs.readFileSync(path.join(dir, f), 'utf8'), f, f)));
  assert.deepEqual(r.harnesses.sort(), ['Claude Code', 'Codex']);
  assert.ok(r.totals.avoidableCost > 0);
  assert.ok(r.items.length >= 3);
});

// The sample X-ray: the page's "See a sample X-ray" button
// runs these files. They are built by scripts/build-xray-sample.js, and must
// show every section of the results with a believable spend.
test('the sample X-ray files match their generator and fill every section of the results', () => {
  const sample = require('../scripts/build-xray-sample.js');
  const built = sample.build();
  const dir = sample.OUT_DIR;
  const committed = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort();
  assert.deepEqual(committed, [...sample.SAMPLE_FILES].sort(), 'run node scripts/build-xray-sample.js');
  for (const f of committed) {
    assert.equal(fs.readFileSync(path.join(dir, f), 'utf8'), built[f], `${f} is stale: run node scripts/build-xray-sample.js`);
  }
  // The page fetches exactly these files.
  const page = fs.readFileSync(path.join(__dirname, '..', 'redesign', 'assets', 'js', 'xray-page.js'), 'utf8');
  const listed = page.match(/SAMPLE_FILES = \[([^\]]*)\]/);
  assert.ok(listed, 'SAMPLE_FILES not found in xray-page.js');
  assert.deepEqual(listed[1].match(/'[^']+'/g).map((s) => s.slice(1, -1)), sample.SAMPLE_FILES);

  const r = X.aggregate(committed.map((f) => X.analyzeText(built[f], f, f)));
  r.patch = X.patches(r);
  const T = r.totals;
  assert.deepEqual(r.harnesses, ['Claude Code']);
  assert.deepEqual(r.projects.map((p) => p.project), ['demo-app']);
  // The headline is thousands of dollars avoidable, a believable share of a
  // heavy week's spend, with a minority of calls wasted.
  assert.ok(T.avoidableCost >= 1000, `the headline should be thousands: ${T.avoidableCost}`);
  const share = T.avoidableCost / T.cost;
  assert.ok(share > 0.15 && share < 0.35, `avoidable share: ${share}`);
  assert.ok(T.wastedCalls > 0 && T.wastedCalls < T.toolCalls / 6, `wasted calls: ${T.wastedCalls} of ${T.toolCalls}`);
  assert.ok(T.idleCount > 0 && T.idleCost > 100, 'contexts rebuilt after idle');
  assert.ok(T.longCount > 0 && T.longCost > 100, 'stretches past 200k');
  assert.equal(r.days.length, 5, 'a working week');
  for (const k of ['unknown_flag', 'command_not_found', 'edit_mismatch', 'poll_loop', 'call_run', 'reread', 'sandbox_escalation', 'oversized_output']) {
    assert.ok(r.items.some((i) => i.kind === k), `no ${k} finding`);
  }
  assert.ok(r.items.some((i) => i.kind === 'unknown_flag' && i.fromInstructions), 'no finding the instructions caused');
  // Small enough to send to a phone once gzipped.
  const raw = committed.reduce((n, f) => n + Buffer.byteLength(built[f]), 0);
  const gz = committed.reduce((n, f) => n + require('node:zlib').gzipSync(built[f]).length, 0);
  assert.ok(raw < 6e6 && gz < 450e3, `sample size: ${raw} raw, ${gz} gzipped`);
  assert.ok(r.patch.claudeMd, 'no CLAUDE.md patch');
  // One planted fake secret, masked.
  assert.equal(r.exposures.length, 1);
  assert.equal(r.exposures[0].type, 'github_token');
  assert.deepEqual(r.exposures[0].fingerprints, ['ghp_… (40 chars)']);
  assert.ok(!JSON.stringify(r).includes(sample.FAKE_GITHUB_TOKEN), 'the token reached the results unmasked');
  // Obviously synthetic: user jane, project demo-app, nobody else's paths.
  for (const f of committed) {
    const text = built[f];
    assert.ok(text.startsWith('# Sample transcript'), `${f} is not labeled as a sample`);
    const homes = new Set(text.match(/\/(?:Users|home)\/[^/"]+/g));
    assert.deepEqual([...homes], ['/Users/jane'], `${f}: ${[...homes]}`);
  }
});

// ------------------------------------------------------------ masking ----
test('examples never carry secrets, emails or home paths', () => {
  const secrets = [
    'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4',
    'sk-ant-' + 'api03-abcdefghijklmnopqrstuv',
    'AKIA' + 'ABCDEFGHIJKLMNOP',
    'xoxb-' + '1234567890-abcdefghij',
    'glpat-' + 'abcdefghij0123456789',
  ];
  const cmds = [
    `curl -H "Authorization: Bearer ${secrets[0]}" https://api.example.com/x?token=abc`,
    `ANTHROPIC_API_KEY=${secrets[1]} gh pr view 1 --body`,
    `aws s3 ls --profile prod # ${secrets[2]}`,
    `gh api --header ${secrets[3]} repos/x/y --body`,
    `git push https://oauth2:${secrets[4]}@gitlab.example.com/x.git --body`,
    'git clone https://jane:hunter2@git.example.com/x.git --body',
    'git log --author jane.doe@example.com --body',
    'cat /Users/jane/secret-project/notes.txt --body',
    'ls /home/sam/clients/bigco --body',
    "psql -c 'select * from users where email = $$x$$' --body",
  ];
  for (const cmd of cmds) {
    const s = scan(claude([bash(cmd, 'unknown flag: --body')]));
    for (const f of s.findings) {
      const eg = f.example;
      for (const sec of secrets) assert.ok(!eg.includes(sec), `secret in example: ${eg}`);
      assert.ok(!/[^*\s]@[a-z0-9.-]+\.[a-z]{2,}/i.test(eg.replace(/<email>/g, '')), `email or URL login in example: ${eg}`);
      assert.ok(!eg.includes('jane.doe'), `email in example: ${eg}`);
      assert.ok(!/\/(Users|home)\//.test(eg), `home path in example: ${eg}`);
      assert.ok(!eg.includes('select * from'), `quoted text in example: ${eg}`);
      assert.ok(eg.length <= 160);
    }
  }
});

test('file paths in examples hide the home folder and emails', () => {
  assert.equal(X.maskPath('/Users/jane/dev/app/a.js'), '~/dev/app/a.js');
  assert.equal(X.maskPath('/home/sam/x'), '~/x');
  assert.equal(X.maskPath('C:\\Users\\jane\\dev\\a.js'), '~\\dev\\a.js');
  assert.equal(X.maskPath('/tmp/jane.doe@example.com/a'), '/tmp/<email>/a');
});

// Claude Code names folders after the working folder with every non-letter,
// non-digit turned into "-", so the home folder also appears dashed inside
// other paths, such as its per-session scratch folder.
const SCRATCH = '/private/tmp/claude/claude-501/-Users-jane-dev-api/scratchpad/notes.md';
const DOTTED_SCRATCH = '/private/tmp/claude/claude-501/-Users-jane-doe-dev-api/scratchpad';

test('file paths in examples hide the home folder in its dashed form too', () => {
  // The session's home is known from its working folder: masked exactly.
  assert.equal(X.maskPath(SCRATCH, '/Users/jane/dev/api'), '/private/tmp/claude/claude-501/~-dev-api/scratchpad/notes.md');
  assert.equal(X.maskPath('/tmp/claude/-home-sam-work/x', '/home/sam/work'), '/tmp/claude/~-work/x');
  // A name with "." or "-" is masked whole, with no tail left behind.
  assert.equal(X.maskPath(DOTTED_SCRATCH + '/a.md', '/Users/jane.doe/dev/api'), '/private/tmp/claude/claude-501/~-dev-api/scratchpad/a.md');
  assert.equal(X.maskPath('/tmp/claude/-Users-jane-doe-x/a', '/Users/jane-doe'), '/tmp/claude/~-x/a');
  // Another user's dashed folder isn't partly masked.
  assert.equal(X.maskPath('/tmp/claude/-Users-janet-dev/a', '/Users/jane/dev'), '/tmp/claude/-Users-janet-dev/a');
  // Windows (C:\Users\jane is C--Users-jane by the same rule).
  assert.equal(X.maskPath('C:\\tmp\\C--Users-jane-dev\\a', 'C:\\Users\\jane\\dev'), 'C:\\tmp\\~-dev\\a');
  // No working folder: the whole dashed folder name is masked.
  assert.equal(X.maskPath(SCRATCH), '/private/tmp/claude/claude-501/~/scratchpad/notes.md');
  assert.equal(X.maskPath(DOTTED_SCRATCH + '/a.md'), '/private/tmp/claude/claude-501/~/scratchpad/a.md');
  assert.equal(X.maskPath('/tmp/claude/-home-sam-work/x', '/srv/app'), '/tmp/claude/~/x');
  assert.equal(X.maskPath('/tmp/C--Users-jane-dev/a'), '/tmp/~/a');
});

test('commands and labels hide the dashed home folder', () => {
  assert.equal(X.mask('cat ' + SCRATCH, '/Users/jane/dev/api'), 'cat /private/tmp/claude/claude-501/~-dev-api/scratchpad/notes.md');
  assert.equal(X.mask('cat ' + SCRATCH), 'cat /private/tmp/claude/claude-501/~/scratchpad/notes.md');
  assert.equal(X.mask('ls /tmp/-Users-janet-dev', '/Users/jane'), 'ls /tmp/-Users-janet-dev');
  // Words that only look like the pattern are kept.
  assert.equal(X.mask('git checkout feature-home-page'), 'git checkout feature-home-page');
  assert.equal(X.scrubLabel('-Users-jane-dev-api', '/Users/jane/dev/api'), '~-dev-api');
  assert.equal(X.scrubLabel('-Users-jane-dev-api'), '~');
  assert.equal(X.scrubLabel('open -Users-jane-doe-dev-api failed', '/Users/jane.doe'), 'open ~-dev-api failed');
});

test('finding examples and exposures never carry the dashed home folder', () => {
  const edit = { name: 'Edit', input: { file_path: DOTTED_SCRATCH + '/plan.md', old_string: 'a', new_string: 'b' }, err: 'String to replace not found in file.' };
  const read = { name: 'Read', input: { file_path: DOTTED_SCRATCH + '/.env' }, out: 'PORT=3000' };
  const a = scan(claude([{ calls: [edit] }, { calls: [read] }], { cwd: '/Users/jane.doe/dev/api' }), 'a.jsonl');
  assert.equal(find(a, 'edit_mismatch').example, 'Edit /private/tmp/claude/claude-501/~-dev-api/scratchpad/plan.md');
  // Each session masks its own home: in a session whose home is /Users/jane,
  // another user's -Users-janet folder is left whole.
  const other = { name: 'Edit', input: { file_path: '/tmp/claude/-Users-janet-dev/plan.md', old_string: 'a', new_string: 'b' }, err: 'String to replace not found in file.' };
  const b = scan(claude([{ calls: [other] }], { cwd: '/Users/jane/web' }), 'b.jsonl');
  assert.equal(find(b, 'edit_mismatch').example, 'Edit /tmp/claude/-Users-janet-dev/plan.md');
  const r = X.aggregate([a, b]);
  const shown = JSON.stringify([r.items, r.exposures]);
  assert.ok(!/-Users-jane-doe|jane\.doe/.test(shown), 'dashed home in report: ' + shown);
  assert.deepEqual(r.exposures.find((e) => e.kind === 'sensitive_file_read').fingerprints,
    ['/private/tmp/claude/claude-501/~-dev-api/scratchpad/.env']);
});

test('project names drop the home folder from Claude Code folder names', () => {
  const s = X.analyzeText(claude([bash('ls')]).replace(/"cwd":"[^"]*",/g, ''), 'a.jsonl', '-Users-jane-dev-acme-api/a.jsonl');
  assert.equal(s.project, 'dev-acme-api');
});

// ------------------------------------------------------------ patches ----
const rejected = (cmd) => bash(cmd, "The user doesn't want to proceed with this tool use. The tool use was rejected.");

test('settings patch: suggests allowing only read-only commands, never rm, git push or other writes', () => {
  const writes = ['rm -rf build', 'git push origin main', 'git reset --hard', 'kubectl delete pod web-1', 'gh pr merge 4',
    'aws s3 rm s3://b/k', 'aws secretsmanager get-secret-value --secret-id x', 'gh api -X DELETE repos/a/b', 'docker rm web',
    'npm publish', 'terraform apply', 'curl -X POST https://example.com', 'mv a b', 'chmod 777 x'];
  const reads = ['gh pr view 4', 'git status', 'kubectl get pods', 'ls -la'];
  const steps = [];
  for (const cmd of [...writes, ...reads]) { steps.push(rejected(cmd)); steps.push(bash('true')); }
  const r = report(claude(steps));
  const allow = [...r.patch.settings.matchAll(/"Bash\(([^"]+):\*\)"/g)].map((m) => m[1]);
  assert.deepEqual(allow.sort(), ['gh pr view', 'git status', 'kubectl get', 'ls'].sort());
  for (const v of allow) assert.ok(X.isReadOnly(v), v);
  for (const w of ['rm', 'git push', 'git reset', 'kubectl delete', 'gh pr merge', 'aws s3 rm', 'gh api', 'docker rm', 'npm publish', 'terraform apply', 'curl', 'mv', 'chmod']) {
    assert.ok(!allow.includes(w), `suggested allowing ${w}`);
    assert.equal(X.isReadOnly(w), false, w);
  }
  // Writes are listed as "not suggested", outside the JSON.
  assert.match(r.patch.settings, /Not suggested[\s\S]*git push/);
  assert.equal(X.isReadOnly('aws secretsmanager get-secret-value'), false);
});

test('settings patch: a sandbox denial is a sandbox change, not an allow rule', () => {
  const r = report(claude([
    bash('docker ps', 'Operation not permitted'), bash('docker ps', 'Operation not permitted'), bash('docker ps', 'Operation not permitted'),
  ]));
  assert.ok(!/"Bash\(docker/.test(r.patch.settings));
  assert.match(r.patch.settings, /sandbox denied these/);
});

test('CLAUDE.md patch: built from what the sessions prove', () => {
  const r = report(claude([
    bash('gh pr view 1 --body', 'unknown flag: --body'), bash('ls'),
    bash('gh pr view 2 --body', 'unknown flag: --body'), bash('ls'),
    bash('timeout 5 make', 'zsh: command not found: timeout'), bash('ls'),
    bash('timeout 5 make', 'zsh: command not found: timeout'), bash('ls'),
    bash('sleep 20 && gh run view 1'), bash('sleep 20 && gh run view 1'),
  ]));
  const md = r.patch.claudeMd;
  assert.match(md, /^## Tool use/);
  assert.match(md, /`gh pr view` has no `--body` flag/);
  assert.match(md, /macOS has no `timeout`/);
  assert.match(md, /Do not sleep in one call and check in the next/);
  assert.ok(md.includes(X.VERSION));
});

test('CLAUDE.md patch: GNU sed on macOS is named plainly', () => {
  const err = 'sed: 1: "notes.txt": invalid command code n';
  const r = report(claude([bash("sed -i 's/a/b/' notes.txt", err), bash('ls'), bash("sed -i 's/c/d/' notes.txt", err), bash('ls')]));
  const f = r.items.find((it) => it.verb === 'sed');
  assert.ok(f, r.items.map((i) => i.kind + ':' + i.verb).join());
  assert.equal(f.fixKind, 'Platform difference');
  assert.match(r.patch.claudeMd, /BSD `sed` on macOS takes `sed -i '' 's\/a\/b\/' file`/);
  assert.match(r.patch.claudeMd, /perl -pi -e/);
});

test('habits: idle rebuilds and long sessions become advice for people, not files', () => {
  const r = report(claude([
    { min: 0 },
    { min: 200, usage: { input_tokens: 10, cache_read_input_tokens: 250000, output_tokens: 10, cache_creation: { ephemeral_1h_input_tokens: 30000 } } },
  ]));
  assert.equal(r.patch.habits.length, 2);
  assert.match(r.patch.habits[0], /\/clear/);
  assert.match(r.patch.habits[1], /new session for each task/);
});

test('every finding has a fix and a known kind', () => {
  const r = report(claude([
    bash('gh pr frobnicate', 'unknown command "frobnicate" for "gh pr"'),
    bash('gh pr view 1 --body', 'unknown flag: --body'),
    bash('timeout 1 x', 'zsh: command not found: timeout'),
    bash('sleep 5 && ls'),
    { calls: [{ name: 'Edit', input: { file_path: 'a', old_string: 'a', new_string: 'b' }, err: 'String to replace not found' }] },
  ]));
  for (const it of r.items) {
    assert.ok(X.KIND[it.kind], it.kind);
    assert.ok(it.fix && it.fixKind, it.kind);
  }
});

test('garbage lines and non-transcript files are skipped, not fatal', () => {
  const s = scan('not json\n{"broken": \n' + JSON.stringify({ hello: 'world' }) + '\n');
  assert.equal(s.totals.toolCalls, 0);
  assert.equal(X.aggregate([s]).totals.sessions, 0);
});

// ------------------------------------------- review follow-ups --
test('a secret in a command name never reaches finding titles, tickets or the patch', () => {
  const key = 'sk-ant-' + 'api03-abcdefghijklmnopqrstuvwxyz012345';
  const mail = 'jane.doe@example.com';
  const r = report(claude([
    bash(`${key} curl https://x`, `zsh: command not found: ${key.slice(0, 40)}`), bash('ls'),
    bash(`${key} curl https://x`, `zsh: command not found: ${key.slice(0, 40)}`), bash('ls'),
    { calls: [{ name: 'mcp__tracker__get_issue', input: { id: 1 }, err: `failed for ${mail} at /Users/jane/x` }] },
    { calls: [{ name: 'mcp__tracker__get_issue', input: { id: 1 }, err: `failed for ${mail} at /Users/jane/x` }] },
  ]));
  const surfaces = [
    r.patch.claudeMd, r.patch.settings, r.patch.habits.join('\n'),
    ...r.items.map((it) => [it.tool, it.verb, it.detail, it.fix, it.example].join(' ')),
  ].join('\n');
  assert.ok(!surfaces.includes(key.slice(0, 16)), 'API key leaked');
  assert.ok(!surfaces.includes('jane.doe'), 'email leaked');
  assert.ok(!surfaces.includes('/Users/jane'), 'home path leaked');
  // A masked name is not written into the instructions file at all.
  assert.ok(!/\*\*\*/.test(r.patch.claudeMd), r.patch.claudeMd);
});

test('ordinary long tool names are kept; random-looking tokens are masked', () => {
  assert.equal(X.scrubLabel('get_pull_request_review_comments'), 'get_pull_request_review_comments');
  assert.equal(X.scrubLabel('deploy_preview_environment_status'), 'deploy_preview_environment_status');
  assert.equal(X.scrubLabel('run a8F3kD92mQ7xZ1pL0vB6nC4tY5wR'), 'run ***');
  assert.equal(X.scrubLabel('git clone https://me:pw@git.example.com/x'), 'git clone https://***@git.example.com/x');
});

test('a huge command (a long heredoc) is capped and scanned quickly', () => {
  const huge = 'cat <<EOF > out.txt\n' + 'x/'.repeat(1e6) + '\nEOF';
  const t0 = Date.now();
  const s = scan(claude([bash(huge, 'unknown flag: --nope'), bash(huge, 'unknown flag: --nope'), bash(huge)]));
  assert.ok(Date.now() - t0 < 2000, `scan took ${Date.now() - t0}ms`);
  assert.ok(s.findings.length > 0);
  const t1 = Date.now();
  X.mask('x'.repeat(2e6));
  X.mask('a/'.repeat(1e6));
  assert.ok(Date.now() - t1 < 1000, `mask took ${Date.now() - t1}ms`);
});

// ------------------------------------------------- exposures --
// Every value below is synthetic: AWS's documented example key, a Visa test
// card number, placeholder Corveil and GitHub tokens, and addresses on a
// made-up domain. Prefixes are split so no scanner reads this file as a leak.
const FAKE = {
  aws: 'AKIA' + 'IOSFODNN7EXAMPLE',
  corveil: 'sk-citadel-' + 'TESTTESTTEST0123456789',
  anthropic: 'sk-ant-' + 'api03-TESTtest0123456789abcdef',
  github: 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4',
  password: 'hunter2' + 'hunter2',
  dbPassword: 's3cret' + 'Passw0rd',
  email: 'pat.lee' + '@widgets.acme',
  ssn: '123-45-' + '6789',
  card: '4111 1111 ' + '1111 1111',
  cardBad: '4111 1111 ' + '1111 1112',
  pemBody: 'b3BlbnNzaC1rZXktdjEAAAAA' + 'Bm9uZQAAAARub25lAAAAAAAAAAEAAAAz',
};
const SECRET_VALUES = [FAKE.aws, FAKE.corveil, FAKE.anthropic, FAKE.github, FAKE.password, FAKE.dbPassword,
  FAKE.email, FAKE.ssn, FAKE.ssn.replace(/-/g, ''), FAKE.card, FAKE.card.replace(/ /g, ''), FAKE.pemBody];
const exp = (r, kind, type) => r.exposures.find((e) => e.kind === kind && (!type || e.type === type));
const call = (name, input, out, err) => ({ calls: [{ name, input, out, err }] });

test('exposure: secrets in commands the agent ran (inline key, export, --token=)', () => {
  const r = report(claude([
    bash(`AWS_ACCESS_KEY_ID=${FAKE.aws} aws s3 ls`),
    bash(`export DB_PASSWORD=${FAKE.dbPassword} && psql -c 'select 1'`),
    bash(`deploy --token=${FAKE.password} --env prod`),
    bash(`curl -H "Authorization: Bearer ${FAKE.corveil}" https://gw.example.com/v1/models`),
  ]));
  assert.equal(exp(r, 'secret_in_command', 'aws_access_key').values, 1);
  assert.equal(exp(r, 'secret_in_command', 'credential').values, 2);
  assert.equal(exp(r, 'secret_in_command', 'corveil_key').values, 1, 'a Corveil gateway key is named as one');
  assert.equal(exp(r, 'secret_in_command', 'aws_access_key').fingerprints[0], 'AKIA… (20 chars)');
});

test('exposure: secrets in tool output (cat .env, printenv, gh auth token)', () => {
  const r = report(claude([
    bash('cat .env', undefined, { out: `DB_PASSWORD=${FAKE.dbPassword}\nNODE_ENV=production\n` }),
    bash('printenv', undefined, { out: `HOME=/home/sam\nANTHROPIC_API_KEY=${FAKE.anthropic}\n` }),
    bash('gh auth token', undefined, { out: FAKE.github + '\n' }),
  ]));
  assert.equal(exp(r, 'secret_in_output', 'credential').values, 1);
  assert.equal(exp(r, 'secret_in_output', 'anthropic_key').values, 1);
  assert.equal(exp(r, 'secret_in_output', 'github_token').values, 1);
});

test('exposure: a secret past the 8 KiB the waste rules keep is still found', () => {
  const out = 'x'.repeat(20 * 1024) + `\nAWS_ACCESS_KEY_ID=${FAKE.aws}\n`;
  const r = report(claude([bash('printenv', undefined, { out })]));
  assert.ok(exp(r, 'secret_in_output', 'aws_access_key'));
  const past = 'x'.repeat(X.EXPOSURE_CAP + 10) + FAKE.aws;
  assert.ok(!exp(report(claude([bash('printenv', undefined, { out: past })])), 'secret_in_output'), 'scan is capped at EXPOSURE_CAP');
});

test('exposure: reads of files that hold secrets, but not templates or failed reads', () => {
  const r = report(claude([
    call('Read', { file_path: '/Users/jane/dev/app/.env' }, 'PORT=3000'),
    call('Read', { file_path: '/Users/jane/.ssh/id_ed25519' }, 'ok'),
    call('Read', { file_path: '/Users/jane/.ssh/id_ed25519.pub' }, 'ok'),
    call('Read', { file_path: '/Users/jane/dev/app/.env.example' }, 'PORT='),
    call('Read', { file_path: '/Users/jane/dev/app/.env.local' }, undefined, 'File does not exist.'),
    bash('cat ~/.aws/credentials'),
    bash('head -5 certs/server.key && grep registry .npmrc'),
    bash('cat ~/.netrc', 'cat: /home/sam/.netrc: No such file or directory'),
    bash('cp .env.example .env'),
  ]));
  const files = r.exposures.filter((e) => e.kind === 'sensitive_file_read');
  assert.deepEqual(files.map((e) => e.type).sort(), ['aws_credentials', 'env_file', 'key_file', 'npmrc', 'ssh_file']);
  assert.deepEqual(exp(r, 'sensitive_file_read', 'env_file').fingerprints, ['~/dev/app/.env'], 'paths hide the home folder');
  assert.deepEqual(exp(r, 'sensitive_file_read', 'ssh_file').fingerprints, ['~/.ssh/id_ed25519']);
});

test('exposure: a secret written into a file (Write content, Edit and MultiEdit new text)', () => {
  const r = report(claude([
    call('Write', { file_path: '/x/config.js', content: `export const key = "${FAKE.corveil}";\n` }, 'ok'),
    call('Edit', { file_path: '/x/.env', old_string: 'API_KEY=', new_string: `API_KEY=${FAKE.anthropic}` }, 'ok'),
    call('MultiEdit', { file_path: '/x/a.yml', edits: [{ old_string: 'a', new_string: `password: "${FAKE.password}"` }] }, 'ok'),
    // The old text being replaced is not what was written.
    call('Edit', { file_path: '/x/b.js', old_string: FAKE.github, new_string: 'process.env.GITHUB_TOKEN' }, 'ok'),
  ]));
  assert.equal(exp(r, 'secret_in_file', 'corveil_key').values, 1);
  assert.equal(exp(r, 'secret_in_file', 'anthropic_key').values, 1);
  assert.equal(exp(r, 'secret_in_file', 'credential').values, 1);
  assert.ok(!exp(r, 'secret_in_file', 'github_token'), 'removed text is not a write');
});

test('exposure: personal data in prompts and tool output; a card that fails Luhn is not reported', () => {
  const r = report(claude([
    bash('psql -c "select * from customers limit 1"', undefined, { out: `id | email | ssn | card\n1 | ${FAKE.email} | ${FAKE.ssn} | ${FAKE.card}\n2 | x | 000-12-3456 | ${FAKE.cardBad}\n` }),
  ], { instructions: `Customer ${FAKE.email} says card ${FAKE.cardBad} was charged twice; order 4111111111111112.` }));
  assert.equal(exp(r, 'pii_in_output', 'email').values, 1);
  assert.equal(exp(r, 'pii_in_output', 'ssn').values, 1, 'area 000 is never issued');
  assert.equal(exp(r, 'pii_in_output', 'card').values, 1, 'only the Luhn-valid card');
  assert.equal(exp(r, 'pii_in_prompt', 'email').values, 1);
  assert.ok(!exp(r, 'pii_in_prompt', 'card'), 'Luhn-failing numbers are not cards');
  assert.equal(exp(r, 'pii_in_output', 'ssn').fingerprints[0], '***-**-****');
});

test('exposure: placeholders, variable references, paths and example addresses are not reported', () => {
  const r = report(claude([
    bash('export API_KEY=your-api-key-here1 && GH_TOKEN=$(gh auth token) gh pr list'),
    bash('GOOGLE_APPLICATION_CREDENTIALS=/etc/creds/sa1.json gcloud auth list'),
    bash('echo sk-ant-' + 'xxxxxxxxxxxxxxxxxxxx'),
    bash('git log -1', undefined, { out: 'Author: Bot <noreply@anthropic.com>\nCo-Authored-By: Dev <dev@example.com>\nicon@2x.png' }),
    bash('npm view desk-top-application-framework-x1'),
    bash('date +%s%3N', undefined, { out: '1763750000000' }),
  ]));
  assert.deepEqual(r.exposures.map((e) => e.kind + ':' + e.type), []);
});

test('exposure: secret in a prompt; Codex output and commands are scanned too', () => {
  const r = report(claude([bash('ls')], { instructions: `Use this key: ${FAKE.anthropic}` }));
  assert.equal(exp(r, 'secret_in_prompt', 'anthropic_key').values, 1);
  const c = report(codex([{ cmd: `AWS_ACCESS_KEY_ID=${FAKE.aws} aws sts get-caller-identity`, out: `{"Account":"1"}\nexport DB_PASSWORD=${FAKE.dbPassword}` }]));
  assert.ok(exp(c, 'secret_in_command', 'aws_access_key'));
  assert.ok(exp(c, 'secret_in_output', 'credential'), 'Codex output is read from its JSON envelope');
});

test('exposure: counts each value once per text, groups values across sessions, and names the files', () => {
  const s1 = claude([bash(`echo ${FAKE.aws} ${FAKE.aws}`), bash(`echo ${FAKE.aws}`)]);
  const s2 = claude([bash(`echo ${FAKE.aws}`)]);
  const r = X.aggregate([scan(s1, 'a1.jsonl'), scan(s2, 'b2.jsonl')]);
  const e = exp(r, 'secret_in_command', 'aws_access_key');
  assert.equal(e.occurrences, 3);
  assert.equal(e.values, 1);
  assert.equal(e.sessions, 2);
  assert.deepEqual(e.files, ['a1.jsonl', 'b2.jsonl']);
  assert.equal(r.exposureTotals.secrets, 1);
  assert.equal(r.exposureTotals.topType, 'aws_access_key');
  assert.ok(!('key' in e), 'the grouping hash stays out of the report');
});

test('exposure: never priced, and waste totals are the same with or without the exposed values', () => {
  const steps = (k, mail) => [
    bash(`gh pr view 1 --body ${k}`, 'unknown flag: --body'), bash('ls'),
    bash('cat .env.example', undefined, { out: `TOKEN=${k}\ncontact ${mail}` }),
    { min: 200, usage: { input_tokens: 10, cache_read_input_tokens: 250000, output_tokens: 10, cache_creation: { ephemeral_1h_input_tokens: 30000 } } },
  ];
  const plain = report(claude(steps('placeholder-value-aaaa', 'nobody-at-all')));
  const leaky = report(claude(steps(FAKE.github, FAKE.email)));
  assert.equal(plain.exposures.length, 0);
  assert.ok(leaky.exposures.length >= 2);
  assert.deepEqual(leaky.totals, plain.totals);
  assert.deepEqual(leaky.kinds, plain.kinds);
  assert.deepEqual(leaky.items.map((i) => [i.kind, i.wastedCost, i.wastedTokens]), plain.items.map((i) => [i.kind, i.wastedCost, i.wastedTokens]));
  for (const k of X.EXPOSURE_KINDS) assert.ok(!leaky.items.some((i) => i.kind === k), `${k} is not a waste finding`);
});

test('exposure: no output field carries a fixture secret (findings, examples, exposures, tickets, patch)', () => {
  const r = report(claude([
    bash(`AWS_ACCESS_KEY_ID=${FAKE.aws} aws s3 ls --nope`, 'unknown flag: --nope'), bash('ls'),
    bash(`AWS_ACCESS_KEY_ID=${FAKE.aws} aws s3 ls --nope`, 'unknown flag: --nope'), bash('ls'),
    bash(`deploy --password ${FAKE.password} --corveil ${FAKE.corveil}`, 'unknown flag: --corveil'),
    bash('printenv', undefined, { out: `ANTHROPIC_API_KEY=${FAKE.anthropic}\nDB_PASSWORD=${FAKE.dbPassword}\n${FAKE.github}` }),
    call('Read', { file_path: '/Users/jane/.ssh/id_rsa' }, `-----BEGIN OPENSSH PRIVATE KEY-----\n${FAKE.pemBody}\n-----END OPENSSH PRIVATE KEY-----`),
    call('Write', { file_path: '/x/.env', content: `TOKEN=${FAKE.corveil}\n` }, 'ok'),
    bash('psql -c "select 1"', undefined, { out: `${FAKE.email} ${FAKE.ssn} ${FAKE.card}` }),
  ], { instructions: `My card is ${FAKE.card} and my SSN is ${FAKE.ssn}; mail ${FAKE.email}` }));
  assert.ok(r.exposures.length >= 8, r.exposures.map((e) => e.kind + ':' + e.type).join());
  const surfaces = [JSON.stringify(r), ...r.exposures.map((e) => X.exposureTicket(e))].join('\n');
  for (const v of SECRET_VALUES) assert.ok(!surfaces.includes(v), `fixture value leaked: ${v.slice(0, 6)}…`);
  for (const v of [FAKE.aws, FAKE.corveil, FAKE.anthropic, FAKE.github]) assert.ok(!surfaces.includes(v.slice(0, 12)), 'more than a prefix leaked');
  assert.ok(!surfaces.includes('pat.lee@'), 'email leaked');
});

test('exposure: the call to action names the PII filter for personal data only', () => {
  const r = report(claude([
    bash(`echo ${FAKE.aws}`),
    bash('cat .env', undefined, { out: `${FAKE.email}` }),
  ]));
  for (const e of r.exposures) {
    assert.ok(e.fix && e.fixKind, e.kind);
    assert.ok(X.KIND[e.kind] && X.KIND[e.kind].group === 'Exposure', e.kind);
    if (e.pii) assert.match(e.fix, /PII filter/);
    else assert.ok(!/PII filter|gateway|Corveil/.test(e.fix), `${e.kind} must not claim the gateway blocks it: ${e.fix}`);
    if (e.secret) assert.match(e.fix, /model provider[\s\S]*Rotate it/);
  }
  const t = X.exposureTicket(exp(r, 'secret_in_command'));
  assert.match(t, /^## Exposed in agent transcripts: Secret in a command the agent ran \(AWS access key\)/);
  assert.match(t, /Values \(masked\): AKIA… \(20 chars\)/);
  assert.ok(t.includes(X.VERSION));
});

test('exposure: a large transcript full of near-misses scans quickly', () => {
  const noisy = ('API_KEY_' + 'A'.repeat(70) + ' sk-' + 'a-'.repeat(40) + ' 4111-1111-1111 ' + 'a@b'.repeat(50) + '\n').repeat(400);
  const t0 = Date.now();
  const r = report(claude(Array.from({ length: 30 }, () => bash('printenv', undefined, { out: noisy }))));
  assert.ok(Date.now() - t0 < 3000, `scan took ${Date.now() - t0}ms`);
  assert.ok(Array.isArray(r.exposures));
});

test('exposure: a read with no result (an interrupted session) exposed nothing', () => {
  const lines = claude([call('Read', { file_path: '/Users/jane/dev/app/.env' }, 'ok')]).split('\n').filter(Boolean);
  // Drop the tool_result line: the session ended before the read came back.
  const r = report(lines.filter((l) => !l.includes('"tool_result"')).join('\n') + '\n');
  assert.equal(r.totals.toolCalls, 1);
  assert.ok(!exp(r, 'sensitive_file_read'), 'no result, no exposure');
});

test('exposure: topType is the most serious type found, not the most frequent', () => {
  const mails = Array.from({ length: 50 }, (_, i) => `user${i}` + '@widgets.acme').join(' ');
  const r = report(claude([bash(`echo ${FAKE.aws}`), bash('psql -c "select 1"', undefined, { out: mails })]));
  assert.equal(exp(r, 'pii_in_output', 'email').values, 50);
  assert.equal(r.exposureTotals.topType, 'aws_access_key');
});

// ------------------------------------------------ api-request-blob lines --
// Claude Code 2.1 writes `api-request-blob` lines: copies of the messages sent
// in each API request, with no timestamp, id or usage. This adds them the way
// Claude Code does: before each model request, one blob line per message in
// the conversation so far, plus one for the system prompt.
function withBlobs(text, system = 'You are a coding agent.') {
  const out = [];
  const sent = [];
  const blob = (message) => JSON.stringify({ type: 'api-request-blob', sessionId: 'sess-0001', hash: `h${out.length}`, message });
  for (const line of text.split('\n').filter(Boolean)) {
    const o = JSON.parse(line);
    if (o.type === 'assistant') {
      out.push(blob({ role: 'system', content: [{ type: 'text', text: system }] }));
      for (const m of sent) out.push(blob(m));
    }
    out.push(line);
    if (o.message) sent.push({ role: o.message.role, content: o.message.content });
  }
  return out.join('\n') + '\n';
}

const blobSteps = () => [
  bash('ls --nope', 'ls: unrecognized option --nope'),
  bash('ls'),
  bash('npm test', 'Operation not permitted'),
  bash('npm test', undefined, { input: { command: 'npm test', dangerouslyDisableSandbox: true } }),
  call('Read', { file_path: '/Users/example/dev/app/README.md' }, 'readme'),
  call('Read', { file_path: '/Users/example/dev/app/README.md' }, 'readme'),
  call('Read', { file_path: '/Users/example/dev/app/README.md' }, 'readme'),
  ...[1, 2, 3, 4, 5, 6].map((n) => bash(`gh issue view ${n}`)),
  bash(`AWS_ACCESS_KEY_ID=${FAKE.aws} aws s3 ls`),
  bash('cat .env', undefined, { out: `DB_PASSWORD=${FAKE.dbPassword}\n` }),
  call('Write', { file_path: '/Users/example/dev/app/config.js', content: `export const key = "${FAKE.corveil}";\n` }, 'ok'),
];

test('api-request-blob lines add no call, request, finding or exposure occurrence', () => {
  const plain = claude(blobSteps(), { instructions: `Fix the tests. Contact ${FAKE.email} if stuck.` });
  const blobbed = withBlobs(plain);
  assert.ok(blobbed.includes('"role":"assistant","content":[{"type":"tool_use"'), 'an assistant blob repeats a tool_use');
  assert.ok(blobbed.includes('"role":"user","content":[{"type":"tool_result"'), 'a user blob repeats a tool_result');
  const a = report(plain);
  const b = report(blobbed);
  assert.ok(a.totals.toolCalls > 0 && a.totals.wastedCalls > 0 && a.totals.escalatedCalls > 0, 'the transcript has calls, waste and escalations');
  for (const k of ['reread', 'call_run', 'sandbox_escalation']) assert.ok(a.items.some((i) => i.kind === k), `${k} is found`);
  assert.deepEqual(b.totals, a.totals);
  assert.deepEqual(b.kinds, a.kinds);
  assert.deepEqual(b.items.map((i) => [i.kind, i.tool, i.verb, i.occurrences, i.wastedCalls, i.wastedCost]),
    a.items.map((i) => [i.kind, i.tool, i.verb, i.occurrences, i.wastedCalls, i.wastedCost]));
  assert.ok(a.exposures.length >= 4, 'the transcript has exposures');
  assert.deepEqual(b.exposures, a.exposures, 'blob copies of exposed values add no occurrences');
  assert.deepEqual(b.exposureTotals, a.exposureTotals);
  assert.deepEqual(b.patch, a.patch);
});

test('api-request-blob lines: a value only a blob line carries is reported once', () => {
  // The system prompt reaches the model only through blob lines.
  const plain = claude([bash('ls'), bash('pwd'), bash('git status')]);
  const blobbed = withBlobs(plain, `Deploy key for this repo: ${FAKE.github}`);
  assert.equal((blobbed.match(new RegExp(FAKE.github, 'g')) || []).length, 3, 'the secret is in three blob lines');
  const a = report(plain);
  const b = report(blobbed);
  assert.ok(!exp(a, 'secret_in_prompt'));
  const e = exp(b, 'secret_in_prompt', 'github_token');
  assert.ok(e, 'a secret sent only in a blob line is still an exposure');
  assert.equal(e.values, 1);
  assert.equal(e.occurrences, 1, 'repeated blob copies count once');
  assert.deepEqual(b.totals, a.totals);
});

test('api-request-blob lines are skipped by type: Codex rollouts and id-less assistant lines are unchanged', () => {
  // A real assistant line with no id still opens a request; only the blob type is skipped.
  const noId = JSON.stringify({ type: 'assistant', timestamp: at(1), message: { role: 'assistant', model: 'claude-opus-5-5', usage: ZERO, content: [{ type: 'tool_use', id: 'tu_x', name: 'Bash', input: { command: 'ls' } }] } }) + '\n';
  assert.equal(scan(noId).totals.toolCalls, 1);
  assert.equal(scan(noId).totals.requests, 1);
  const c = codex([{ cmd: 'ls' }, { cmd: 'ls' }]);
  assert.deepEqual(scan(c).totals, scan(c + JSON.stringify({ type: 'api-request-blob', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'c0', name: 'shell', input: { command: 'ls' } }] } }) + '\n').totals);
});
