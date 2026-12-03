/* Tool-Call X-ray analyzer.
 *
 * Finds wasted tool calls in coding-agent transcripts (Claude Code session
 * JSONL, Codex rollout JSONL) with fixed rules, and prices them from the token
 * usage the transcript itself records. Also counts secrets and personal data
 * the transcripts show were sent to the model provider,
 * unpriced and apart from the waste. Pure functions, no network, no storage:
 * the same file always gives the same findings. Runs in a same-origin Web
 * Worker on /x-ray (xray-worker.js) and in Node for the unit tests
 * (tests/xray-analyzer.test.js).
 */
(function (root) {
  'use strict';

  // ---------------------------------------------------------------- kinds --
  const KIND = {
    unknown_command: { label: 'Command that does not exist', group: 'Errors' },
    unknown_flag: { label: 'Flag that does not exist', group: 'Errors' },
    invalid_field: { label: 'Field that does not exist', group: 'Errors' },
    command_not_found: { label: 'Tool not installed', group: 'Errors' },
    permission_denied: { label: 'Permission or sandbox denial', group: 'Errors' },
    edit_mismatch: { label: 'Edit that did not match the file', group: 'Errors' },
    tool_error: { label: 'Failed tool call', group: 'Errors' },
    retry: { label: 'Trial-and-error retries', group: 'Loops' },
    poll_loop: { label: 'Sleeping and polling', group: 'Loops' },
    sandbox_escalation: { label: 'Denied, then rerun outside the sandbox', group: 'Loops' },
    call_run: { label: 'Many calls for one answer', group: 'Loops' },
    reread: { label: 'Rereading an unchanged file', group: 'Context' },
    oversized_output: { label: 'Oversized output kept in context', group: 'Context' },
    idle_cache_rebuild: { label: 'Context rebuilt after idle', group: 'Context' },
    long_context: { label: 'Context past 200k, resent every turn', group: 'Context' },
    // Exposure kinds are counted, never priced: they are not
    // in the waste findings, totals or avoidable spend.
    secret_in_command: { label: 'Secret in a command the agent ran', group: 'Exposure' },
    secret_in_output: { label: 'Secret in tool output', group: 'Exposure' },
    secret_in_file: { label: 'Secret written into a file', group: 'Exposure' },
    secret_in_prompt: { label: 'Secret in a prompt', group: 'Exposure' },
    sensitive_file_read: { label: 'Read of a file that holds secrets', group: 'Exposure' },
    pii_in_prompt: { label: 'Personal data in a prompt', group: 'Exposure' },
    pii_in_output: { label: 'Personal data in tool output', group: 'Exposure' },
  };
  const EXPOSURE_KINDS = Object.keys(KIND).filter((k) => KIND[k].group === 'Exposure');
  // Kinds that are tool-call waste (the rest are context costs).
  const CONTEXT_KINDS = new Set(['idle_cache_rebuild', 'long_context']);

  // ------------------------------------------------------------ thresholds --
  const CALL_RUN_MIN = 5;          // consecutive calls on one retrieval verb
  const POLL_REPEAT_MIN = 3;       // identical command repeats…
  const POLL_REPEAT_GAP = 3;       // …with at most this many calls between
  const ESCALATION_LOOKBACK = 3;   // calls back to look for the denied attempt
  const REREAD_MIN = 2;            // the same unchanged read, this many times
  const OVERSIZED_CHARS = 40000;   // ~10k tokens in one tool result
  const CARRY_CAP = 100;           // later requests we charge a big result for
  const IDLE_MIN_WRITE = 20000;    // cache tokens rewritten after an idle gap
  const LONG_CONTEXT = 200000;     // context tokens past which a request pays the long-context tax
  const RESULT_TEXT_CAP = 8 * 1024;
  const INSTR_CAP = 512 * 1024;
  const EXAMPLE_MAX = 160;

  // --------------------------------------------------------------- prices --
  // USD per million tokens: input, output, cache read. Cache writes are 1.25x
  // input (5-minute TTL) and 2x input (1-hour TTL) on every model listed.
  // Source: https://platform.claude.com/docs/en/about-claude/pricing (Claude
  // API list prices). Update PRICES_AS_OF with the table; the page prints it.
  // `over` is a higher tier for prompts past `at` input tokens (cache reads
  // and writes count toward the prompt). Claude 4.6+ bills the full context
  // window at standard rates, so no other model has a long-context tier.
  // Models not listed (Codex's GPT models, retired Claude 3.x) are counted
  // in tokens only.
  const PRICES_AS_OF = '2026-11-20';
  const PRICES = [
    ['claude-fable-5-2', 8, 40, 0.20],
    ['claude-mythos-5-2', 8, 40, 0.20],
    ['claude-fable-5-1', 10, 50, 0.25],
    ['claude-mythos-5-1', 10, 50, 0.25],
    ['claude-fable-5', 10, 50, 1.0],
    ['claude-mythos-5', 10, 50, 1.0],
    ['claude-opus-5-5', 4, 20, 0.20],
    ['claude-opus-5', 5, 25, 0.50],
    ['claude-opus-4-8', 5, 25, 0.50],
    ['claude-opus-4-7', 5, 25, 0.50],
    ['claude-opus-4-6', 5, 25, 0.50],
    ['claude-opus-4-5', 5, 25, 0.50],
    ['claude-opus-4-1', 15, 75, 1.50],
    ['claude-opus-4', 15, 75, 1.50],
    ['claude-sonnet-5-5', 2, 10, 0.10],
    ['claude-sonnet-5', 2, 10, 0.20],
    ['claude-sonnet-4-6', 3, 15, 0.30],
    ['claude-sonnet-4-5', 3, 15, 0.30],
    ['claude-sonnet-4', 3, 15, 0.30],
    ['claude-haiku-5-5', 0.10, 0.50, 0.01, { at: 100000, input: 0.50, output: 2.50, cacheRead: 0.05 }],
    ['claude-haiku-4-5', 1, 5, 0.10],
  ];
  // The price for a model, and for one request when its prompt size is
  // known (a tiered model then gets the tier that request is billed at).
  function priceFor(model, promptTokens) {
    if (!model) return null;
    const m = String(model).toLowerCase().replace(/^(anthropic\.|us\.anthropic\.|eu\.anthropic\.|apac\.anthropic\.|global\.anthropic\.)/, '');
    for (const [prefix, input, output, cacheRead, over] of PRICES) {
      if (m === prefix || m.startsWith(prefix + '-') || m.startsWith(prefix + '@') || m.startsWith(prefix + '[')) {
        if (over && promptTokens > over.at) return { input: over.input, output: over.output, cacheRead: over.cacheRead };
        return { input, output, cacheRead };
      }
    }
    return null;
  }

  // ------------------------------------------------------------ shell verbs --
  const SHELL_TOOLS = new Set(['bash', 'shell', 'run_terminal_cmd', 'execute_command', 'run_command',
    'terminal', 'exec_command', 'local_shell', 'container.exec', 'powershell']);
  const READ_TOOLS = new Set(['read', 'read_file', 'view']);
  const WRITE_TOOLS = new Set(['edit', 'write', 'multiedit', 'notebookedit', 'str_replace_based_edit_tool',
    'apply_patch', 'write_file', 'edit_file', 'create_file']);
  const SEG_RE = /\|\||&&|[|&;\n]/;
  const ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
  const WRAPPERS = new Set(['env', 'sudo', 'command', 'nohup', 'time', 'exec']);
  const INCIDENTAL = new Set(['cd', 'pushd', 'popd', 'export', 'set', 'source', '.', 'echo', 'printf',
    'true', 'false', ':', 'sleep', 'unset', 'then', 'do', 'done', 'fi', 'else', 'until', 'while', 'for', 'if',
    '[', '[[', 'test', 'case', 'esac', 'wait', 'read', 'local', 'return', 'break', 'continue', 'exit', 'trap']);
  // A word that can name a command. Anything else (a flag, a number, the tail
  // of a $(…) substitution) means the segment's real command is elsewhere.
  const CMD_WORD = /^[A-Za-z_.~\/][\w.+~\/-]*$/;
  const VERB_DEPTH = {
    gh: 2, glab: 2, aws: 2, az: 2, gcloud: 3, git: 1, kubectl: 1, docker: 1, go: 1, npm: 1, pnpm: 1,
    yarn: 1, bun: 1, make: 1, terraform: 1, cargo: 1, brew: 1, helm: 1, npx: 1, uv: 1, pip: 1,
    poetry: 1, dotnet: 1, mvn: 1, gradle: 1, rails: 1, bundle: 1, flyctl: 1, vercel: 1, heroku: 1,
    wrangler: 1, supabase: 1, stripe: 1, jira: 2, acli: 2, linear: 1,
  };
  const NESTED = { 'git worktree': 2, 'git stash': 2, 'docker compose': 2, 'gh api': 1 };
  const VALUE_FLAGS = new Set(['-C', '-R', '--repo', '-c', '--git-dir', '--work-tree', '--profile',
    '--region', '--context', '-n', '--namespace', '--project', '--org']);
  const VERB_WORD = /^[a-z][a-z0-9_-]*$/;
  // Data-retrieval CLIs whose long runs mean "many calls for one answer".
  // Build, test and file tools iterate legitimately, so they are left out.
  const RUN_CLIS = new Set(['gh', 'glab', 'aws', 'gcloud', 'az', 'kubectl', 'jira', 'acli', 'linear',
    'stripe', 'heroku', 'flyctl', 'vercel', 'supabase', 'psql', 'mysql', 'sqlite3', 'redis-cli']);

  // MCP tools that look things up. Browser, computer-use and write tools take
  // many calls by nature, so their runs are not counted.
  const MCP_LOOKUP = /(^|[_-])(get|list|search|query|read|fetch|find|lookup|retrieve|describe)([_-]|$)/i;

  function words(seg) {
    const f = seg.trim().split(/\s+/).filter(Boolean);
    for (;;) {
      if (f.length && /^[({]/.test(f[0])) { f[0] = f[0].replace(/^[({]+/, ''); if (!f[0]) f.shift(); continue; }
      if (f.length && (ASSIGN_RE.test(f[0]) || WRAPPERS.has(f[0]))) { f.shift(); continue; }
      return f;
    }
  }
  const base = (w) => w.slice(w.lastIndexOf('/') + 1);
  function verbOf(cli, ws) {
    let depth = VERB_DEPTH[cli] || 0;
    if (!depth) return cli;
    const parts = [cli];
    for (let i = 1; i < ws.length && parts.length <= depth; i++) {
      const w = ws[i];
      if (w.startsWith('-')) { if (VALUE_FLAGS.has(w)) i++; continue; }
      if (!VERB_WORD.test(w)) break;
      parts.push(w);
      if (parts.length === 2 && NESTED[cli + ' ' + w] !== undefined) depth = NESTED[cli + ' ' + w];
    }
    return parts.join(' ');
  }
  // The command lines of a shell script, without heredoc bodies and quoted
  // text: their lines are data (a SQL query, a commit message), not commands.
  function stripBodies(cmd) {
    return cmd
      .replace(/<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?[^\n]*\n[\s\S]*?\n\s*\1\s*(?=\n|$)/g, ' <<HEREDOC ')
      .replace(/<<-?\s*['"]?[A-Za-z_][A-Za-z0-9_]*['"]?[^\n]*\n[\s\S]*$/, ' <<HEREDOC ')
      .replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/'[^']*'/g, "''");
  }
  function segmentsOf(cmd) { return stripBodies(cmd).split(SEG_RE); }
  function shellVerb(cmd, prefer) {
    let first = null;
    for (const seg of segmentsOf(cmd)) {
      const ws = words(seg);
      if (!ws.length) continue;
      if (!first) first = ws;
      const cli = base(ws[0]);
      if (prefer) { if (cli === prefer) return [cli, verbOf(cli, ws)]; continue; }
      if (INCIDENTAL.has(cli) || !CMD_WORD.test(ws[0]) || /^\d/.test(cli)) continue;
      return [cli, verbOf(cli, ws)];
    }
    if (prefer) return shellVerb(cmd, '');
    if (!first) return ['shell', 'shell'];
    const cli = base(first[0]);
    return [cli, cli];
  }
  const SLEEP_LOOP = /\b(until|while)\b[\s\S]*\bsleep\b/;
  // A call that sleeps and then checks once is a poll step: the agent will come
  // back for another. A loop that waits until ready in one call is the fix,
  // not the waste, so it does not count.
  function sleeps(cmd) {
    const body = stripBodies(cmd);
    if (SLEEP_LOOP.test(body) || /\bfor\b[\s\S]*\bsleep\b[\s\S]*\bdone\b/.test(body)) return false;
    return body.split(SEG_RE).some((s) => { const w = words(s); return w.length && base(w[0]) === 'sleep'; });
  }
  // The CLI whose subcommand an "unknown command" error names: the segment
  // that has that word as its first argument.
  function cliWithSub(cmd, sub) {
    for (const seg of segmentsOf(cmd)) {
      const ws = words(seg);
      if (ws.length > 1 && ws.slice(1, 3).includes(sub)) return base(ws[0]);
    }
    return '';
  }
  function cliWithAny(cmd, cli) {
    return segmentsOf(cmd).some((seg) => { const ws = words(seg); return ws.length && base(ws[0]) === cli; });
  }
  function toolVerb(name) {
    const n = (name || '').trim();
    if (!n) return ['unknown', 'unknown'];
    if (n.startsWith('mcp__')) {
      const rest = n.slice(5); const i = rest.indexOf('__');
      if (i > 0 && i < rest.length - 2) return ['mcp ' + rest.slice(0, i), rest.slice(i + 2)];
    }
    return [n, n];
  }
  // Commands are capped like result text: a long heredoc in one call must not
  // stall the scan, and nothing past the cap is ever shown.
  const COMMAND_CAP = 8 * 1024;
  function commandFromInput(input) {
    const cmd = rawCommand(input);
    return cmd.length > COMMAND_CAP ? cmd.slice(0, COMMAND_CAP) : cmd;
  }
  function rawCommand(input) {
    if (!input) return '';
    for (const k of ['command', 'cmd', 'script']) {
      const v = input[k];
      if (typeof v === 'string' && v.trim()) return v.trim();
      if (Array.isArray(v)) {
        const parts = v.filter((p) => typeof p === 'string');
        if (parts.length >= 3 && (parts[1] === '-lc' || parts[1] === '-c')) return parts[parts.length - 1].trim();
        return parts.join(' ').trim();
      }
    }
    return '';
  }

  // ---------------------------------------------------------- classifying --
  const TOKEN = '([A-Za-z0-9][A-Za-z0-9_.:-]{0,39})';
  const UNKNOWN_COMMAND = [
    new RegExp('unknown command "' + TOKEN + '"(?: for "' + TOKEN + '")?', 'i'),
    new RegExp("unknown (?:sub)?command:? '?" + TOKEN + "'?", 'i'),
    new RegExp("'" + TOKEN + "' is not a " + TOKEN + ' command'),
    new RegExp("invalid choice: '" + TOKEN + "'", 'i'),
    new RegExp('no such command:? [\'"]?' + TOKEN, 'i'),
  ];
  const UNKNOWN_FLAG = [
    /unknown flag:? (--?[A-Za-z0-9][A-Za-z0-9_-]{0,39})/i,
    /unknown shorthand flag:? '([A-Za-z0-9])'/i,
    /flag provided but not defined:? (-{1,2}[A-Za-z0-9][A-Za-z0-9_-]{0,39})/i,
    /unrecognized arguments?:? (--?[A-Za-z0-9][A-Za-z0-9_-]{0,39})/i,
    /(?:unknown|unrecognized|invalid) option:? '?(--?[A-Za-z0-9][A-Za-z0-9_-]{0,39})/i,
    // BSD tools (macOS): "illegal option -- r".
    /illegal option -- ([A-Za-z0-9])/,
  ];
  const INVALID_FIELD = [
    new RegExp('unknown JSON field:? "?' + TOKEN, 'i'),
    new RegExp('(?:unknown|invalid) field:? ["\']?' + TOKEN, 'i'),
  ];
  const NOT_FOUND_CMD = [
    new RegExp('command not found:? ' + TOKEN, 'i'),
    new RegExp(TOKEN + ': command not found'),
  ];
  const ERR_CLI = new RegExp('unknown command "[^"]*" for "' + TOKEN + '"', 'i');
  const PERMISSION = /operation not permitted|permission denied|EPERM|denied by (?:the )?sandbox|sandbox(?:ed)? .{0,40}denied|OSStatus -26276/i;
  const REJECTED = /doesn't want to proceed|user denied|permission to use .{0,60} (?:has been|was) denied|tool use was rejected/i;
  const BLOCKED = /\bblocked\b/i;
  const TIMEOUT = /timed out|deadline exceeded|timeout after/i;
  const NOT_FOUND = /no such file or directory|does not exist|not found|\b404\b/i;
  const STRONG = /unknown (?:command|flag|shorthand flag|json field)|flag provided but not defined|command not found/i;
  const EDIT_ERRORS = [
    [/string to replace not found|old_string.{0,40}not found|no match found for|did not match/i, 'old text not found in the file'],
    [/found \d+ matches of the string to replace|multiple matches|is not unique/i, 'old text matched more than once'],
    [/has not been read yet|read it first|must read .{0,30}before/i, 'edited before reading the file'],
    [/modified since (?:it was )?(?:last )?read|file has been (?:unexpectedly )?modified/i, 'file changed since it was read'],
  ];
  const GENERIC_SHELL = new Set(['failed', 'not found', 'timed out']);
  // A sed script the local sed rejects. Usually GNU syntax on macOS's BSD
  // sed: `sed -i 's/a/b/' f` makes BSD sed read the script as the backup
  // suffix and the file name as the script ("invalid command code f").
  const SED_SYNTAX = /\bsed: .{0,80}(invalid command code|extra characters at the end of|unterminated substitute|unknown option to .?s|undefined label|bad flag in substitute)/i;
  const SED_DETAIL = 'sed script this sed rejects';
  const TEXT_TOOLS = new Set(['sed', 'awk', 'gawk', 'perl', 'find', 'grep', 'rg', 'jq', 'yq', 'cat', 'head', 'tail', 'xargs', 'tr', 'cut', 'sort']);
  // Commands every machine has. "Not found" for one of these means the
  // agent's PATH was broken, not that the tool is missing.
  const CORE_UTILS = new Set(['cat', 'head', 'tail', 'ls', 'cp', 'mv', 'rm', 'mkdir', 'grep', 'sed', 'awk', 'sort', 'uniq', 'wc', 'tr', 'cut',
    'find', 'xargs', 'bash', 'sh', 'zsh', 'env', 'echo', 'printf', 'date', 'basename', 'dirname', 'tee', 'touch', 'chmod', 'git', 'curl']);

  function classify(c, r) {
    if (!r.isError && !STRONG.test(r.text)) return;
    c.failed = true;
    const t = r.text;
    const done = (kind, detail) => {
      c.kind = kind; c.detail = detail;
      c.friction = !c.shell || !GENERIC_SHELL.has(detail);
    };
    const ec = c.shell && ERR_CLI.exec(t);
    if (ec) { [c.tool, c.verb] = shellVerb(c.command, ec[1]); }
    for (const re of UNKNOWN_COMMAND) {
      const m = re.exec(t);
      if (!m) continue;
      if (c.shell && !ec) {
        const cli = cliWithSub(c.command, m[1]);
        if (cli) [c.tool, c.verb] = shellVerb(c.command, cli);
      }
      // sed, awk and friends say "unknown command" about their own script
      // language, not about a missing subcommand.
      if (c.shell && TEXT_TOOLS.has(c.tool)) break;
      return done('unknown_command', 'unknown command "' + m[1] + '"');
    }
    if (c.shell && SED_SYNTAX.test(t) && cliWithAny(c.command, 'sed')) {
      [c.tool, c.verb] = ['sed', 'sed'];
      return done('tool_error', SED_DETAIL);
    }
    for (const re of UNKNOWN_FLAG) {
      const m = re.exec(t);
      if (m) { const f = m[1].startsWith('-') ? m[1] : '-' + m[1]; return done('unknown_flag', 'unknown flag ' + f); }
    }
    for (const re of INVALID_FIELD) { const m = re.exec(t); if (m) return done('invalid_field', 'unknown field "' + m[1] + '"'); }
    for (const re of NOT_FOUND_CMD) {
      const m = re.exec(t);
      if (m) { if (c.shell) [c.tool, c.verb] = shellVerb(c.command, m[1]); return done('command_not_found', 'command not found: ' + m[1]); }
    }
    if (c.write) {
      for (const [re, d] of EDIT_ERRORS) if (re.test(t)) return done('edit_mismatch', d);
    }
    if (REJECTED.test(t)) return done('tool_error', 'rejected by the user');
    if (PERMISSION.test(t)) return done('permission_denied', 'permission denied');
    if (BLOCKED.test(t)) return done('tool_error', 'blocked by the harness');
    if (TIMEOUT.test(t)) return done('tool_error', 'timed out');
    if (NOT_FOUND.test(t)) return done('tool_error', 'not found');
    return done('tool_error', 'failed');
  }

  // --------------------------------------------------------------- masking --
  // Known secret formats, each with the exposure type it reports as. Masking
  // blanks every match out of the examples; the exposure scan (below) counts
  // them. Order matters for the scan: the first pattern to claim a value
  // names its type (a Corveil or Anthropic key before the generic `sk-`).
  const SECRET_PATTERNS = [
    ['private_key', /-----BEGIN (?:[A-Z0-9]+ ){0,3}PRIVATE KEY-----/g],
    ['corveil_key', /sk-citadel-[A-Za-z0-9_-]{8,}/g],
    ['anthropic_key', /sk-ant-[A-Za-z0-9_-]{10,}/g],
    ['openai_key', /sk-[A-Za-z0-9_-]{20,}/g],
    ['github_token', /gh[pousr]_[A-Za-z0-9]{20,}/g],
    ['github_token', /github_pat_[A-Za-z0-9_]{20,}/g],
    ['gitlab_token', /glpat-[A-Za-z0-9_-]{16,}/g],
    ['slack_token', /xox[abprs]-[A-Za-z0-9-]{10,}/g],
    ['aws_access_key', /AKIA[0-9A-Z]{16}/g],
    ['jwt', /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g],
    ['auth_header', /(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi],
  ];
  function slashSecret(run) {
    if (run.length < 24) return false;
    let flips = 0;
    for (let i = 1; i < run.length; i++) {
      const p = run[i - 1], ch = run[i];
      if (ch >= 'A' && ch <= 'Z' && ((p >= 'a' && p <= 'z') || (p >= '0' && p <= '9'))) flips++;
    }
    return flips >= 3;
  }
  function truncate(s, n) { const a = Array.from(s); return a.length <= n ? s : a.slice(0, n - 1).join('') + '…'; }
  // Emails, matched one whitespace-free token at a time: a bare email regex
  // over a long run with no "@" rescans it from every position.
  const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
  const maskEmails = (s) => s.replace(/[^\s"'<>()]+/g, (tok) => (tok.includes('@') ? tok.replace(EMAIL, '<email>') : tok));
  // Claude Code names a project folder after its working folder, with every
  // character that isn't a letter or digit turned into "-": /Users/jane.doe/dev
  // becomes -Users-jane-doe-dev. That dashed form turns up inside other paths
  // (its per-session scratch folder, ~/.claude/projects/...), so the home
  // folder is masked in that form too. On its own the dashed form can't say
  // where the name ends (jane.doe and jane-doe look the same), so when the
  // session's working folder is known its home is masked exactly, and only at
  // a boundary: with home /Users/jane, -Users-janet-... is someone else's and
  // stays. Without one, the whole dashed folder name is masked.
  // The Windows form (C:\Users\jane -> C--Users-jane) follows from the same
  // rule; it is inferred from the rule, not seen in a transcript.
  const DASHED_HOME = /(^|[\/\\\s"'=:])(?:[A-Za-z]-)?-(?:Users|home)-[^\/\\\s"']+/g;
  function maskDashedHome(s, cwd) {
    const c = String(cwd || '');
    const home = /^\/(?:Users|home)\/[^/]+/.exec(c) || /^[A-Za-z]:\\Users\\[^\\]+/i.exec(c);
    if (!home) return s.replace(DASHED_HOME, '$1~');
    return s.replace(new RegExp(home[0].replace(/[^A-Za-z0-9]/g, '-') + '(?![A-Za-z0-9])', 'g'), '~');
  }
  // cwd, when given, is the session's working folder (see maskDashedHome).
  function mask(cmd, cwd) {
    // Only the first EXAMPLE_MAX characters survive, so a capped input loses nothing shown.
    let s = String(cmd || '');
    if (s.length > COMMAND_CAP) s = s.slice(0, COMMAND_CAP);
    for (const [, re] of SECRET_PATTERNS) s = s.replace(re, '***');
    s = s.replace(/<<-?\s*['"]?[A-Za-z_]+['"]?[\s\S]*$/, '<<…');
    s = s.replace(/"(?:[^"\\]|\\.)*"/g, '"…"').replace(/'[^']*'/g, "'…'");
    s = s.replace(/(--?(?:token|password|passwd|secret|api-?key|key|auth|authorization|header|cookie|bearer)(?:=|\s+))\S+/gi, '$1***');
    s = s.replace(/(^|[\s;&|(])((?:export\s+)?[A-Za-z_][A-Za-z0-9_]*=)[^\s;&|)]+/g, '$1$2***');
    s = s.replace(/[A-Za-z0-9+/=_-]+/g, (run) => (run.includes('/') && slashSecret(run) ? '***' : run));
    s = s.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\/\s@]+@/gi, '$1***@');
    s = maskEmails(s);
    s = s.replace(/(https?:\/\/[^\s?#"']+)[?#][^\s"']*/g, '$1?…');
    s = maskDashedHome(s.replace(/\/(?:Users|home)\/[^/\s"']+/g, '~'), cwd);
    s = s.replace(/[A-Za-z0-9_+=-]{24,}/g, '***');
    return truncate(s.replace(/\s+/g, ' ').trim(), EXAMPLE_MAX);
  }
  function maskPath(p, cwd) {
    let s = String(p || '');
    for (const [, re] of SECRET_PATTERNS) s = s.replace(re, '***');
    s = maskEmails(s);
    s = s.replace(/^[A-Za-z]:\\Users\\[^\\]+/i, '~').replace(/\/(?:Users|home)\/[^/\s"']+/g, '~');
    s = maskDashedHome(s, cwd);
    return truncate(s, EXAMPLE_MAX);
  }
  // Names that end up in finding titles, copied tickets and the generated
  // patch (a tool, verb or error detail) come from the transcript too, so a
  // secret, email, URL login or home path in one is masked before it is
  // stored. Unlike mask(), ordinary long tool names (MCP tools with long
  // snake_case names) are kept: only runs that look random are masked.
  function looksRandom(run) {
    if (run.length < 24) return false;
    const digits = (run.match(/\d/g) || []).length;
    let flips = 0;
    for (let i = 1; i < run.length; i++) {
      const p = run[i - 1], ch = run[i];
      if (ch >= 'A' && ch <= 'Z' && ((p >= 'a' && p <= 'z') || (p >= '0' && p <= '9'))) flips++;
    }
    return digits >= 4 || flips >= 3;
  }
  function scrubLabel(v, cwd) {
    let s = String(v || '');
    for (const [, re] of SECRET_PATTERNS) s = s.replace(re, '***');
    s = s.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\/\s@]+@/gi, '$1***@');
    s = maskEmails(s);
    s = maskDashedHome(s.replace(/\/(?:Users|home)\/[^/\s"']+/g, '~'), cwd);
    s = s.replace(/[A-Za-z0-9+/=_-]+/g, (run) => (looksRandom(run) ? '***' : run));
    return truncate(s, EXAMPLE_MAX);
  }
  const MASKED = (s) => String(s).includes('***');
  function example(c, cwd) {
    if (c.shell) return mask(c.command, cwd);
    if (c.path) return c.name + ' ' + maskPath(c.path, cwd);
    return truncate(c.name + (c.keys.length ? '(' + c.keys.join(', ') + ')' : ''), EXAMPLE_MAX);
  }

  // -------------------------------------------------------------- exposure --
  // Secrets and personal data the transcript shows were sent to the model
  // provider. Found with fixed patterns, like the rest. Only a
  // masked fingerprint of a value (its first 4 characters when it is at least
  // 20 long, plus its length) and a 32-bit hash to tell values apart ever
  // leave analyzeText; aggregate() drops the hash. Each text is scanned up to
  // EXPOSURE_CAP characters, past the 8 KiB the waste rules keep, so a secret
  // deep in a `printenv` or a file write is still seen.
  const EXPOSURE_CAP = 32 * 1024;
  const EXPOSURE_TYPES = {
    private_key: 'Private key', corveil_key: 'Corveil gateway key', anthropic_key: 'Anthropic API key',
    openai_key: 'OpenAI API key', github_token: 'GitHub token', gitlab_token: 'GitLab token',
    slack_token: 'Slack token', aws_access_key: 'AWS access key', jwt: 'JSON Web Token',
    auth_header: 'Bearer or Basic credential', url_login: 'Password in a URL', credential: 'Password, token or key value',
    env_file: '.env file', ssh_file: 'SSH key or config', aws_credentials: 'AWS credentials file',
    key_file: 'Key or certificate file', npmrc: '.npmrc', netrc: '.netrc', git_credentials: '.git-credentials',
    pypirc: '.pypirc', email: 'Email address', ssn: 'Social Security number', card: 'Payment card number',
  };
  const SECRET_KINDS = new Set(['secret_in_command', 'secret_in_output', 'secret_in_file', 'secret_in_prompt']);
  const PII_KINDS = new Set(['pii_in_prompt', 'pii_in_output']);

  // A value that looks like a real credential, not a placeholder, a variable
  // reference, a path or code: 8+ characters with a letter and a digit.
  const PLACEHOLDER = /^(?:your[-_]|my[-_]|example|changeme|placeholder|redacted|dummy|sample|<)|\*\*\*|\.\.\.|…|^(.)\1+$/i;
  function credentialish(v) {
    return v.length >= 8 && v.length <= 512 && /[A-Za-z]/.test(v) && /\d/.test(v) && !PLACEHOLDER.test(v) &&
      !/^[$%~]|^\.?\/|^[A-Za-z]:\\|[\s<>{}[\]()]/.test(v) && !/^(?:process\.env|os\.|env\.|secrets\.|vars\.)/i.test(v);
  }
  const SECRET_NAME = '(?:[A-Z][A-Z0-9_]{0,60}_)?(?:TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|SECRET_?KEY|CREDENTIALS?|AUTH)';
  const VALUE = '(?:"([^"\\n]{0,512})"|\'([^\'\\n]{0,512})\'|([^\\s;&|)"\'`]{1,512}))';
  // NAME=value: shell, .env files, `printenv` output. Env-style names only.
  const ENV_ASSIGN = new RegExp('(?:^|[^A-Za-z0-9_])(?:export\\s+)?' + SECRET_NAME + '=' + VALUE, 'g');
  // --token=value, --password value.
  const FLAG_VALUE = new RegExp('--(?:token|password|passwd|api-?key|secret|client-secret|auth-token)(?:=|\\s+)' + VALUE, 'gi');
  // "password": "value", api_key = 'value' (JSON, YAML, code).
  const QUOTED_VALUE = /(?:^|[^A-Za-z0-9])(?:password|passwd|secret|api_?key|apikey|access_?token|auth_?token|client_?secret|private_?key)["']?[ \t]{0,4}[:=][ \t]{0,4}["']([^"'\s]{8,200})["']/gi;
  const URL_LOGIN = /\b[a-z][a-z0-9+.-]{0,20}:\/\/[^\/\s:@]{1,100}:([^\/\s@]{1,200})@/gi;

  // Secrets in one text: report(type, value). A value is reported once per
  // text, under the first pattern that claims it.
  function secretsIn(s, report) {
    for (const [type, re] of SECRET_PATTERNS) {
      re.lastIndex = 0;
      for (let m; (m = re.exec(s));) {
        // A match glued to a longer word ("desk-top-…") is not a key.
        if (m.index > 0 && /[A-Za-z0-9_-]/.test(s[m.index - 1])) continue;
        let v = m[0];
        if (type === 'auth_header') { v = v.replace(/^\S+\s+/, ''); if (v.length < 16 || !credentialish(v)) continue; }
        else if (type === 'private_key') v = s.slice(m.index, m.index + m[0].length + 64);
        else if (type === 'openai_key' && !/\d/.test(v)) continue;
        else if (PLACEHOLDER.test(v.replace(/^[a-z]+[-_](?:[a-z]+-)?/, ''))) continue;
        report(type, v);
      }
    }
    for (const re of [ENV_ASSIGN, FLAG_VALUE]) {
      re.lastIndex = 0;
      for (let m; (m = re.exec(s));) {
        const v = m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3] || '';
        if (credentialish(v)) report('credential', v);
      }
    }
    QUOTED_VALUE.lastIndex = 0;
    for (let m; (m = QUOTED_VALUE.exec(s));) if (credentialish(m[1])) report('credential', m[1]);
    URL_LOGIN.lastIndex = 0;
    for (let m; (m = URL_LOGIN.exec(s));) if (m[1].length >= 6 && !PLACEHOLDER.test(m[1]) && !/^[$%{<]/.test(m[1])) report('url_login', m[1]);
  }

  // Personal data, in the categories the gateway's PII filter blocks:
  // emails, SSNs (SSA issuance rules) and card numbers (issuer prefix and
  // Luhn checksum), checked the same way. Phone numbers and IP addresses are
  // left out: build logs, versions and lsof output make them noise here.
  const EMAIL_TOKEN = /[^\s"'<>()[\]{},;:=|\\`]+/g;
  const EMAIL_ONE = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}$/;
  const EMAIL_SKIP_LOCAL = /^(?:no-?reply|do-?not-?reply|git|noreply\+.*)$/i;
  const EMAIL_SKIP_DOMAIN = /(?:^|\.)(?:example\.(?:com|org|net)|test|example|invalid|localhost|local)$|(?:^|\.)users\.noreply\.github\.com$|\.(?:png|jpe?g|gif|svg|webp|ico|m?js|tsx?|css|json|md|py|go|rb|java|html?|txt|lock|ya?ml|zip|gz)$/i;
  const SSN = /(^|[^\d-])(\d{3})-(\d{2})-(\d{4})(?!\d|-\d)/g;
  const CARD = /(^|[^\d-])(\d{13,19}|\d{4}([ -])\d{4}\3\d{4}\3\d{1,4}|\d{4}([ -])\d{6}\4\d{4,5})(?!\d|[ -]\d)/g;
  const CARD_PREFIXES_OUTSIDE_2_TO_6 = ['1946', '81', '82', '8600', '9704', '9792', '9860', '9891'];
  function luhn(d) {
    let sum = 0, dbl = false;
    for (let i = d.length - 1; i >= 0; i--) {
      let n = d.charCodeAt(i) - 48;
      if (dbl) { n *= 2; if (n > 9) n -= 9; }
      sum += n; dbl = !dbl;
    }
    return sum % 10 === 0;
  }
  function isCardNumber(d) {
    if (d.length < 13 || d.length > 19) return false;
    if ((d[0] < '2' || d[0] > '6') && !CARD_PREFIXES_OUTSIDE_2_TO_6.some((p) => d.startsWith(p))) return false;
    return luhn(d);
  }
  function piiIn(s, report) {
    EMAIL_TOKEN.lastIndex = 0;
    for (let m; (m = EMAIL_TOKEN.exec(s));) {
      const tok = m[0].replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '');
      if (tok.length > 254 || !tok.includes('@') || !EMAIL_ONE.test(tok)) continue;
      const at = tok.lastIndexOf('@');
      if (EMAIL_SKIP_LOCAL.test(tok.slice(0, at)) || EMAIL_SKIP_DOMAIN.test(tok.slice(at + 1))) continue;
      report('email', tok.toLowerCase());
    }
    SSN.lastIndex = 0;
    for (let m; (m = SSN.exec(s));) {
      const [, , area, group, serial] = m;
      if (area === '000' || area === '666' || area[0] === '9' || group === '00' || serial === '0000') continue;
      report('ssn', area + group + serial);
    }
    CARD.lastIndex = 0;
    for (let m; (m = CARD.exec(s));) {
      const d = m[2].replace(/\D/g, '');
      if (isCardNumber(d)) report('card', d);
    }
  }

  // Files that usually hold secrets. A template (.env.example) does not.
  function sensitiveFile(path) {
    const p = String(path || '');
    const name = p.slice(Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\')) + 1);
    if (/^\.env(?:\.[\w.-]+)?$/i.test(name) && !/\.(?:example|sample|template|dist|defaults?)$/i.test(name)) return 'env_file';
    if (/(?:^|[\/\\])\.ssh[\/\\][^\/\\]+$/.test(p) && !/\.pub$|^known_hosts(?:\.old)?$/.test(name)) return 'ssh_file';
    if (/(?:^|[\/\\])\.aws[\/\\]credentials$/.test(p)) return 'aws_credentials';
    if (/\.(?:pem|key|p12|pfx)$/i.test(name)) return 'key_file';
    if (name === '.npmrc') return 'npmrc';
    if (name === '.netrc' || name === '_netrc') return 'netrc';
    if (name === '.git-credentials') return 'git_credentials';
    if (name === '.pypirc') return 'pypirc';
    return '';
  }
  // Commands whose arguments name files they print.
  const PRINT_CMDS = new Set(['cat', 'less', 'more', 'head', 'tail', 'bat', 'batcat', 'grep', 'rg', 'egrep', 'fgrep', 'awk',
    'sed', 'xxd', 'od', 'base64', 'strings', 'nl', 'jq', 'yq', 'tac', 'sort', 'uniq', 'cut', 'diff', 'type']);
  function shellReads(cmd) {
    const out = [];
    for (const seg of segmentsOf(cmd)) {
      const ws = words(seg);
      if (!ws.length) continue;
      // `sed -i` rewrites the file without printing it.
      const prints = PRINT_CMDS.has(base(ws[0])) && !(base(ws[0]) === 'sed' && ws.some((w) => /^-i/.test(w)));
      for (let i = 1; i < ws.length; i++) {
        const redirect = ws[i].startsWith('<');
        if (!prints && !redirect) continue;
        const w = ws[i].replace(/^<+/, '') || ws[i + 1] || '';
        const t = sensitiveFile(w);
        if (t) out.push([t, w]);
      }
    }
    return out;
  }

  // The text an Edit, Write, MultiEdit or patch put into a file.
  function writtenText(input) {
    const parts = [];
    for (const k of ['content', 'new_string', 'new_str', 'file_text', 'new_source']) if (typeof input[k] === 'string') parts.push(input[k].slice(0, EXPOSURE_CAP));
    if (Array.isArray(input.edits)) for (const e of input.edits) if (e && typeof e.new_string === 'string') parts.push(e.new_string.slice(0, EXPOSURE_CAP));
    // apply_patch: only the added lines.
    for (const k of ['patch', 'input', 'command']) {
      if (typeof input[k] === 'string') parts.push(input[k].slice(0, EXPOSURE_CAP).split('\n').filter((l) => l.startsWith('+')).join('\n'));
    }
    return parts.join('\n');
  }

  function hash32(s) {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    return h.toString(16).padStart(8, '0');
  }
  function fingerprint(type, v) {
    if (type === 'ssn') return '***-**-****';
    if (type === 'private_key') return '-----BEGIN … PRIVATE KEY-----';
    const a = Array.from(v);
    return (a.length >= 20 ? a.slice(0, 4).join('') : '') + '… (' + a.length + (type === 'card' ? ' digits)' : ' chars)');
  }
  function newExposures() { return new Map(); }
  function recordExposure(map, kind, type, value, shown) {
    const h = hash32(value);
    const key = kind + '\u0000' + type + '\u0000' + h;
    let e = map.get(key);
    if (!e) { e = { kind, type, key: h, fingerprint: shown || fingerprint(type, value), occurrences: 0 }; map.set(key, e); }
    e.occurrences++;
  }
  // Scan what a tool call's input exposes: the command a shell call ran, or
  // the text a write put into a file.
  function scanCallInput(map, shell, write, input) {
    input = input && typeof input === 'object' ? input : {};
    if (shell) scanExposure(map, rawCommand(input), 'secret_in_command', null);
    else if (write) scanExposure(map, writtenText(input), 'secret_in_file', null);
  }
  // Scan one text (a command, a tool result, a file write or a prompt). Each
  // value counts once per text.
  function scanExposure(map, text, secretKind, piiKind) {
    if (!text) return;
    const s = text.length > EXPOSURE_CAP ? text.slice(0, EXPOSURE_CAP) : text;
    const seen = new Set();
    const hit = (kind) => (type, value) => {
      if (seen.has(value)) return;
      seen.add(value);
      recordExposure(map, kind, type, value);
    };
    if (secretKind) secretsIn(s, hit(secretKind));
    if (piiKind) piiIn(s, hit(piiKind));
  }

  // --------------------------------------------------------------- parsing --
  function resultText(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) return content.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('\n');
    return '';
  }
  function resultSize(content) {
    if (typeof content === 'string') return content.length;
    if (Array.isArray(content)) {
      let n = 0;
      for (const b of content) {
        if (!b) continue;
        if (typeof b.text === 'string') n += b.text.length;
        else if (b.type === 'image') n += 6000; // ~1.5k tokens per image
      }
      return n;
    }
    return 0;
  }

  function parse(text) {
    const p = {
      calls: [], requests: [], reqByKey: new Map(), results: new Map(), instr: '', harness: null,
      models: new Map(), startedAt: null, endedAt: null, lines: 0, title: null, compactions: [], cwd: '',
      exposures: newExposures(),
    };
    let model = null;
    let pending = []; // Codex: calls since the last token_count
    const prompt = (s) => scanExposure(p.exposures, s, 'secret_in_prompt', 'pii_in_prompt');
    const output = (s) => scanExposure(p.exposures, s, 'secret_in_output', 'pii_in_output');
    const addInstr = (s) => {
      if (!s || p.instr.length >= INSTR_CAP) return;
      p.instr += s.slice(0, INSTR_CAP - p.instr.length) + '\n';
    };
    const request = (key, mdl, usage, at) => {
      let r = key && p.reqByKey.get(key);
      if (r) return r;
      r = { idx: p.requests.length, model: mdl, usage: usage || null, calls: 0, at: isNaN(at) ? null : at };
      p.requests.push(r);
      if (key) p.reqByKey.set(key, r);
      if (mdl) p.models.set(mdl, (p.models.get(mdl) || 0) + 1);
      return r;
    };
    const addCall = (id, name, input, at, req) => {
      input = input && typeof input === 'object' ? input : {};
      const lname = String(name || '').toLowerCase();
      const c = {
        idx: p.calls.length, id, name: name || 'unknown', at, keys: Object.keys(input).sort(),
        shell: SHELL_TOOLS.has(lname), read: READ_TOOLS.has(lname), write: WRITE_TOOLS.has(lname),
        command: '', tool: '', verb: '', escalated: false, sleeps: false, path: '',
        readKey: '', failed: false, friction: false, kind: '', detail: '', instrLen: p.instr.length,
        req, resultChars: 0, sensitive: [],
      };
      scanCallInput(p.exposures, c.shell, c.write, input);
      if (c.shell) {
        c.command = commandFromInput(input);
        c.sensitive = shellReads(c.command);
        c.escalated = input.dangerouslyDisableSandbox === true || input.dangerouslyDisableSandbox === 'true' ||
          input.sandbox_permissions === 'require_escalated' || input.with_escalated_permissions === true;
        [c.tool, c.verb] = shellVerb(c.command, '');
        c.sleeps = sleeps(c.command);
      } else {
        [c.tool, c.verb] = toolVerb(name);
        c.path = input.file_path || input.path || input.notebook_path || '';
        if (c.read) c.readKey = [c.path, input.offset || '', input.limit || '', input.pages || ''].join('|');
        const t = c.read && typeof c.path === 'string' ? sensitiveFile(c.path) : '';
        if (t) c.sensitive = [[t, c.path]];
      }
      if (req) req.calls++;
      p.calls.push(c);
      return c;
    };

    // Claude Code 2.1 also writes `api-request-blob` lines. Each holds a copy
    // of one message as it went out in an API request: no timestamp, no id,
    // no usage, and every tool_use in it repeats one already on a real
    // assistant line. They are not turns, so they add no call, no request, no
    // tool result and no instruction text.
    //
    // They are still scanned for exposed values. The copy was sent to the
    // model, and some text is in the transcript only this way (the system
    // prompt, for one), so a secret found only in a blob line is a real
    // exposure and is reported. Blob lines repeat the
    // same messages request after request, so their hits go to a map of their
    // own and never add occurrences: after the parse, a value that no real
    // line carries is reported once per transcript, and one that a real line
    // carries keeps the real lines' count. Blob lines carry no isMeta flag, so
    // their user text is scanned as prompt text even when the real line was a
    // harness message.
    const blobExposures = newExposures();
    const blob = (msg) => {
      if (!msg || typeof msg !== 'object') return;
      const role = msg.role;
      const content = typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }]
        : Array.isArray(msg.content) ? msg.content : [];
      for (const b of content) {
        if (!b) continue;
        if (b.type === 'tool_use') {
          const lname = String(b.name || '').toLowerCase();
          scanCallInput(blobExposures, SHELL_TOOLS.has(lname), WRITE_TOOLS.has(lname), b.input);
        } else if (b.type === 'tool_result') {
          scanExposure(blobExposures, resultText(b.content), 'secret_in_output', 'pii_in_output');
        } else if (role !== 'assistant' && b.type === 'text' && typeof b.text === 'string') {
          scanExposure(blobExposures, b.text, 'secret_in_prompt', 'pii_in_prompt');
        }
      }
    };

    let start = 0;
    while (start < text.length) {
      let end = text.indexOf('\n', start);
      if (end < 0) end = text.length;
      const line = text.slice(start, end);
      start = end + 1;
      if (line.length < 2 || line.charCodeAt(0) !== 123 /* { */) continue;
      let o;
      try { o = JSON.parse(line); } catch (e) { continue; }
      p.lines++;
      const at = typeof o.timestamp === 'string' ? Date.parse(o.timestamp) : NaN;
      if (!isNaN(at)) {
        if (p.startedAt === null || at < p.startedAt) p.startedAt = at;
        if (p.endedAt === null || at > p.endedAt) p.endedAt = at;
      }
      const type = o.type;

      // ---- Codex rollout
      if (type === 'session_meta' || type === 'turn_context' || type === 'response_item' || type === 'event_msg') {
        p.harness = p.harness || 'Codex';
        const pl = o.payload || {};
        if ((type === 'session_meta' || type === 'turn_context') && typeof pl.cwd === 'string' && !p.cwd) p.cwd = pl.cwd;
        if (type === 'turn_context' && pl.model) model = pl.model;
        if (type === 'session_meta' && pl.model) model = pl.model;
        if (type === 'event_msg' && pl.type === 'token_count' && pl.info && pl.info.last_token_usage) {
          const u = pl.info.last_token_usage;
          const cached = u.cached_input_tokens || 0;
          const r = request(null, model, {
            input: Math.max(0, (u.input_tokens || 0) - cached), cacheRead: cached,
            cacheWrite5m: u.cache_write_input_tokens || 0, cacheWrite1h: 0, output: u.output_tokens || 0,
          }, at);
          for (const c of pending) { c.req = r; r.calls++; }
          pending = [];
        }
        if (type === 'response_item') {
          if (pl.type === 'function_call' || pl.type === 'custom_tool_call' || pl.type === 'local_shell_call') {
            let input = null;
            if (typeof pl.arguments === 'string') { try { input = JSON.parse(pl.arguments); } catch (e) { input = null; } }
            else if (pl.arguments && typeof pl.arguments === 'object') input = pl.arguments;
            if (!input && pl.action && pl.action.command) input = { command: pl.action.command };
            if (!input && typeof pl.input === 'string') input = { command: pl.input };
            const name = pl.type === 'local_shell_call' ? 'local_shell' : pl.name;
            pending.push(addCall(pl.call_id || pl.id, name, input, at, null));
          } else if (pl.type === 'function_call_output' || pl.type === 'custom_tool_call_output') {
            const out = typeof pl.output === 'string' ? pl.output : JSON.stringify(pl.output || '');
            const r = { isError: false, text: out.slice(0, RESULT_TEXT_CAP), size: out.length };
            let full = out;
            try {
              const env = JSON.parse(out);
              if (env && env.metadata && typeof env.metadata.exit_code === 'number') {
                r.isError = env.metadata.exit_code !== 0;
                full = String(env.output || '');
                r.text = full.slice(0, RESULT_TEXT_CAP);
              }
            } catch (e) {
              const m = /Process exited with code (\d+)/.exec(out.slice(0, 400));
              if (m) r.isError = m[1] !== '0';
            }
            output(full);
            p.results.set(pl.call_id, r);
          } else if (pl.type === 'message' && pl.role === 'user' && Array.isArray(pl.content)) {
            for (const b of pl.content) if (b && typeof b.text === 'string') { addInstr(b.text); prompt(b.text); }
          }
        }
        continue;
      }

      // ---- Claude Code session
      if (type === 'api-request-blob') {
        p.harness = p.harness || 'Claude Code';
        blob(o.message);
        continue;
      }
      if (type === 'summary' && o.summary) p.title = p.title || o.summary;
      if (type === 'custom-title' && o.customTitle) p.title = o.customTitle;
      if (type === 'system' && o.subtype === 'compact_boundary') p.compactions.push(p.requests.length);
      if (type === 'attachment' && o.attachment) {
        const a = JSON.stringify(o.attachment).slice(0, 64 * 1024);
        addInstr(a);
        // JSON escapes would hide line starts from the NAME=value patterns.
        prompt(a.replace(/\\[nrt]/g, '\n'));
      }
      if (!p.cwd && typeof o.cwd === 'string') p.cwd = o.cwd;
      const msg = o.message && typeof o.message === 'object' ? o.message : null;
      const role = (msg && msg.role) || o.role || type;
      if (!msg) continue;
      if (role === 'assistant') {
        p.harness = p.harness || 'Claude Code';
        if (msg.model === '<synthetic>') continue;
        const u = msg.usage;
        const cw = (u && u.cache_creation) || {};
        const usage = u ? {
          input: u.input_tokens || 0, cacheRead: u.cache_read_input_tokens || 0, output: u.output_tokens || 0,
          cacheWrite1h: cw.ephemeral_1h_input_tokens || 0,
          cacheWrite5m: (cw.ephemeral_5m_input_tokens !== undefined || cw.ephemeral_1h_input_tokens !== undefined)
            ? (cw.ephemeral_5m_input_tokens || 0) : (u.cache_creation_input_tokens || 0),
        } : null;
        const req = request(msg.id || o.requestId || o.uuid, msg.model, usage, at);
        if (usage && !req.usage) req.usage = usage;
        if (Array.isArray(msg.content)) {
          for (const b of msg.content) {
            if (b && b.type === 'tool_use') addCall(b.id, b.name, b.input, at, req);
          }
        }
      } else if (role === 'user') {
        // Harness-injected messages (isMeta: skill bodies, caveats) are not
        // the person's prompt.
        const own = o.isMeta !== true;
        if (typeof msg.content === 'string') { addInstr(msg.content); if (own) prompt(msg.content); }
        else if (Array.isArray(msg.content)) {
          for (const b of msg.content) {
            if (!b) continue;
            if (b.type === 'tool_result') {
              const full = resultText(b.content);
              output(full);
              p.results.set(b.tool_use_id, {
                isError: b.is_error === true, text: full.slice(0, RESULT_TEXT_CAP),
                size: resultSize(b.content),
              });
            } else if (b.type === 'text' && typeof b.text === 'string') { addInstr(b.text); if (own) prompt(b.text); }
          }
        }
      }
    }

    for (const c of p.calls) {
      const r = c.id ? p.results.get(c.id) : null;
      if (r) { c.resultChars = r.size || 0; classify(c, r); }
      // A read of a secrets file exposes it once its result comes back without
      // an error. No result (an interrupted session) means nothing was read.
      if (c.sensitive.length && r && !r.isError) {
        for (const [t, path] of c.sensitive) recordExposure(p.exposures, 'sensitive_file_read', t, path, maskPath(path, p.cwd));
      }
      if (c.instrLen > p.instr.length) c.instrLen = p.instr.length;
    }
    for (const [k, e] of blobExposures) {
      if (!p.exposures.has(k)) { e.occurrences = 1; p.exposures.set(k, e); }
    }
    return p;
  }

  // ------------------------------------------------------------ cost model --
  function promptTokens(u) { return u ? u.input + u.cacheRead + u.cacheWrite5m + u.cacheWrite1h : 0; }
  function usageTokens(u) { return u ? u.input + u.cacheRead + u.cacheWrite5m + u.cacheWrite1h + u.output : 0; }
  function usageCost(u, price) {
    if (!u || !price) return 0;
    return (u.input * price.input + u.cacheWrite5m * price.input * 1.25 + u.cacheWrite1h * price.input * 2 +
      u.cacheRead * price.cacheRead + u.output * price.output) / 1e6;
  }

  // ---------------------------------------------------------------- rules --
  function fromInstructions(instr, c) {
    if (!instr) return false;
    const lineHas = (a, b) => a && b && instr.split('\n').some((l) => l.includes(a) && l.includes(b));
    switch (c.kind) {
      case 'unknown_command': return instr.includes(c.verb);
      case 'unknown_flag': return lineHas(c.tool, c.detail.replace('unknown flag ', ''));
      case 'invalid_field': return lineHas(c.tool, c.detail.replace('unknown field ', '').replace(/"/g, ''));
      case 'command_not_found': {
        const miss = c.detail.replace('command not found: ', '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        // Only as a command: in backticks, after a prompt, or starting a line.
        // A plain word ("timeout", "make") in prose is not an instruction.
        return new RegExp('(^|`|\\$ )\\s*' + miss + '\\b', 'm').test(instr);
      }
    }
    return false;
  }
  const norm = (s) => s.trim().split(/\s+/).join(' ');

  function analyzeText(text, fileName, relPath) {
    const p = parse(text);
    const calls = p.calls;
    const findings = new Map();
    const wasted = new Set();
    // The first rule to claim a wasted call owns it in the per-kind
    // breakdown, so a call several rules match is counted once there too.
    const owner = new Map();
    const add = (f, wastedIdx) => {
      f = Object.assign({}, f, { tool: scrubLabel(f.tool, p.cwd), verb: scrubLabel(f.verb, p.cwd), detail: scrubLabel(f.detail, p.cwd) });
      const key = [f.kind, f.tool, f.verb, f.detail || ''].join('\u0000');
      let g = findings.get(key);
      if (!g) {
        g = { kind: f.kind, tool: f.tool, verb: f.verb, detail: f.detail || '', occurrences: 0, wastedCalls: 0,
          fromInstructions: false, example: f.example, callIdx: new Set(), carryTokens: 0, carryCost: 0 };
        findings.set(key, g);
      }
      g.occurrences += f.occurrences;
      g.shell = g.shell || !!f.shell;
      g.fromInstructions = g.fromInstructions || !!f.fromInstructions;
      for (const i of wastedIdx) { g.callIdx.add(i); wasted.add(i); if (!owner.has(i)) owner.set(i, f.kind); }
      g.wastedCalls = g.callIdx.size;
      if (f.carryTokens) { g.carryTokens += f.carryTokens; g.carryCost += f.carryCost; }
    };

    let shellCalls = 0, escalated = 0, failed = 0;
    for (const c of calls) {
      if (c.shell) { shellCalls++; if (c.escalated) escalated++; }
      if (!c.failed) continue;
      failed++;
      if (!c.friction) continue;
      add({ kind: c.kind, tool: c.tool, verb: c.verb, detail: c.detail, occurrences: 1, shell: c.shell,
        fromInstructions: fromInstructions(p.instr.slice(0, c.instrLen), c), example: example(c, p.cwd) }, [c.idx]);
    }

    // Retry chains: a friction failure followed directly by more calls of the
    // same verb. The failed attempts are the waste.
    for (let i = 0; i < calls.length;) {
      if (!calls[i].friction) { i++; continue; }
      let j = i + 1; const failedIdx = [calls[i].idx];
      while (j < calls.length && calls[j].verb === calls[i].verb && calls[j].tool === calls[i].tool) {
        if (calls[j].failed) { failedIdx.push(calls[j].idx); j++; continue; }
        j++; break;
      }
      if (j - i >= 2) add({ kind: 'retry', tool: calls[i].tool, verb: calls[i].verb, occurrences: j - i - 1, shell: calls[i].shell, example: example(calls[i], p.cwd) }, failedIdx);
      i = j;
    }

    // Poll loops: sleeps, and one identical command repeated close together.
    for (const c of calls) {
      if (c.shell && c.sleeps) add({ kind: 'poll_loop', tool: 'shell', verb: 'sleep', detail: 'sleep', occurrences: 1, shell: true, example: example(c, p.cwd) }, [c.idx]);
    }
    const open = new Map(); const runs = [];
    const flush = (cmd) => { const r = open.get(cmd); if (r && r.length >= POLL_REPEAT_MIN) runs.push(r); open.delete(cmd); };
    calls.forEach((c, i) => {
      // An edit between two runs of one command (test, fix, test) is work, not polling.
      if (c.write) { for (const k of Array.from(open.keys())) flush(k); return; }
      if (!c.shell || c.failed || c.sleeps || !c.command.trim()) return;
      const cmd = norm(c.command); const r = open.get(cmd);
      if (r && i - r[r.length - 1] - 1 <= POLL_REPEAT_GAP) { r.push(i); return; }
      flush(cmd); open.set(cmd, [i]);
    });
    for (const k of Array.from(open.keys()).sort()) flush(k);
    runs.sort((a, b) => a[0] - b[0]);
    for (const run of runs) {
      const first = calls[run[0]];
      add({ kind: 'poll_loop', tool: first.tool, verb: first.verb, detail: 'repeated identical command', shell: true,
        occurrences: run.length, example: example(first, p.cwd) }, run.slice(1).map((k) => calls[k].idx));
    }

    // A denied sandboxed call rerun outside the sandbox: the denied attempt
    // was a wasted turn, and the rerun means the allowlist is missing something.
    const credited = new Set();
    calls.forEach((c, i) => {
      if (!c.shell || !c.escalated) return;
      for (let k = i - 1; k >= 0 && k >= i - ESCALATION_LOOKBACK; k--) {
        const prev = calls[k];
        if (prev.shell && !prev.escalated && prev.failed && prev.tool === c.tool && !credited.has(k)) {
          credited.add(k);
          add({ kind: 'sandbox_escalation', tool: c.tool, verb: c.tool, occurrences: 1, shell: true, example: example(prev, p.cwd) }, [prev.idx]);
          break;
        }
      }
    });

    // Long runs of one data-retrieval verb (or one MCP tool) for one answer.
    for (let i = 0; i < calls.length;) {
      let j = i + 1;
      while (j < calls.length && calls[j].verb === calls[i].verb && calls[j].tool === calls[i].tool) j++;
      const n = j - i; const c = calls[i];
      const eligible = (c.tool.startsWith('mcp ') && MCP_LOOKUP.test(c.verb)) || (c.shell && RUN_CLIS.has(c.tool));
      const identical = calls.slice(i, j).every((x) => x.shell && norm(x.command) === norm(c.command));
      if (n >= CALL_RUN_MIN && eligible && !identical) {
        const idx = []; for (let k = i + 1; k < j; k++) idx.push(calls[k].idx);
        add({ kind: 'call_run', tool: c.tool, verb: c.verb, detail: 'consecutive calls', occurrences: n, shell: c.shell, example: example(c, p.cwd) }, idx);
      }
      i = j;
    }

    // Rereads: the same file range read again with no write to it in between.
    const seen = new Map(); // readKey -> count since last write
    for (const c of calls) {
      if (c.write && c.path) { for (const k of Array.from(seen.keys())) if (k.startsWith(c.path + '|')) seen.delete(k); continue; }
      if (c.shell && /\b(sed -i|>|tee|mv|cp|git (checkout|reset|stash|pull|merge|rebase))\b/.test(c.command)) { seen.clear(); continue; }
      if (!c.read || !c.readKey || c.failed) continue;
      const n = (seen.get(c.readKey) || 0) + 1; seen.set(c.readKey, n);
      if (n >= REREAD_MIN) add({ kind: 'reread', tool: c.tool, verb: c.verb, detail: 'same file, unchanged', occurrences: 1, example: example(c, p.cwd) }, [c.idx]);
    }

    // Oversized results: a big tool result is reread (from cache) on every
    // later request until the context is compacted. Charge the cache reads.
    const nReq = p.requests.length;
    for (const c of calls) {
      if (c.resultChars < OVERSIZED_CHARS || !c.req) continue;
      const tokens = Math.round(c.resultChars / 4);
      let until = nReq;
      for (const b of p.compactions) if (b > c.req.idx) { until = b; break; }
      const later = Math.min(CARRY_CAP, Math.max(0, until - c.req.idx - 1));
      const price = priceFor(c.req.model, promptTokens(c.req.usage));
      const carryCost = price ? (tokens * later * price.cacheRead) / 1e6 : 0;
      c.req.carry = (c.req.carry || 0) + carryCost;
      c.req.carryTok = (c.req.carryTok || 0) + tokens * later;
      add({ kind: 'oversized_output', tool: c.tool, verb: c.verb, detail: 'over 10k tokens in one result',
        occurrences: 1, example: example(c, p.cwd), carryTokens: tokens * later, carryCost }, []);
    }

    // ---- per-request accounting
    let tokens = 0, cost = 0; let unpriced = 0;
    for (const r of p.requests) {
      r.price = priceFor(r.model, promptTokens(r.usage));
      r.tokens = usageTokens(r.usage);
      r.cost = r.price ? usageCost(r.usage, r.price) : 0;
      if (!r.price && r.usage) unpriced++;
      tokens += r.tokens; cost += r.cost;
      r.wasteCalls = 0; r.waste = 0; r.wasteTok = 0; r.idle = 0; r.idleTok = 0; r.long = 0; r.longTok = 0;
    }
    const callCost = (c) => {
      const r = c.req;
      if (!r || !r.usage || !r.calls) return [0, 0];
      return [r.tokens / r.calls, r.cost / r.calls];
    };
    let wastedTokens = 0, wastedCost = 0;
    for (const i of wasted) {
      const c = calls[i]; const [t, d] = callCost(c);
      wastedTokens += t; wastedCost += d;
      if (c.req) { c.req.wasteCalls++; c.req.waste += d; c.req.wasteTok += t; }
    }

    // ---- context costs. Each request's share already charged to wasted tool
    // calls is left out, so no dollar is counted twice.
    //
    // Idle rebuild: the previous request was longer ago than the cache TTL
    // this request wrote with (1-hour writes: 60 min; 5-minute writes: 5 min),
    // and it wrote at least 20k cache tokens: the cache expired and the
    // context was written again. Cost = the write price minus what reading
    // those tokens from cache would have cost. An upper bound: some reload is
    // unavoidable once the cache has expired.
    //
    // Long context: a request carrying more than 200k tokens of context pays
    // to resend everything past 200k. Cost = the cache-read price of the
    // tokens past 200k, the cheapest way those tokens can be billed.
    const idle = { n: 0, cost: 0, tokens: 0, maxGap: 0, maxTok: 0 };
    const long = { n: 0, cost: 0, tokens: 0, maxCtx: 0 };
    let prevAt = null;
    for (const r of p.requests) {
      const u = r.usage;
      if (u) {
        const share = r.calls ? 1 - Math.min(1, r.wasteCalls / r.calls) : 1;
        const wrote = u.cacheWrite5m + u.cacheWrite1h;
        const ttlMin = u.cacheWrite1h > 0 ? 60 : 5;
        const gapMin = prevAt !== null && r.at !== null ? (r.at - prevAt) / 60000 : 0;
        if (gapMin > ttlMin && wrote >= IDLE_MIN_WRITE) {
          const premium = r.price ? Math.max(0, ((u.cacheWrite5m * 1.25 + u.cacheWrite1h * 2) * r.price.input - wrote * r.price.cacheRead) / 1e6) * share : 0;
          r.idle = premium; r.idleTok = wrote * share;
          idle.n++; idle.cost += premium; idle.tokens += r.idleTok;
          idle.maxGap = Math.max(idle.maxGap, gapMin); idle.maxTok = Math.max(idle.maxTok, wrote);
        }
        const ctx = u.input + u.cacheRead + wrote;
        if (ctx > LONG_CONTEXT) {
          const over = (ctx - LONG_CONTEXT) * share;
          r.long = r.price ? (over * r.price.cacheRead) / 1e6 : 0; r.longTok = over;
          long.n++; long.cost += r.long; long.tokens += over; long.maxCtx = Math.max(long.maxCtx, ctx);
        }
      }
      if (r.at !== null) prevAt = r.at;
    }
    const hrs = (m) => (m >= 120 ? Math.round(m / 60) + ' hours' : m >= 60 ? '1 hour' : Math.round(m) + ' minutes');
    if (idle.n) findings.set('idle', { kind: 'idle_cache_rebuild', tool: 'session', verb: 'resume after idle',
      detail: 'cache expired, context written again', occurrences: idle.n, wastedCalls: 0, fromInstructions: false,
      example: idle.n + (idle.n === 1 ? ' rebuild' : ' rebuilds') + '; largest ' + Math.round(idle.maxTok / 1000) + 'k tokens; longest gap ' + hrs(idle.maxGap),
      callIdx: new Set(), carryTokens: idle.tokens, carryCost: idle.cost, context: true });
    if (long.n) findings.set('long', { kind: 'long_context', tool: 'session', verb: 'long session',
      detail: 'requests over 200k tokens of context', occurrences: long.n, wastedCalls: 0, fromInstructions: false,
      example: long.n + (long.n === 1 ? ' request' : ' requests') + ' over 200k; largest ' + Math.round(long.maxCtx / 1000) + 'k tokens',
      callIdx: new Set(), carryTokens: long.tokens, carryCost: long.cost, context: true });

    const out = [];
    for (const g of findings.values()) {
      let t = 0, d = 0;
      for (const i of g.callIdx) { const [ct, cd] = callCost(calls[i]); t += ct; d += cd; }
      out.push({
        kind: g.kind, tool: g.tool, verb: g.verb, detail: g.detail, occurrences: g.occurrences,
        wastedCalls: g.wastedCalls, fromInstructions: g.fromInstructions, example: g.example, shell: !!g.shell,
        wastedTokens: Math.round(t + g.carryTokens), wastedCost: d + g.carryCost,
      });
    }
    let carryTokens = 0, carryCost = 0;
    for (const g of findings.values()) if (!g.context) { carryTokens += g.carryTokens; carryCost += g.carryCost; }

    // Avoidable spend by kind, each dollar once: sums to avoidableCost.
    const byKind = {};
    const addKind = (k, t, d) => { const b = byKind[k] || (byKind[k] = { tokens: 0, cost: 0 }); b.tokens += t; b.cost += d; };
    for (const [i, k] of owner) { const [t, d] = callCost(calls[i]); addKind(k, t, d); }
    for (const g of findings.values()) if (!g.context && g.carryTokens) addKind(g.kind, g.carryTokens, g.carryCost);
    if (idle.n) addKind('idle_cache_rebuild', idle.tokens, idle.cost);
    if (long.n) addKind('long_context', long.tokens, long.cost);

    // ---- per day (local date of each request)
    const days = new Map();
    for (const r of p.requests) {
      if (r.at === null) continue;
      const d = new Date(r.at);
      const key = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
      const g = days.get(key) || { day: key, cost: 0, tokens: 0, avoid: 0, avoidTok: 0 };
      g.cost += r.cost; g.tokens += r.tokens;
      g.avoid += r.waste + (r.carry || 0) + r.idle + r.long;
      g.avoidTok += r.wasteTok + (r.carryTok || 0) + r.idleTok + r.longTok;
      days.set(key, g);
    }

    const toolWaste = wastedCost + carryCost;
    return {
      file: fileName || '', harness: p.harness || 'unknown', title: p.title,
      project: projectName(p.cwd, relPath || fileName || ''),
      models: Array.from(p.models.entries()).sort((a, b) => b[1] - a[1]).map((e) => e[0]),
      startedAt: p.startedAt, endedAt: p.endedAt,
      totals: {
        toolCalls: calls.length, shellCalls, escalatedCalls: escalated, failedCalls: failed,
        wastedCalls: wasted.size, requests: nReq, tokens, cost, unpricedRequests: unpriced,
        wastedTokens: Math.round(wastedTokens + carryTokens), wastedCost: toolWaste,
        idleCount: idle.n, idleCost: idle.cost, idleTokens: Math.round(idle.tokens),
        longCount: long.n, longCost: long.cost, longTokens: Math.round(long.tokens),
        avoidableCost: toolWaste + idle.cost + long.cost,
        avoidableTokens: Math.round(wastedTokens + carryTokens + idle.tokens + long.tokens),
      },
      days: Array.from(days.values()),
      findings: out,
      byKind,
      exposures: Array.from(p.exposures.values()),
    };
  }

  // The project a session belongs to: the last folder of its working
  // directory, or of the folder the file was dropped from. A folder named
  // like an id (a UUID or a hash) is shown with its parent.
  function projectName(cwd, rel) {
    let segs = String(cwd || '').split(/[\\/]+/).filter(Boolean);
    if (!segs.length) {
      const parts = String(rel || '').split('/').filter(Boolean);
      if (parts.length >= 2) {
        let dir = parts[parts.length - 2];
        // Claude Code names project folders after the path, slashes as dashes.
        if (/^-/.test(dir)) dir = dir.replace(/^-(?:Users|home)-[^-]+-/, '').replace(/^-+/, '') || dir;
        segs = [dir];
      }
    }
    if (!segs.length) return 'unknown';
    let name = segs[segs.length - 1];
    if (/^[0-9a-f-]{16,}$/i.test(name) && segs.length > 1) name = segs[segs.length - 2] + '/' + name.slice(0, 8);
    return truncate(name, 48);
  }

  // ------------------------------------------------------------- report ---
  function aggregate(sessions) {
    const items = new Map();
    const totals = { sessions: 0, toolCalls: 0, wastedCalls: 0, failedCalls: 0, escalatedCalls: 0,
      requests: 0, tokens: 0, cost: 0, wastedTokens: 0, wastedCost: 0, unpricedRequests: 0,
      idleCount: 0, idleCost: 0, idleTokens: 0, longCount: 0, longCost: 0, longTokens: 0,
      avoidableCost: 0, avoidableTokens: 0 };
    const harnesses = new Set(); const models = new Map();
    const projects = new Map(); const days = new Map(); const byKind = {};
    let from = null, to = null;
    for (const s of sessions) {
      if (!s.totals.toolCalls && !s.totals.requests) continue;
      totals.sessions++;
      for (const k of Object.keys(totals)) if (k !== 'sessions' && typeof s.totals[k] === 'number') totals[k] += s.totals[k];
      harnesses.add(s.harness);
      s.models.forEach((m) => models.set(m, (models.get(m) || 0) + 1));
      if (s.startedAt && (from === null || s.startedAt < from)) from = s.startedAt;
      if (s.endedAt && (to === null || s.endedAt > to)) to = s.endedAt;
      const pr = projects.get(s.project) || { project: s.project, sessions: 0, cost: 0, tokens: 0, avoid: 0, avoidTok: 0, kinds: new Map() };
      pr.sessions++; pr.cost += s.totals.cost; pr.tokens += s.totals.tokens;
      pr.avoid += s.totals.avoidableCost; pr.avoidTok += s.totals.avoidableTokens;
      projects.set(s.project, pr);
      for (const [k, v] of Object.entries(s.byKind || {})) {
        const b = byKind[k] || (byKind[k] = { tokens: 0, cost: 0 });
        b.tokens += v.tokens; b.cost += v.cost;
      }
      for (const d of s.days || []) {
        const g = days.get(d.day) || { day: d.day, cost: 0, tokens: 0, avoid: 0, avoidTok: 0 };
        g.cost += d.cost; g.tokens += d.tokens; g.avoid += d.avoid; g.avoidTok += d.avoidTok;
        days.set(d.day, g);
      }
      for (const f of s.findings) {
        pr.kinds.set(f.kind, (pr.kinds.get(f.kind) || 0) + (totals.cost > 0 || s.totals.cost > 0 ? f.wastedCost : f.wastedTokens));
        const key = [f.kind, f.tool, f.verb, f.detail].join('\u0000');
        let g = items.get(key);
        if (!g) { g = Object.assign({}, f, { occurrences: 0, wastedCalls: 0, wastedTokens: 0, wastedCost: 0, sessions: 0, fromInstructions: false }); items.set(key, g); }
        g.occurrences += f.occurrences; g.wastedCalls += f.wastedCalls; g.wastedTokens += f.wastedTokens;
        g.wastedCost += f.wastedCost; g.sessions++; g.fromInstructions = g.fromInstructions || f.fromInstructions; g.shell = g.shell || f.shell;
      }
    }
    const list = Array.from(items.values());
    for (const it of list) Object.assign(it, fixFor(it), { context: CONTEXT_KINDS.has(it.kind) });
    // Rank by dollars when the models have prices, by tokens otherwise.
    const byCost = totals.cost > 0;
    list.sort((a, b) => (byCost ? b.wastedCost - a.wastedCost : 0) || (b.wastedTokens - a.wastedTokens) ||
      (b.wastedCalls - a.wastedCalls) || (b.occurrences - a.occurrences));
    list.forEach((it, i) => { it.rank = i + 1; });
    const projectList = Array.from(projects.values()).map((p) => {
      let top = '', best = 0;
      for (const [k, v] of p.kinds) if (v > best) { best = v; top = k; }
      return { project: p.project, sessions: p.sessions, cost: p.cost, tokens: p.tokens, avoid: p.avoid, avoidTok: p.avoidTok, topKind: top };
    }).sort((a, b) => (byCost ? b.avoid - a.avoid : b.avoidTok - a.avoidTok) || (b.cost - a.cost));
    return {
      totals, items: list, harnesses: Array.from(harnesses),
      models: Array.from(models.entries()).sort((a, b) => b[1] - a[1]).map((e) => e[0]), from, to,
      projects: projectList, days: Array.from(days.values()).sort((a, b) => (a.day < b.day ? -1 : 1)),
      kinds: Object.entries(byKind).map(([kind, v]) => ({ kind, tokens: v.tokens, cost: v.cost }))
        .sort((a, b) => (byCost ? b.cost - a.cost : 0) || b.tokens - a.tokens),
      ...aggregateExposures(sessions),
    };
  }

  // Exposures across sessions, one row per kind and type. Rows carry counts,
  // the transcript files they were found in and masked fingerprints, never a
  // value or its hash. Secrets rank first, then secret files, then personal data.
  const FILES_KEPT = 20;
  const FINGERPRINTS_KEPT = 5;
  function aggregateExposures(sessions) {
    const rows = new Map(); const files = new Set(); const values = new Set();
    for (const s of sessions) {
      if (!s.totals.toolCalls && !s.totals.requests) continue;
      for (const e of s.exposures || []) {
        const rk = e.kind + '\u0000' + e.type;
        let row = rows.get(rk);
        if (!row) { row = { kind: e.kind, type: e.type, occurrences: 0, files: new Set(), values: new Map() }; rows.set(rk, row); }
        row.occurrences += e.occurrences;
        row.files.add(s.file);
        files.add(s.file);
        values.add(rk + '\u0000' + e.key);
        const v = row.values.get(e.key) || { fingerprint: e.fingerprint, occurrences: 0 };
        v.occurrences += e.occurrences;
        row.values.set(e.key, v);
      }
    }
    const rank = (k) => (SECRET_KINDS.has(k) ? 0 : k === 'sensitive_file_read' ? 1 : 2);
    const list = Array.from(rows.values()).map((row) => {
      const fileList = Array.from(row.files).sort();
      const out = {
        kind: row.kind, type: row.type, typeLabel: EXPOSURE_TYPES[row.type] || row.type,
        occurrences: row.occurrences, values: row.values.size, sessions: row.files.size,
        files: fileList.slice(0, FILES_KEPT), moreFiles: Math.max(0, fileList.length - FILES_KEPT),
        fingerprints: Array.from(row.values.values()).sort((a, b) => b.occurrences - a.occurrences)
          .slice(0, FINGERPRINTS_KEPT).map((v) => v.fingerprint),
        secret: SECRET_KINDS.has(row.kind), pii: PII_KINDS.has(row.kind),
      };
      return Object.assign(out, exposureFix(out));
    }).sort((a, b) => (rank(a.kind) - rank(b.kind)) || (b.values - a.values) || (b.occurrences - a.occurrences) ||
      (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0) || (a.type < b.type ? -1 : a.type > b.type ? 1 : 0));
    const count = (pred) => list.filter(pred).reduce((n, r) => n + r.values, 0);
    return {
      exposures: list,
      exposureTotals: {
        occurrences: list.reduce((n, r) => n + r.occurrences, 0), values: values.size, sessions: files.size,
        secrets: count((r) => r.secret), files: count((r) => r.kind === 'sensitive_file_read'), pii: count((r) => r.pii),
        // The most serious type found (rows rank secrets, then secret files,
        // then personal data), not the most frequent one.
        topType: list.length ? list[0].type : '',
      },
    };
  }

  // What to do about one exposure row. The gateway's PII filter is named for
  // personal data only: it has no category for keys or tokens.
  function exposureFix(row) {
    const q = (s) => '`' + s + '`';
    const sent = ' so it went to the model provider and is saved in the transcript on this machine.';
    switch (row.kind) {
      case 'secret_in_command':
        return { fixKind: 'Rotate it', fix: 'This secret was written into a command the agent ran,' + sent + ' Rotate it, then give the agent secrets through environment variables or a secret manager instead of in the command.' };
      case 'secret_in_output':
        return { fixKind: 'Rotate it', fix: 'A tool printed this secret into the agent\u2019s context,' + sent + ' Rotate it, then stop the agent running commands that print secrets (' + q('printenv') + ', ' + q('cat .env') + ', ' + q('gh auth token') + ') in its permissions.' };
      case 'secret_in_file':
        return { fixKind: 'Rotate it', fix: 'The agent wrote this secret into a file, and the edit is in its context,' + sent + ' Rotate it, take it out of the file (and out of git history if it was committed), and load it from the environment instead.' };
      case 'secret_in_prompt':
        return { fixKind: 'Rotate it', fix: 'This secret was in a prompt or an attached file,' + sent + ' Rotate it, and keep secrets out of prompts.' };
      case 'sensitive_file_read':
        return { fixKind: 'Deny the read', fix: 'The agent read a file that usually holds secrets, so its contents went to the model provider. Rotate any live credentials it held, and deny reads of these files in the agent\u2019s permissions (in Claude Code, for example ' + q('Read(./.env)') + ', ' + q('Read(./.env.*)') + ' and ' + q('Read(~/.ssh/**)') + ').' };
      case 'pii_in_prompt':
      case 'pii_in_output':
        return { fixKind: 'Personal data', fix: 'Personal data (' + (EXPOSURE_TYPES[row.type] || row.type).toLowerCase() + ') was in ' + (row.kind === 'pii_in_prompt' ? 'a prompt' : 'tool output') + ',' + sent + ' Corveil\u2019s gateway PII filter can block requests that carry email addresses, Social Security numbers, card numbers or phone numbers before they reach the model provider.' };
    }
    return { fixKind: 'Check it', fix: 'Check what the agent exposed here.' };
  }

  // A ticket for one exposure row: counts, files and masked fingerprints only.
  function exposureTicket(row) {
    const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many);
    return '## Exposed in agent transcripts: ' + KIND[row.kind].label + ' (' + row.typeLabel + ')\n\n' +
      'Found: ' + plural(row.occurrences, 'time', 'times') + ', ' + plural(row.values, 'distinct value', 'distinct values') +
      ', in ' + plural(row.sessions, 'session', 'sessions') + '\n' +
      'Files: ' + row.files.join(', ') + (row.moreFiles ? ' and ' + row.moreFiles + ' more' : '') + '\n' +
      'Values (masked): ' + row.fingerprints.join(', ') + '\n' +
      'What to do (' + row.fixKind + '): ' + row.fix + '\n\n' +
      'Found by Corveil Tool-Call X-ray \u00b7 rules ' + VERSION + '. Values are masked; the full values are only in the transcript files.';
  }

  // -------------------------------------------------------------- patches --
  // Deterministic text to paste into an agent's instructions and settings,
  // built only from what the findings prove (an error message, a count).
  const KNOWN_MISSING = {
    timeout: 'macOS has no `timeout`. Use `gtimeout` (Homebrew coreutils) or a loop with a deadline.',
    python: 'There is no `python` here. Use `python3`.',
    pip: 'There is no `pip` here. Use `python3 -m pip`.',
    sha256sum: 'macOS has no `sha256sum`. Use `shasum -a 256`.',
    md5sum: 'macOS has no `md5sum`. Use `md5`.',
    tac: 'macOS has no `tac`. Use `tail -r`.',
    nproc: 'macOS has no `nproc`. Use `sysctl -n hw.ncpu`.',
    'xdg-open': 'There is no `xdg-open` on macOS. Use `open`.',
    gsed: 'There is no `gsed` here. Use `sed` (BSD syntax: `sed -i \'\'`).',
  };
  // Commands whose verb only reads. Only these are ever suggested for an
  // allow rule; anything that writes, deletes, pushes or deploys never is.
  const READ_ONLY = [
    /^gh (pr|issue|run|release|workflow|repo|search|label) (view|list|status|diff|checks|watch)$/,
    /^glab (mr|issue|ci|pipeline|release) (view|list|status)$/,
    /^git (status|log|diff|show|branch|rev-parse|ls-files|blame|remote|fetch|describe)$/,
    /^(ls|cat|head|tail|grep|rg|wc|jq|tree|file|stat|du|df|which|pwd|date|uname|sort|uniq|diff|cut|less)$/,
    /^kubectl (get|describe|logs|top|explain|version)$/,
    /^aws [\w-]+ (ls|describe-[\w-]+|list-[\w-]+)$/,
    /^gcloud [\w-]+ [\w-]+ (list|describe)$/,
    /^docker (ps|images|logs|inspect)$/,
    /^(npm|pnpm|yarn) (ls|list|view|outdated|why)$/,
  ];
  const isReadOnly = (verb) => READ_ONLY.some((re) => re.test(verb));

  function patches(report) {
    const items = report.items;
    const worth = (it) => it.fromInstructions || it.wastedCalls >= 2 || it.occurrences >= 3 || it.wastedCost >= 0.25;
    const sec = { missing: [], waiting: [], data: [], editing: [], output: [] };
    const seen = new Set();
    const push = (k, line) => { if (!seen.has(line)) { seen.add(line); sec[k].push(line); } };
    const q = (s) => '`' + s + '`';
    // Interpreters run other programs; an "unknown command" under one of them
    // usually came from the program it ran, so we cannot name the right CLI.
    const RUNTIMES = new Set(['python', 'python3', 'node', 'go', 'bash', 'sh', 'zsh', 'ruby', 'deno', 'bun', 'npx', 'uv']);
    const missingTools = new Set(items.filter((it) => it.kind === 'command_not_found').map((it) => it.detail.replace('command not found: ', '')));
    const brokenPath = [];
    for (const it of items) {
      if (!worth(it)) continue;
      // A name that had to be masked is not something to write into an
      // instructions file.
      if (MASKED(it.tool) || MASKED(it.verb) || MASKED(it.detail)) continue;
      switch (it.kind) {
        case 'unknown_command': {
          if (!it.shell || RUNTIMES.has(it.tool)) break;
          const sub = (it.detail.match(/"([^"]+)"/) || [])[1] || '';
          if (!sub) break;
          push('missing', '- ' + q(it.tool + ' ' + sub) + ' does not exist: ' + q(it.tool) + ' has no ' + q(sub) + ' command.' +
            (it.fromInstructions ? ' Older instructions mention it; ignore them.' : '') + ' Check ' + q(it.tool + ' --help') + ' for the right command.');
          break;
        }
        case 'unknown_flag': {
          if (!it.shell) break;
          const flag = it.detail.replace('unknown flag ', '');
          push('missing', '- ' + q(it.verb) + ' has no ' + q(flag) + ' flag. Check ' + q(it.verb + ' --help') + ' before adding flags.');
          break;
        }
        case 'invalid_field': {
          const field = it.detail.replace('unknown field ', '').replace(/"/g, '');
          push('missing', '- ' + q(it.verb) + ' has no ' + q(field) + ' field. List the fields it accepts before asking for one.');
          break;
        }
        case 'command_not_found': {
          const miss = it.detail.replace('command not found: ', '');
          if (KNOWN_MISSING[miss]) push('missing', '- ' + KNOWN_MISSING[miss]);
          else if (!CORE_UTILS.has(miss)) push('missing', '- ' + q(miss) + ' is not on the agent\u2019s PATH. Use its full path, or a command that is installed.');
          else brokenPath.push(miss);
          break;
        }
        case 'tool_error':
          if (it.detail === SED_DETAIL) push('missing', '- This machine\u2019s ' + q('sed') + ' rejected the scripts the agent wrote (BSD ' + q('sed') + ' on macOS takes ' + q("sed -i '' 's/a/b/' file") + ', not ' + q("sed -i 's/a/b/' file") + '). Edit files with the edit tool, or use ' + q("perl -pi -e 's/a/b/' file") + ', which works the same everywhere.');
          break;
        case 'poll_loop':
          if (it.detail === 'sleep') push('waiting', '- To wait for something, run one command that blocks until it is ready (' + q('gh run watch') + ', ' + q('kubectl wait') + ', ' + q('docker compose up --wait') + ', or a single ' + q('until …; do sleep 2; done') + ' loop with a time limit). Do not sleep in one call and check in the next.');
          else if (it.wastedCalls >= 3 && !CORE_UTILS.has(it.tool)) push('waiting', '- Do not rerun ' + q(it.verb) + ' to see whether something changed. Use its wait or watch option, or one loop that exits when it is ready.');
          break;
        case 'call_run':
          push('data', it.shell
            ? '- ' + q(it.verb) + ': get what you need in one call (filters, ' + q('--json') + ' fields, a larger page, one query) instead of many calls in a row.'
            : '- ' + q(it.verb) + ' (' + it.tool + '): ask for everything you need in one call, with filters or a larger page, instead of many calls in a row.');
          break;
        case 'retry':
          if (it.shell && it.wastedCalls >= 3 && !CORE_UTILS.has(it.tool) && !TEXT_TOOLS.has(it.tool) && !missingTools.has(it.tool))
            push('data', '- Before running ' + q(it.verb) + ', check its usage (' + q(it.verb + ' --help') + ') instead of trying variations.');
          break;
        case 'edit_mismatch':
          push('editing', /before reading/.test(it.detail)
            ? '- Read a file before editing it.'
            : '- Read the part of a file you will change right before editing it, and copy the old text exactly.');
          break;
        case 'reread':
          if (it.wastedCalls >= 5) push('editing', '- Do not reread a file you already read and have not changed; use what you read.');
          break;
        case 'oversized_output':
          push('output', '- Keep tool output small: filter with ' + q('grep') + ', ' + q('jq') + ', ' + q('head') + ' or a ' + q('--limit') + '. ' + q(it.verb) + ' returned results over ~10k tokens, which stay in context for the rest of the session.');
          break;
      }
    }
    if (brokenPath.length) push('missing', '- Never reassign ' + q('PATH') + ' in a shell command. Basic tools (' + Array.from(new Set(brokenPath)).slice(0, 5).map(q).join(', ') + ') stopped being found after it was changed.');
    const titles = { missing: 'Commands that do not exist here', waiting: 'Waiting', data: 'Getting data', editing: 'Editing files', output: 'Output size' };
    const blocks = Object.keys(sec).filter((k) => sec[k].length).map((k) => '### ' + titles[k] + '\n\n' + sec[k].join('\n'));
    const claudeMd = blocks.length
      ? '## Tool use\n\n<!-- Generated by Corveil Tool-Call X-ray (' + VERSION + ') from ' + report.totals.sessions + ' sessions. Review before committing. -->\n\n' + blocks.join('\n\n') + '\n'
      : '';

    // Settings. A command the harness blocked or the user rejected needs a
    // permission rule; one the OS sandbox denied ("Operation not permitted")
    // needs a sandbox change, which an allow rule cannot make.
    const allow = new Map(); const ask = new Map(); const sandbox = new Map();
    const bump = (m, k, n) => m.set(k, (m.get(k) || 0) + n);
    for (const it of items) {
      if (!it.shell || !CMD_WORD.test(it.tool) || MASKED(it.verb)) continue;
      const n = it.occurrences;
      if (it.kind === 'tool_error' && /rejected|blocked/.test(it.detail)) bump(isReadOnly(it.verb) ? allow : ask, it.verb, n);
      else if (it.kind === 'permission_denied' || it.kind === 'sandbox_escalation') bump(sandbox, it.kind === 'sandbox_escalation' ? it.tool : it.verb, n);
    }
    const top = (m, k) => Array.from(m.entries()).sort((a, b) => b[1] - a[1]).slice(0, k);
    const lines = ['// Suggestions for .claude/settings.json from Corveil Tool-Call X-ray (' + VERSION + ').',
      '// Review every line before adding it. Only read-only commands are ever suggested.'];
    const allowList = top(allow, 20);
    if (allowList.length) {
      lines.push('// Read-only commands that were blocked or needed approval:', '{', '  "permissions": {', '    "allow": [');
      allowList.forEach(([v, n], i) => lines.push('      ' + JSON.stringify('Bash(' + v + ':*)') + (i < allowList.length - 1 ? ',' : '') + '  // ' + n + '×'));
      lines.push('    ]', '  }', '}');
    } else {
      lines.push('// No read-only command was blocked by the harness in these sessions.');
    }
    const sb = top(sandbox, 10);
    if (sb.length) {
      lines.push('//', '// The sandbox denied these ("Operation not permitted"). An allow rule will not help:',
        '// allow the path, host or socket each one needs in your sandbox settings instead.');
      for (const [v, n] of sb) lines.push('//   ' + v + ' (' + n + '×)' + (isReadOnly(v) ? '  read-only' : ''));
    }
    const nsList = top(ask, 10);
    if (nsList.length) {
      lines.push('//', '// Not suggested: these were blocked too, but they can change or delete things.',
        '// Keep approving them, or change the step that runs them:');
      for (const [v, n] of nsList) lines.push('//   ' + v + ' (' + n + '×)');
    }
    const settings = (allowList.length || sb.length || nsList.length) ? lines.join('\n') + '\n' : '';

    // Habits: things people change, not files.
    const habits = [];
    const t = report.totals;
    if (t.idleCount) habits.push('Run /clear (or /compact) before you step away from a session for more than an hour, or start a fresh session instead of resuming a big one. ' + (t.idleCount === 1 ? '1 request in these files' : t.idleCount + ' requests in these files') + ' rebuilt its whole context after an idle gap.');
    if (t.longCount) habits.push('Start a new session for each task. ' + (t.longCount === 1 ? '1 request' : t.longCount + ' requests') + ' carried more than 200k tokens of context, and every turn resends all of it.');
    return { claudeMd, settings, habits };
  }

  // ------------------------------------------------------------ fix text ---
  // One sentence a person (or a coding agent) can act on, per finding.
  function fixFor(it) {
    const q = (s) => '`' + s + '`';
    const v = it.verb, t = it.tool, n = it.occurrences;
    switch (it.kind) {
      case 'unknown_command':
        return it.fromInstructions
          ? { fixKind: 'Stale instructions', fix: 'Your instructions tell the agent to run ' + q(v) + ', which ' + q(t) + ' does not have. Fix or remove that step in CLAUDE.md / AGENTS.md or the prompt.' }
          : { fixKind: 'Missing command', fix: 'The agent expects ' + q(t) + ' to have ' + q(v) + ' (' + it.detail + '). Document the command that does this in your agent instructions.' };
      case 'unknown_flag': {
        const flag = it.detail.replace('unknown flag ', '');
        return it.fromInstructions
          ? { fixKind: 'Stale instructions', fix: 'Your instructions pass ' + q(flag) + ' to ' + q(v) + ', which does not accept it. Update the instructions.' }
          : { fixKind: 'Missing flag', fix: 'The agent passes ' + q(flag) + ' to ' + q(v) + ', which does not accept it. Add the right usage to your agent instructions, or a wrapper that accepts it.' };
      }
      case 'invalid_field': {
        const field = it.detail.replace('unknown field ', '').replace(/"/g, '');
        return { fixKind: it.fromInstructions ? 'Stale instructions' : 'Wrong field', fix: 'The agent asks ' + q(v) + ' for field ' + q(field) + ', which it does not return. List the fields it does accept in your instructions.' };
      }
      case 'command_not_found': {
        const miss = it.detail.replace('command not found: ', '');
        return { fixKind: it.fromInstructions ? 'Stale instructions' : 'Missing tool', fix: q(miss) + ' is not installed where the agent runs. Install it, or tell the agent what to use instead.' };
      }
      case 'permission_denied':
        return { fixKind: 'Sandbox allowlist', fix: q(v) + ' is denied inside the agent\'s sandbox or permissions. Allow the host, socket or path it needs (or the command, in your permission rules) so it stops failing first.' };
      case 'sandbox_escalation':
        return { fixKind: 'Sandbox allowlist', fix: q(t) + ' failed in the sandbox and was rerun outside it ' + (n === 1 ? 'once' : n + ' times') + '. Allow what it needs inside the sandbox, so each call works the first time.' };
      case 'edit_mismatch':
        if (/before reading/.test(it.detail)) return { fixKind: 'Agent habit', fix: 'The agent tried to edit files it had not read in this session. Each one costs a failed call plus a read.' };
        if (/more than once/.test(it.detail)) return { fixKind: 'Agent habit', fix: 'The agent\'s edits matched more than one place in the file. Larger, unique edit anchors avoid the retry.' };
        if (/changed since/.test(it.detail)) return { fixKind: 'Concurrency', fix: 'Files changed under the agent between its read and its edit: a formatter, a watcher or a second agent. Run formatters after the agent, or keep agents in separate worktrees.' };
        return { fixKind: 'Agent habit', fix: 'The agent\'s edits did not match the file text, usually because it edited from memory instead of a fresh read. Each miss costs a failed call and a reread.' };
      case 'retry':
        return { fixKind: 'Clearer errors', fix: 'The agent retried ' + q(v) + ' ' + (n === 1 ? 'once' : n + ' times') + ' before it worked. A one-line usage example in your instructions, or an error that says what to change, saves the round trips.' };
      case 'poll_loop':
        return it.detail === 'sleep'
          ? { fixKind: 'Missing wait', fix: 'The agent sleeps and checks again while waiting. A command that blocks until ready (' + q('gh run watch') + ', ' + q('kubectl wait') + ', ' + q('docker compose up --wait') + ') answers in one call.' }
          : { fixKind: 'Missing wait', fix: 'The agent ran ' + q(v) + ' again and again, unchanged, while waiting. A wait or watch option, or a readiness signal, would answer in one call.' };
      case 'call_run':
        return { fixKind: 'Missing filter', fix: 'The agent called ' + q(v) + ' many times in a row for one answer. A filter, a larger page, a ' + q('--json') + ' field list or one aggregate query would answer in one call.' };
      case 'reread':
        return { fixKind: 'Agent habit', fix: 'The agent read the same unchanged file range again. Rereads usually follow context compaction or a long detour; shorter, more focused sessions avoid them.' };
      case 'oversized_output':
        return { fixKind: 'Context bloat', fix: q(v) + ' returned a very large result, which rides along in context (and is billed as cache reads) on every later turn. Ask for less: filters, ' + q('head') + ', a narrower query, or a tool that returns a summary.' };
      case 'idle_cache_rebuild':
        return { fixKind: 'Session habit', fix: 'Sessions sat idle past the prompt cache’s lifetime, then resumed, so the whole context was written to cache again at the write price. Run ' + q('/clear') + ' or ' + q('/compact') + ' before stepping away, or start a fresh session instead of resuming a huge one. An upper bound: some reload is unavoidable.' };
      case 'long_context':
        return { fixKind: 'Session habit', fix: 'These requests carried more than 200k tokens of context, and every turn resends all of it. One task per session, and ' + q('/compact') + ' or a fresh session at task boundaries, keeps each turn cheap.' };
      case 'tool_error':
        if (it.detail === SED_DETAIL) return { fixKind: 'Platform difference', fix: 'The agent wrote ' + q('sed') + ' scripts this machine\u2019s ' + q('sed') + ' rejects, usually GNU syntax on macOS\u2019s BSD ' + q('sed') + '. Tell it to edit files with its edit tool, or to use ' + q('perl -pi -e') + '.' };
        return { fixKind: 'Investigate', fix: q(v) + ' failed (' + it.detail + '). Check whether the agent calls it wrongly or it fails on its own.' };
    }
    return { fixKind: 'Investigate', fix: 'Check how the agent uses ' + q(v) + '.' };
  }

  const VERSION = 'xray-v3.1';
  const api = { analyzeText, aggregate, patches, priceFor, mask, maskPath, scrubLabel, COMMAND_CAP, isReadOnly, KIND, PRICES, PRICES_AS_OF, LONG_CONTEXT, IDLE_MIN_WRITE, CONTEXT_KINDS: Array.from(CONTEXT_KINDS), VERSION,
    EXPOSURE_KINDS, EXPOSURE_TYPES, EXPOSURE_CAP, exposureTicket };
  root.ToolCallXray = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
