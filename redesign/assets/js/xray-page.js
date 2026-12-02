/* Tool-Call X-ray page (/x-ray).
 *
 * Reads the transcripts the visitor picks in a same-origin Web Worker
 * (/assets/js/xray-worker.js) and renders the report. Google gets only that
 * the page was used and which buttons were clicked: the
 * events below, sent through campaign.js track() (its EVENTS and PARAMS
 * allowlists drop anything else). None of them carries anything about the
 * files or the results: no count, band, coding agent, category or exposure
 * type, and never a file name, path, project name, command, finding text or
 * model output.
 *
 *   sim_used        sim:"tool-call-xray" (a scan finished), plus sample:"yes"
 *                   when it was the sample X-ray, nothing else
 *   cta_click       cta:"nav-try"|"pitch-try"|"report-open"|"report-open-patch"
 *                   (campaign.js, from data-track-cta; pitch-try opens the
 *                   daily team X-ray signup)
 *   patch_copy      patch:"claude-md"|"settings"
 *   patch_download  patch:"all"
 *   ticket_copy     (no params) a finding was copied as a ticket
 *   report_download (no params) the full report was saved, after the signup
 *   results_clear   (no params) the visitor cleared the results
 *
 * The X-ray signup is the one thing that reaches Corveil:
 * campaign.js posts the [data-campaign-form] email to /api/waitlist with
 * campaign "x-ray" and the answers set below with setAnswers(). Two buttons
 * open it: the report buttons and the pitch's daily team X-ray button.
 * The answers (signupAnswers()) are `intent` ("report" |
 * "team": which one the visitor signed up for) and nothing else, unless the
 * visitor ticks "Include my scan summary" (#xr-share, unticked by default,
 * offered only when there is a scan). Then they also carry the scan's bands
 * (harness, files, waste_pct, avoidable, top_kind, exposures) and the
 * team-size band, listed beside the form before it is sent. The report is
 * built here, as a Blob, and is never posted.
 *
 * The sample X-ray: "See a sample X-ray" fetches the made-up
 * transcripts in /assets/x-ray/sample/ (scripts/build-xray-sample.js) from
 * this site and runs them through the same worker. Its results say they are a
 * sample, its signup answers add sample:"yes", and it offers no scan summary
 * (there is nothing of the visitor's to summarize).
 *
 * The steps email: on a phone, or on anything but a macOS,
 * Windows or Linux desktop, #xr-later offers to email the link and the three
 * steps for a laptop. It is a second [data-campaign-form]; its answers are
 * {intent:"later"} alone (set for that form only), and the server sends the
 * one email when it can (lib/xray-steps-email.js).
 */
(function () {
  'use strict';
  const X = window.ToolCallXray;
  const $ = (id) => document.getElementById(id);
  const h = (tag, props, ...kids) => {
    const el = document.createElement(tag);
    if (props) for (const [k, v] of Object.entries(props)) {
      if (k === 'class') el.className = v; else if (k === 'text') el.textContent = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v); else el.setAttribute(k, v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    return el;
  };
  const fmtTok = (n) => n >= 1e9 ? (n / 1e9).toFixed(1) + 'B' : n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(Math.round(n));
  const fmtUsd = (n) => n >= 1000 ? '$' + Math.round(n).toLocaleString('en-US') : n >= 10 ? '$' + n.toFixed(0) : '$' + n.toFixed(2);
  const fmtInt = (n) => Math.round(n).toLocaleString('en-US');
  const fmtDate = (t) => new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  const fmtDay = (d) => { const [y, m, dd] = d.split('-').map(Number); return new Date(y, m - 1, dd).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }); };
  // Render `code` spans in fix text without innerHTML.
  const plural = (n, one, many) => fmtInt(n) + ' ' + (Math.round(n) === 1 ? one : many);
  // Codex rows in a priced scan have no dollars: show their tokens instead of $0.00.
  const amount = (usd, tok) => (priced && usd > 0 ? fmtUsd(usd) : fmtTok(tok) + ' tokens');
  const withCode = (s) => s.split('`').map((part, i) => (i % 2 ? h('code', { text: part }) : part));

  // ---------------------------------------------------------- tracking ----
  // Every event goes through campaign.js track(), whose EVENTS and PARAMS
  // allowlists drop anything else. Events say that something was used or
  // clicked, never anything about the scan.
  function track(event, props) {
    try {
      if (window.corveilCampaign && typeof window.corveilCampaign.track === 'function') window.corveilCampaign.track(event, props);
    } catch (e) { /* analytics must never break the page */ }
  }
  // The scan summary's bands, for the opt-in signup answers only.
  const band = (n, edges, labels) => { for (let i = 0; i < edges.length; i++) if (n <= edges[i]) return labels[i]; return labels[labels.length - 1]; };
  const countBand = (n) => band(n, [1, 10, 50, 200], ['1', '2-10', '11-50', '51-200', '200+']);
  const kindOk = (k) => (X.KIND[k] ? k : 'other');
  const exposureBand = (n) => band(n, [0, 3, 10], ['none', '1-3', '4-10', '11+']);

  // ------------------------------------------------------------ worker ----
  // A same-origin script, so it runs under the site CSP (no blob: worker).
  // Started when the page loads, so picking files makes no request at all:
  // the worker's scripts are already here before any transcript is read.
  //
  // One worker per scan. Its heap held the raw transcript
  // text, so it is terminated as soon as its scan ends, success or failure,
  // or the results are cleared, and a fresh one is started straight away for
  // the next scan (a same-origin GET of the worker script, nothing else).
  const WORKER_URL = '/assets/js/xray-worker.js';
  let worker = null;
  function spawn() {
    try { worker = new Worker(WORKER_URL); } catch (err) { worker = null; }
    return worker;
  }
  function recycle() {
    if (worker) { worker.onmessage = null; worker.onerror = null; worker.terminate(); }
    worker = null;
    spawn();
  }
  spawn();

  // ------------------------------------------------------------- input ----
  const drop = $('xr-drop');
  const isTranscript = (f) => /\.(jsonl|ndjson|json)$/i.test(f.name) && f.size > 0;

  // Drag and drop: walk folders, keeping each file's relative path (for the
  // project name when a transcript has no working directory in it).
  async function filesFromDrop(dt) {
    const out = [];
    const walk = (entry, prefix) => new Promise((resolve) => {
      if (entry.isFile) entry.file((f) => { out.push({ file: f, rel: prefix + f.name }); resolve(); }, () => resolve());
      else if (entry.isDirectory) {
        const reader = entry.createReader(); const all = [];
        const more = () => reader.readEntries(async (batch) => {
          if (!batch.length) { for (const e of all) await walk(e, prefix + entry.name + '/'); resolve(); return; }
          all.push(...batch); more();
        }, () => resolve());
        more();
      } else resolve();
    });
    const entries = Array.from(dt.items || []).map((it) => it.webkitGetAsEntry && it.webkitGetAsEntry()).filter(Boolean);
    if (entries.length) { for (const e of entries) await walk(e, ''); return out; }
    return Array.from(dt.files || []).map((f) => ({ file: f, rel: f.name }));
  }
  const fromInput = (list) => Array.from(list).map((f) => ({ file: f, rel: f.webkitRelativePath || f.name }));

  ['dragenter', 'dragover'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('is-over'); }));
  ['dragleave', 'drop'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.remove('is-over'); }));
  drop.addEventListener('drop', async (e) => run(await filesFromDrop(e.dataTransfer)));
  $('xr-files').addEventListener('change', (e) => { run(fromInput(e.target.files)); e.target.value = ''; });
  $('xr-dir').addEventListener('change', (e) => { run(fromInput(e.target.files)); e.target.value = ''; });

  // The sample X-ray: made-up transcripts served by this site, read and
  // scanned like a visitor's own, with no file picker.
  const SAMPLE_DIR = '/assets/x-ray/sample/';
  // Built by scripts/build-xray-sample.js: a made-up heavy week, ~5 MB
  // (under 400 KB gzipped).
  const SAMPLE_FILES = ['sample-01.jsonl', 'sample-02.jsonl', 'sample-03.jsonl', 'sample-04.jsonl', 'sample-05.jsonl', 'sample-06.jsonl', 'sample-07.jsonl', 'sample-08.jsonl', 'sample-09.jsonl', 'sample-10.jsonl', 'sample-11.jsonl', 'sample-12.jsonl', 'sample-13.jsonl', 'sample-14.jsonl', 'sample-15.jsonl', 'sample-16.jsonl', 'sample-17.jsonl', 'sample-18.jsonl', 'sample-19.jsonl', 'sample-20.jsonl'];
  async function runSample() {
    if (busy) return;
    setDrop('Loading the sample…', 'Made-up transcripts from this site, scanned in your browser.');
    let files;
    try {
      files = await Promise.all(SAMPLE_FILES.map(async (name) => {
        const res = await fetch(SAMPLE_DIR + name);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return new File([await res.blob()], name, { type: 'application/x-ndjson' });
      }));
    } catch (err) {
      setDrop('The sample could not be loaded', 'Check your connection and try again, or drop your own transcripts.', true);
      return;
    }
    run(files.map((f) => ({ file: f, rel: f.name })), true);
  }
  $('xr-sample').addEventListener('click', runSample);

  // The drop zone's first words, put back when the results are cleared.
  const DROP_TITLE = $('xr-drop-title').textContent;
  const DROP_HINT = Array.from($('xr-drop-hint').childNodes, (n) => n.cloneNode(true));
  function resetDrop() {
    $('xr-drop-title').textContent = DROP_TITLE; $('xr-drop-title').classList.remove('xr-error');
    $('xr-drop-hint').replaceChildren(...DROP_HINT.map((n) => n.cloneNode(true)));
  }
  function setDrop(title, hint, isError) {
    $('xr-drop-title').textContent = title; $('xr-drop-hint').textContent = hint;
    $('xr-drop-title').classList.toggle('xr-error', !!isError);
  }
  function fail() {
    $('xr-progress').hidden = true; $('xr-pick').hidden = false;
    setDrop('This browser could not run the scan', 'Try a current Chrome, Edge, Firefox or Safari. Nothing was sent anywhere.', true);
  }

  // isSample: the results on the page are the sample X-ray's, not the visitor's.
  let scanned = 0; let busy = false; let isSample = false;
  function run(all, sample) {
    if (busy) return;
    const picked = all.filter((x) => isTranscript(x.file));
    if (!picked.length) { setDrop('No transcripts in that selection', 'Look for .jsonl files under ~/.claude/projects or ~/.codex/sessions.'); return; }
    const files = picked.map((x) => x.file); const rels = picked.map((x) => x.rel);
    const mb = files.reduce((n, f) => n + f.size, 0) / 1e6;
    $('xr-cleared').hidden = true;
    setDrop(sample ? 'Reading the sample…' : 'Reading ' + fmtInt(files.length) + ' files…',
      sample ? 'Made-up transcripts, scanned in your browser.' : mb.toFixed(0) + ' MB, in your browser. Nothing leaves this page.');
    const bar = $('xr-progress'); bar.hidden = false; bar.firstElementChild.style.width = '0';
    $('xr-pick').hidden = true;
    const w = worker || spawn();
    if (!w) { fail(); return; }
    busy = true;
    // The scan is over either way: drop this worker (and, with its handlers,
    // this closure's hold on the files) and start a clean one.
    const finish = () => { busy = false; recycle(); };
    w.onerror = () => { finish(); fail(); };
    w.onmessage = (e) => {
      if (e.data.type === 'error') { finish(); fail(); return; }
      if (e.data.type === 'progress') bar.firstElementChild.style.width = (100 * e.data.done / e.data.total) + '%';
      if (e.data.type === 'done') {
        const r = e.data.report; const n = files.length;
        finish(); bar.hidden = true; $('xr-pick').hidden = false;
        if (sample) setDrop('Drop your own to see yours', 'That was the sample X-ray, from made-up transcripts. Drop your own transcripts or a folder here to scan them.');
        else setDrop('Drop more to start over', 'Scanned ' + fmtInt(n) + ' files (' + mb.toFixed(0) + ' MB). Results are below.');
        scanned = n; isSample = !!sample;
        render(r);
      }
    };
    w.postMessage({ files, rels });
  }

  // ------------------------------------------------------------ render ----
  let report = null; let shown = 10; let priced = false; let perDay = { tool: 0, idle: 0, long: 0 };
  // The scan's bands (the opt-in scan summary) and stat tiles, kept for the
  // signup answers and the report.
  let bands = null; let stats = [];
  const showReportButtons = (on) => document.querySelectorAll('[data-xr-report]').forEach((b) => { b.hidden = !on; });

  function render(r) {
    report = r; shown = 10;
    const T = r.totals;
    const E = r.exposureTotals || { values: 0 };
    const section = $('xr-results'); section.hidden = false;
    closeSignup();
    setSampleLabels();
    if (!T.sessions) {
      bands = null; stats = []; setShareOffer();
      showReportButtons(false);
      $('xr-headline').textContent = 'No agent sessions in those files.';
      $('xr-scope').textContent = 'Those files did not look like Claude Code or Codex sessions. Try ~/.claude/projects.';
      ['xr-stats', 'xr-groups', 'xr-findings', 'xr-days', 'xr-projects', 'xr-exposures'].forEach((id) => $(id).replaceChildren());
      ['xr-project-wrap', 'xr-patch-wrap', 'xr-days-wrap', 'xr-projects-wrap', 'xr-groups-wrap', 'xr-findings-wrap', 'xr-exposure-wrap'].forEach((id) => { $(id).hidden = true; });
      trackScan();
      section.scrollIntoView({ behavior: 'smooth' }); return;
    }
    priced = T.cost > 0;
    showReportButtons(true);
    $('xr-findings-wrap').hidden = false;
    const money = (usd, tok) => (priced ? fmtUsd(usd) : fmtTok(tok) + ' tokens');
    const pct = priced ? 100 * T.avoidableCost / T.cost : (T.tokens ? 100 * T.avoidableTokens / T.tokens : 0);
    $('xr-headline').textContent = (priced ? fmtUsd(T.avoidableCost) : fmtTok(T.avoidableTokens) + ' tokens') +
      (isSample ? ' of the sample agents’ spend was avoidable.' : ' of your agents’ spend was avoidable.');
    const codexOnly = !priced && r.harnesses.includes('Codex');
    const span = r.from && r.to ? fmtDate(r.from) + ' to ' + fmtDate(r.to) : '';
    $('xr-scope').textContent = fmtInt(T.sessions) + ' sessions' + (span ? ', ' + span : '') + ' · ' + r.harnesses.join(' and ') +
      (r.models.length ? ' · mostly ' + r.models[0] : '') + '. That is ' + pct.toFixed(1) + '% of ' + (priced ? fmtUsd(T.cost) : fmtTok(T.tokens) + ' tokens') +
      ': ' + fmtInt(T.wastedCalls) + ' of ' + fmtInt(T.toolCalls) + ' tool calls went nowhere, and the rest is context your agents paid to resend.' +
      (codexOnly ? ' Codex logs carry no prices or cache writes, so this is in tokens, without the idle-rebuild figures.' : '') +
      (r.unreadable ? ' ' + fmtInt(r.unreadable) + (r.unreadable === 1 ? ' file' : ' files') + ' could not be read and were skipped.' : '');

    stats = [
      ['Avoidable', money(T.avoidableCost, T.avoidableTokens), pct.toFixed(1) + '% of ' + money(T.cost, T.tokens) + (priced ? ' at API list prices' : ''), true],
      ['Wasted tool calls', money(T.wastedCost, T.wastedTokens), fmtInt(T.wastedCalls) + ' of ' + fmtInt(T.toolCalls) + ' calls'],
      ['Rebuilt after idle', money(T.idleCost, T.idleTokens), fmtInt(T.idleCount) + ' context rebuilds · upper bound'],
      ['Context past 200k', money(T.longCost, T.longTokens), fmtInt(T.longCount) + ' requests over 200k tokens'],
    ];
    $('xr-stats').replaceChildren(...stats.map((s) => stat(...s)));

    // Category bars: each avoidable dollar in one kind, so the bars add up.
    const gl = r.kinds.map((k) => ({ kind: k.kind, tok: k.tokens, usd: k.cost })).filter((g) => g.tok > 0)
      .sort((a, b) => (priced ? b.usd - a.usd : b.tok - a.tok));
    $('xr-groups-wrap').hidden = !gl.length;
    const gmax = Math.max(1e-9, ...gl.map((g) => (priced ? g.usd : g.tok)));
    $('xr-groups').replaceChildren(...gl.map((g) => h('div', { class: 'xr-bar' },
      h('span', { text: X.KIND[g.kind].label }),
      h('div', { class: 'xr-bar__track' }, h('div', { class: 'xr-bar__fill', style: 'width:' + (100 * (priced ? g.usd : g.tok) / gmax).toFixed(1) + '%' })),
      h('span', { class: 'xr-bar__num', text: (priced ? fmtUsd(g.usd) + ' · ' : '') + fmtTok(g.tok) }),
    )));

    // Day by day
    const dmax = Math.max(1e-9, ...r.days.map((d) => (priced ? d.cost : d.tokens)));
    $('xr-days-wrap').hidden = !r.days.length;
    $('xr-days').replaceChildren(...r.days.map((d) => {
      const spend = priced ? d.cost : d.tokens; const avoid = priced ? d.avoid : d.avoidTok;
      return h('div', { class: 'xr-bar' },
        h('span', { text: fmtDay(d.day) }),
        h('div', { class: 'xr-bar__track' },
          h('div', { class: 'xr-bar__spend', style: 'width:' + (100 * spend / dmax).toFixed(1) + '%' }),
          h('div', { class: 'xr-bar__fill', style: 'width:' + (100 * avoid / dmax).toFixed(1) + '%' })),
        h('span', { class: 'xr-bar__num', text: money(d.avoid, d.avoidTok) + ' of ' + money(d.cost, d.tokens) }));
    }));

    // By project
    const projects = r.projects.slice(0, 12);
    $('xr-projects-wrap').hidden = !projects.length;
    $('xr-projects').replaceChildren(...projects.map((p) => h('tr', null,
      h('td', null, h('span', { class: 'xr-mono', text: p.project })),
      h('td', { class: 'num hide-sm', text: fmtInt(p.sessions) }),
      h('td', { class: 'num', text: amount(p.cost, p.tokens) }),
      h('td', { class: 'num pink', text: p.avoid > 0 || p.avoidTok > 0 ? amount(p.avoid, p.avoidTok) : money(0, 0) }),
      h('td', { class: 'hide-sm', text: p.topKind ? X.KIND[p.topKind].label : '—' }))));

    renderExposures(r);
    renderFindings();
    renderPatch(r.patch || { claudeMd: '', settings: '', habits: [] });

    // Team projection: this sample's avoidable spend per day, per person, x30.
    const days = r.from && r.to ? Math.max(1, (r.to - r.from) / 864e5) : 7;
    const v = (c, t) => (priced ? c : t) / days;
    perDay = { tool: v(T.wastedCost, T.wastedTokens), idle: v(T.idleCost, T.idleTokens), long: v(T.longCost, T.longTokens) };
    $('xr-project-wrap').hidden = false;
    $('xr-team').oninput = () => { team(); setSignupAnswers(); }; team();
    $('xr-team-basis').textContent = 'Assumes these files are one person’s work over ' + days.toFixed(days < 10 ? 1 : 0) + ' days, scaled to a 30-day month. A projection, not a measurement.';

    if (r.items.length) $('xr-ticket').textContent = ticket(r.items[0], true);
    $('xr-pays-sub').textContent = r.items.length ? 'What a daily ticket looks like, for your top finding:' : 'What a daily ticket looks like:';

    // The sample offers no scan summary: nothing in it is the visitor's.
    bands = isSample ? null : {
      files: countBand(scanned),
      harness: r.harnesses.length > 1 ? 'both' : r.harnesses[0] === 'Codex' ? 'codex' : r.harnesses[0] === 'Claude Code' ? 'claude-code' : 'unknown',
      waste_pct: band(pct, [0, 1, 3, 10, 30], ['0', '<1', '1-3', '3-10', '10-30', '30+']),
      avoidable: priced ? band(T.avoidableCost, [0, 10, 100, 1000, 10000], ['none', '<10', '10-100', '100-1k', '1k-10k', '10k+']) : 'none',
      top_kind: r.items.length ? kindOk(r.items[0].kind) : 'none',
      exposures: exposureBand(E.values),
    };
    setShareOffer();
    trackScan();
    section.scrollIntoView({ behavior: 'smooth' });
  }

  // That a scan finished, and nothing about it: only whether it was the sample.
  function trackScan() {
    track('sim_used', isSample ? { sim: 'tool-call-xray', sample: 'yes' } : { sim: 'tool-call-xray' });
  }
  // The results say plainly whether they are the sample's.
  const EYEBROW = $('xr-eyebrow').textContent;
  function setSampleLabels() {
    $('xr-sample-banner').hidden = !isSample;
    $('xr-eyebrow').textContent = isSample ? 'Sample X-ray' : EYEBROW;
  }
  $('xr-sample-own').addEventListener('click', () => {
    $('xr-drop').scrollIntoView({ behavior: 'smooth', block: 'center' });
    $('xr-files').focus({ preventScroll: true });
  });

  const teamSize = () => Math.max(1, Math.min(10000, +$('xr-team').value || 1));
  function team() {
    const n = teamSize(); const m = (x) => x * 30 * n;
    const fmt = (x) => (priced ? fmtUsd(x) : fmtTok(x) + ' tokens');
    const total = m(perDay.tool + perDay.idle + perDay.long);
    $('xr-team-cost').textContent = fmt(total);
    $('xr-team-split').replaceChildren(
      h('div', null, h('b', { text: fmt(m(perDay.tool)) }), 'Wasted tool calls'),
      h('div', null, h('b', { text: fmt(m(perDay.idle)) }), 'Context rebuilt after idle'),
      h('div', null, h('b', { text: fmt(m(perDay.long)) }), 'Context past 200k'));
    const pays = $('xr-pays');
    pays.replaceChildren(
      h('b', { text: fmt(total) + ' a month' }),
      'is what a team of ' + fmtInt(n) + ' working like this pays for avoidable work, going by these files.');
  }

  function stat(label, value, sub, pink) {
    return h('div', { class: 'xr-stat' }, h('span', { class: 'xr-stat__label', text: label }),
      h('span', { class: 'xr-stat__value' + (pink ? ' xr-stat__value--pink' : ''), text: value }), h('span', { class: 'xr-stat__sub', text: sub }));
  }

  function renderFindings() {
    const r = report;
    const list = r.items.filter((it) => it.wastedTokens > 0 || it.wastedCalls > 0);
    if (!list.length) { $('xr-findings').replaceChildren(h('p', { class: 'xr-empty', text: 'Nothing avoidable in these sessions. Your agents are tidy.' })); $('xr-more').hidden = true; return; }
    $('xr-findings').replaceChildren(...list.slice(0, shown).map((it) => {
      const title = it.detail && !['retry', 'sandbox_escalation', 'poll_loop'].includes(it.kind)
        ? [h('code', { text: it.verb }), ' — ' + it.detail] : [h('code', { text: it.verb })];
      const copy = h('button', { class: 'xr-copy', type: 'button', text: 'Copy as ticket', onclick: (e) => { copyText(ticket(it), e.currentTarget); track('ticket_copy'); } });
      const count = it.wastedCalls ? plural(it.wastedCalls, 'wasted call', 'wasted calls')
        : it.kind === 'oversized_output' ? plural(it.occurrences, 'result', 'results')
          : it.kind === 'idle_cache_rebuild' ? plural(it.occurrences, 'rebuild', 'rebuilds') : plural(it.occurrences, 'request', 'requests');
      return h('article', { class: 'xr-finding' },
        h('span', { class: 'xr-finding__rank', text: String(it.rank).padStart(2, '0') }),
        h('div', null,
          h('p', { class: 'xr-finding__kind', text: X.KIND[it.kind].label }),
          h('p', { class: 'xr-finding__title' }, ...title),
          h('p', { class: 'xr-finding__fix' }, h('strong', { text: it.fixKind + '. ' }), ...withCode(it.fix)),
          it.example ? h('p', { class: 'xr-finding__eg xr-mono', text: it.example }) : null,
          it.fromInstructions ? h('span', { class: 'xr-finding__flag', text: 'Your own instructions led the agent here' }) : null,
        ),
        h('div', { class: 'xr-finding__nums' },
          h('span', null, h('b', { text: priced && it.wastedCost > 0 ? fmtUsd(it.wastedCost) : fmtTok(it.wastedTokens) }), priced && it.wastedCost > 0 ? fmtTok(it.wastedTokens) + ' tokens' : 'tokens'),
          h('span', { text: count + ' · ' + fmtInt(it.sessions) + (it.sessions === 1 ? ' session' : ' sessions') }),
          copy,
        ),
      );
    }));
    const rest = list.length - shown;
    $('xr-more').hidden = rest <= 0;
    $('xr-more').textContent = 'Show ' + Math.min(rest, 20) + ' more of ' + rest;
  }
  $('xr-more').addEventListener('click', () => { shown += 20; renderFindings(); });

  // Exposures: secrets, secret files and personal data. Counted, never priced.
  // Rows carry counts, transcript file names and masked fingerprints only;
  // the analyzer never hands the page a value.
  function renderExposures(r) {
    const rows = r.exposures || []; const E = r.exposureTotals || { values: 0 };
    $('xr-exposure-wrap').hidden = false;
    const parts = [];
    if (E.secrets) parts.push(plural(E.secrets, 'secret', 'secrets'));
    if (E.files) parts.push(plural(E.files, 'secret file read', 'secret files read'));
    if (E.pii) parts.push(plural(E.pii, 'piece of personal data', 'pieces of personal data'));
    $('xr-exposure-sum').textContent = parts.length
      ? parts.join(', ') + ' in ' + plural(E.sessions, 'session', 'sessions') + '.'
      : 'No secrets, secret files or personal data found by these checks.';
    $('xr-exposures').replaceChildren(...rows.map((it, i) => {
      const files = it.files.slice(0, 3).join(', ') + (it.files.length + it.moreFiles > 3 ? ' and ' + fmtInt(it.files.length + it.moreFiles - 3) + ' more' : '');
      const copy = h('button', { class: 'xr-copy', type: 'button', text: 'Copy as ticket', onclick: (e) => { copyText(X.exposureTicket(it), e.currentTarget); track('ticket_copy'); } });
      return h('article', { class: 'xr-finding xr-finding--exposure' },
        h('span', { class: 'xr-finding__rank', text: String(i + 1).padStart(2, '0') }),
        h('div', null,
          h('p', { class: 'xr-finding__kind', text: X.KIND[it.kind].label }),
          h('p', { class: 'xr-finding__title', text: it.typeLabel }),
          h('p', { class: 'xr-finding__fix' }, h('strong', { text: it.fixKind + '. ' }), ...withCode(it.fix)),
          h('p', { class: 'xr-finding__eg xr-mono', text: it.fingerprints.join('   ') }),
          h('p', { class: 'xr-finding__files' }, 'In ', h('span', { class: 'xr-mono', text: files })),
        ),
        h('div', { class: 'xr-finding__nums' },
          h('span', null, h('b', { text: fmtInt(it.values) }), it.values === 1 ? (it.kind === 'sensitive_file_read' ? 'file' : 'value') : (it.kind === 'sensitive_file_read' ? 'files' : 'values')),
          h('span', { text: plural(it.occurrences, 'time', 'times') + ' · ' + plural(it.sessions, 'session', 'sessions') }),
          copy,
        ),
      );
    }));
  }

  let patch = { claudeMd: '', settings: '', habits: [] };
  function renderPatch(p) {
    patch = p;
    $('xr-patch-wrap').hidden = !(p.claudeMd || p.settings || p.habits.length);
    $('xr-patch-md-wrap').hidden = !p.claudeMd; $('xr-patch-md').textContent = p.claudeMd;
    $('xr-patch-settings-wrap').hidden = !p.settings; $('xr-patch-settings').textContent = p.settings;
    $('xr-habits-wrap').hidden = !p.habits.length;
    $('xr-habits').replaceChildren(...p.habits.map((t) => h('li', null, ...withCode(t))));
  }
  $('xr-copy-md').addEventListener('click', (e) => { copyText(patch.claudeMd, e.currentTarget); track('patch_copy', { patch: 'claude-md' }); });
  $('xr-copy-settings').addEventListener('click', (e) => { copyText(patch.settings, e.currentTarget); track('patch_copy', { patch: 'settings' }); });
  // The patch as Markdown sections, under headings of the given level.
  function patchSections(hd) {
    const parts = [];
    if (patch.claudeMd) parts.push(hd + ' Add to CLAUDE.md or AGENTS.md\n\n' + fence(patch.claudeMd, 'markdown'));
    if (patch.settings) parts.push(hd + ' Suggestions for .claude/settings.json\n\n' + fence(patch.settings, 'jsonc'));
    if (patch.habits.length) parts.push(hd + ' For the people driving the agents\n\n' + patch.habits.map((t) => '- ' + t).join('\n') + '\n');
    return parts;
  }
  // Object URLs for downloads, revoked once the click has taken them, and
  // again when the results are cleared.
  const objectUrls = new Set();
  function save(text, name) {
    const href = URL.createObjectURL(new Blob([text], { type: 'text/markdown' }));
    objectUrls.add(href);
    const a = h('a', { href, download: name });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => { URL.revokeObjectURL(href); objectUrls.delete(href); }, 0);
  }
  $('xr-download').addEventListener('click', () => {
    save(['# Agent patch from Corveil Tool-Call X-ray\n', ...patchSections('##')].join('\n'), 'agent-patch.md');
    track('patch_download', { patch: 'all' });
  });

  function ticket(it, filed) {
    const cost = priced && it.wastedCost > 0 ? ' (~' + fmtUsd(it.wastedCost) + ')' : '';
    const used = (it.wastedCalls ? plural(it.wastedCalls, 'wasted call', 'wasted calls')
      : it.kind === 'idle_cache_rebuild' ? plural(it.occurrences, 'rebuild', 'rebuilds') : plural(it.occurrences, 'occurrence', 'occurrences')) + ', ';
    return '## Agent friction: ' + X.KIND[it.kind].label + ' (`' + it.verb + '`)\n\n' +
      'Found: ' + used + '~' + fmtTok(it.wastedTokens) + ' tokens' + cost +
      ' across ' + fmtInt(it.sessions) + (it.sessions === 1 ? ' session' : ' sessions') + '\n' +
      'Fix (' + it.fixKind + '): ' + it.fix + '\n' +
      (it.fromInstructions ? 'Cause: the agent’s own instructions spelled out the failing call.\n' : '') +
      (it.example ? '\nExample (masked): ' + it.example + '\n' : '') +
      '\n' + (filed ? 'Preview: a daily Worker ticket, from ' + (isSample ? 'the sample X-ray' : 'your own files') : 'Found by Corveil Tool-Call X-ray') + ' · rules ' + X.VERSION + '.';
  }

  // ------------------------------------------------------------ report ----
  // The full report, built here as Markdown from what the
  // page already shows: the summary, every exposure with its masked
  // fingerprints, every finding with its masked example and fix, the
  // breakdowns, the team projection and the patch. Saved as a Blob straight
  // to the visitor's disk; it is never posted anywhere.
  const oneLine = (s) => String(s).replace(/\s+/g, ' ').trim();
  // Inline code that survives backticks in the value.
  const mdCode = (s) => {
    const v = oneLine(s); const run = Math.max(0, ...(v.match(/`+/g) || []).map((m) => m.length));
    const tick = '`'.repeat(run + 1); return tick + (run ? ' ' + v + ' ' : v) + tick;
  };
  // A fenced block that survives fences in the value.
  function fence(text, lang) {
    const run = Math.max(2, ...(text.match(/`+/g) || []).map((m) => m.length));
    const f = '`'.repeat(run + 1);
    return f + lang + '\n' + text + (text.endsWith('\n') ? '' : '\n') + f + '\n';
  }
  const cell = (s) => oneLine(s).replace(/\|/g, '\\|');

  function reportMarkdown() {
    const r = report; const T = r.totals; const E = r.exposureTotals || { values: 0 };
    const generated = new Date().toLocaleString('en-US', { dateStyle: 'long', timeStyle: 'short' });
    const out = [
      '# Tool-Call X-ray report\n',
      'Generated ' + generated + ' by Corveil Tool-Call X-ray (rules ' + X.VERSION + '). This file was built in your browser and saved straight to your computer; it was not sent to Corveil.\n',
      ...(isSample ? ['> **Sample results.** This report is from the sample X-ray: made-up transcripts, not your data. Scan your own at https://corveil.com/x-ray.\n'] : []),
      '## Summary\n',
      '**' + $('xr-headline').textContent + '**\n',
      $('xr-scope').textContent + '\n',
      stats.map(([label, value, sub]) => '- **' + label + ':** ' + value + ' (' + sub + ')').join('\n') + '\n',
    ];

    out.push('## Secrets and personal data\n', $('xr-exposure-sum').textContent + '\n');
    const rows = r.exposures || [];
    if (rows.length) {
      out.push('A secret listed here was sent to the model provider and still sits in the transcript on your machine, so rotate it. Values are masked: at most their first 4 characters and their length (secret files are shown by path).\n');
      rows.forEach((it, i) => {
        const unit = it.kind === 'sensitive_file_read' ? (it.values === 1 ? 'file' : 'files') : (it.values === 1 ? 'value' : 'values');
        const files = it.files.map(mdCode).join(', ') + (it.moreFiles ? ' and ' + fmtInt(it.moreFiles) + ' more' : '');
        out.push('### ' + (i + 1) + '. ' + it.typeLabel + ' (' + X.KIND[it.kind].label + ')\n\n' +
          '- **Found:** ' + fmtInt(it.values) + ' ' + unit + ', ' + plural(it.occurrences, 'time', 'times') + ' in ' + plural(it.sessions, 'session', 'sessions') + '\n' +
          '- **Masked:** ' + it.fingerprints.map(mdCode).join(', ') + '\n' +
          '- **In:** ' + files + '\n' +
          '- **Fix (' + it.fixKind + '):** ' + oneLine(it.fix) + '\n');
      });
    }

    const groups = r.kinds.filter((k) => k.tokens > 0).sort((a, b) => (priced ? b.cost - a.cost : b.tokens - a.tokens));
    if (groups.length) {
      out.push('## Where it goes\n', groups.map((g) => '- ' + X.KIND[g.kind].label + ': ' + (priced ? fmtUsd(g.cost) + ' · ' : '') + fmtTok(g.tokens) + ' tokens').join('\n') + '\n');
    }

    const list = r.items.filter((it) => it.wastedTokens > 0 || it.wastedCalls > 0);
    out.push('## What to fix, biggest first\n');
    if (!list.length) out.push('Nothing avoidable in these sessions.\n');
    list.forEach((it) => {
      const title = it.detail && !['retry', 'sandbox_escalation', 'poll_loop'].includes(it.kind) ? mdCode(it.verb) + ' — ' + oneLine(it.detail) : mdCode(it.verb);
      const count = it.wastedCalls ? plural(it.wastedCalls, 'wasted call', 'wasted calls')
        : it.kind === 'idle_cache_rebuild' ? plural(it.occurrences, 'rebuild', 'rebuilds') : plural(it.occurrences, 'occurrence', 'occurrences');
      out.push('### ' + String(it.rank).padStart(2, '0') + '. ' + X.KIND[it.kind].label + ': ' + title + '\n\n' +
        '- **Cost:** ' + (priced && it.wastedCost > 0 ? fmtUsd(it.wastedCost) + ', ' : '') + fmtTok(it.wastedTokens) + ' tokens\n' +
        '- **Seen:** ' + count + ' across ' + plural(it.sessions, 'session', 'sessions') + '\n' +
        '- **Fix (' + it.fixKind + '):** ' + oneLine(it.fix) + '\n' +
        (it.example ? '- **Example (masked):** ' + mdCode(it.example) + '\n' : '') +
        (it.fromInstructions ? '- Your own instructions led the agent here.\n' : ''));
    });

    if (r.projects.length) {
      out.push('## By project\n', '| Project | Sessions | Spend | Avoidable | Biggest cause |\n|---|---:|---:|---:|---|\n' +
        r.projects.map((p) => '| ' + cell(p.project) + ' | ' + fmtInt(p.sessions) + ' | ' + amount(p.cost, p.tokens) + ' | ' +
          (p.avoid > 0 || p.avoidTok > 0 ? amount(p.avoid, p.avoidTok) : (priced ? fmtUsd(0) : '0 tokens')) + ' | ' + (p.topKind ? X.KIND[p.topKind].label : '—') + ' |').join('\n') + '\n');
    }
    if (r.days.length) {
      const m = (usd, tok) => (priced ? fmtUsd(usd) : fmtTok(tok) + ' tokens');
      out.push('## Day by day\n', r.days.map((d) => '- ' + fmtDay(d.day) + ': ' + m(d.avoid, d.avoidTok) + ' avoidable of ' + m(d.cost, d.tokens)).join('\n') + '\n');
    }

    out.push('## Across your team\n',
      'If ' + fmtInt(teamSize()) + ' engineers work like this, about ' + $('xr-team-cost').textContent + ' a month is avoidable: ' +
      Array.from($('xr-team-split').children, (d) => d.lastChild.textContent.toLowerCase() + ' ' + d.firstChild.textContent).join(', ') + '.\n',
      $('xr-team-basis').textContent + '\n');

    const ps = patchSections('###');
    if (ps.length) out.push('## Your patch\n', 'Generated only from what these sessions show. Review it, then commit it where your agents read instructions.\n', ...ps);

    out.push('---\n', 'Fixed rules, not a model: the same files always give the same result. How each figure is counted: https://corveil.com/x-ray\n');
    return out.join('\n');
  }

  function downloadReport() {
    if (!report || !report.totals.sessions) return;
    save(reportMarkdown(), 'xray-report.md');
    track('report_download');
  }

  // ------------------------------------------------------------ signup ----
  // One signup, two entry points: the report buttons
  // (intent "report", in the results) and the pitch's daily team X-ray
  // button (intent "team", moved into the pitch section, and open with or
  // without a scan).
  let signupIntent = 'report';
  // signedUpWithSummary: whether the signup carried the scan summary (the
  // visitor ticked #xr-share), for the clear message.
  let signedUp = false; let signedUpAs = ''; let signedUpWithSummary = false;
  const hasScan = () => Boolean(report && report.totals.sessions);
  const sharing = () => Boolean(bands) && $('xr-share').checked;
  // What the signup sends besides the email: which entry point, and nothing
  // else unless the visitor ticked "Include my scan summary". Then, and
  // only then, the scan's bands and the team-size band.
  // null (no answers, and an empty list beside the form) for a report
  // signup with no scan, which can't open.
  function signupAnswers() {
    if (!hasScan() && signupIntent === 'report') return null;
    const a = { intent: signupIntent };
    // A signup made from the sample's results says so.
    if (hasScan() && isSample) a.sample = 'yes';
    if (!sharing()) return a;
    return Object.assign(a, {
      harness: bands.harness, files: bands.files, waste_pct: bands.waste_pct, avoidable: bands.avoidable,
      top_kind: bands.top_kind, team: countBand(teamSize()), exposures: bands.exposures,
    });
  }
  // The opt-in is offered only when there is a scan to summarize, and starts
  // unticked for every new scan: the visitor decides on the values in front
  // of them.
  function setShareOffer() {
    if (signedUp) return;
    $('xr-share').checked = false;
    $('xr-share-wrap').hidden = !bands;
    setSignupAnswers();
  }
  $('xr-share').addEventListener('change', setSignupAnswers);
  const ANSWER_LABELS = {
    intent: 'Signed up for (report or team)', sample: 'From the sample X-ray', harness: 'Coding agent', files: 'Files scanned', waste_pct: 'Share avoidable (%)', avoidable: 'Avoidable spend (USD)',
    top_kind: 'Biggest category', team: 'Team size', exposures: 'Secrets and personal data found',
  };
  // Hands campaign.js the answers and lists them beside the form, so the
  // visitor sees exactly what will be sent: `intent` alone, or with the scan
  // summary once the box is ticked. Once a signup is accepted the list is
  // its receipt: a later scan, team size or clear never changes it, so it
  // never shows a band that wasn't sent.
  function setSignupAnswers() {
    if (signedUp) return;
    const a = signupAnswers();
    try {
      if (window.corveilCampaign && typeof window.corveilCampaign.setAnswers === 'function') window.corveilCampaign.setAnswers(a, 'xr-signup');
    } catch (e) { /* the signup just goes without answers */ }
    $('xr-answers').replaceChildren(...Object.entries(a || {}).map(([k, v]) => h('li', null, h('span', { text: ANSWER_LABELS[k] }), h('code', { text: v }))));
  }
  // Belt and braces: refresh the answers as the form is sent, before
  // campaign.js reads them (capture runs before its bubble listener).
  $('xr-signup').addEventListener('submit', setSignupAnswers, true);

  // The panel's words for each entry point. The daily team X-ray is set up
  // with Corveil: its copy asks us to get in touch, and
  // promises nothing self-serve.
  const SIGNUP_COPY = {
    report: {
      title: 'Get the full report',
      intro: 'Every finding with its fix, the secrets and personal data (masked), the team projection and the patch, in one Markdown file built in this browser. Leave your work email and it downloads right away.',
      submit: 'Sign up and download',
      success: 'Thanks. Your report is downloading.',
      details: 'two questions so we know who the report is for.',
    },
    team: {
      title: 'Set up the daily team X-ray',
      intro: 'The same rules, run over your whole team’s sessions every day through Corveil, with each fix filed as a ticket. Leave your work email and we’ll get in touch to set it up for your team.',
      submit: 'Ask us to set it up',
      success: 'Thanks. We’ll get in touch to set up the daily team X-ray for your team.',
      details: 'your company, so we know who it’s for.',
    },
  };
  function setSignupCopy(intent) {
    const c = SIGNUP_COPY[intent];
    $('xr-signup-title').textContent = c.title;
    $('xr-signup-intro').textContent = c.intro;
    $('xr-signup-submit').textContent = c.submit;
    $('xr-signup').setAttribute('data-success', c.success);
    $('xr-details-intro').replaceChildren(h('b', { text: 'Optional:' }), ' ' + c.details);
  }

  let opener = null;
  // Fills the post-signup state for a team signup: the report button shows
  // only when there is a scan to report on.
  function refreshTeamReady() { $('xr-team-report').hidden = !hasScan(); }
  function closeSignup() { $('xr-signup-wrap').hidden = true; }
  function openSignup(intent, from) {
    const wrap = $('xr-signup-wrap');
    $(intent === 'team' ? 'xr-signup-slot-pitch' : 'xr-signup-slot-results').append(wrap);
    opener = from || null;
    // After a signup the panel keeps its post-signup state (and its step 2);
    // a second signup within the hour would be dropped by the server anyway.
    if (!signedUp) {
      signupIntent = intent;
      setSignupCopy(intent);
      setSignupAnswers();
    }
    $('xr-data-report').hidden = !hasScan();
    if (signedUpAs === 'team') refreshTeamReady();
    wrap.hidden = false;
    wrap.scrollIntoView({ behavior: 'smooth', block: 'start' });
    if (!signedUp) $('xr-email').focus({ preventScroll: true });
    else $(signedUpAs === 'team' ? 'xr-team-ready-title' : 'xr-report-ready-title').focus({ preventScroll: true });
  }
  function openReport(e) {
    if (!hasScan()) return;
    if (signedUp) { downloadReport(); return; }
    openSignup('report', e && e.currentTarget);
  }
  document.querySelectorAll('[data-xr-report]').forEach((b) => b.addEventListener('click', openReport));
  $('xr-team-open').addEventListener('click', (e) => openSignup('team', e.currentTarget));
  $('xr-signup-cancel').addEventListener('click', () => {
    closeSignup();
    (opener && opener.isConnected && !opener.hidden ? opener : (signupIntent === 'team' ? $('xr-team-open') : $('xr-report'))).focus();
  });
  // Sent by campaign.js once /api/waitlist accepted the signup.
  $('xr-signup').addEventListener('campaign:lead', () => {
    signedUp = true; signedUpAs = signupIntent; signedUpWithSummary = sharing();
    $('xr-signup').hidden = true;
    if (signedUpAs === 'team') {
      // The team signup already asked us to set it up: step 2 doesn't ask
      // again. campaign.js skips a field whose own `disabled` is
      // set (a disabled fieldset doesn't set it on its inputs).
      $('xr-team-question').hidden = true;
      $('xr-team-question').querySelectorAll('input').forEach((i) => { i.disabled = true; });
      refreshTeamReady();
      $('xr-team-ready').hidden = false;
      $('xr-team-ready-title').focus({ preventScroll: true });
      return;
    }
    $('xr-report-ready').hidden = false;
    $('xr-report-ready-title').focus({ preventScroll: true });
    downloadReport();
  });
  $('xr-report-again').addEventListener('click', downloadReport);
  $('xr-team-report').addEventListener('click', downloadReport);
  $('xr-details').addEventListener('campaign:details', () => { $('xr-details-submit').hidden = true; });

  // ------------------------------------------------------------- clear ----
  // Empties everything the scan put on the page and drops what the script
  // held: the worker (terminated, and a fresh one started), the report, the
  // patch, the bands (and the opt-in, unticked) and any object URL. The tab's memory is the browser's to
  // free, which is why the message says to close the tab.
  const PAYS = $('xr-pays').textContent; const PAYS_SUB = $('xr-pays-sub').textContent; const TICKET = $('xr-ticket').textContent;
  function clearResults() {
    recycle(); busy = false;
    report = null; bands = null; stats = []; priced = false; scanned = 0; shown = 10; isSample = false;
    setSampleLabels();
    perDay = { tool: 0, idle: 0, long: 0 };
    patch = { claudeMd: '', settings: '', habits: [] };
    if (!signedUp) signupIntent = 'report';
    setShareOffer();
    $('xr-team-report').hidden = true;
    for (const u of objectUrls) URL.revokeObjectURL(u);
    objectUrls.clear();
    ['xr-headline', 'xr-scope', 'xr-exposure-sum', 'xr-team-cost', 'xr-team-basis', 'xr-patch-md', 'xr-patch-settings'].forEach((id) => { $(id).textContent = ''; });
    ['xr-stats', 'xr-groups', 'xr-findings', 'xr-days', 'xr-projects', 'xr-exposures', 'xr-habits', 'xr-team-split'].forEach((id) => $(id).replaceChildren());
    $('xr-more').hidden = true;
    $('xr-team').oninput = null;
    closeSignup();
    $('xr-results').hidden = true;
    // The pitch showed the top finding as the ticket preview: back to the example.
    $('xr-pays').textContent = PAYS; $('xr-pays-sub').textContent = PAYS_SUB; $('xr-ticket').textContent = TICKET;
    $('xr-progress').hidden = true; $('xr-pick').hidden = false;
    resetDrop();
    const msg = $('xr-cleared');
    // Match the data note: the transcripts were never uploaded, the usage
    // events told Google nothing about the scan, and a signup already
    // reached us. Say what the events carried, not what Google "only"
    // learned: GA's own page view and property settings are outside the page.
    const google = 'The usage events sent to Google said only that the page was used and which buttons were clicked, nothing about your files or results';
    msg.textContent = 'Results cleared. The scan is gone from this page, and your transcripts were never uploaded. ' +
      (!signedUp
        ? google + '. '
        : google + ', and your signup (' + (signedUpWithSummary
          ? 'your email and the scan summary you chose to include'
          : signedUpAs === 'team'
            ? 'your email, and that you asked us to set up the daily team X-ray'
            : 'your email, and that you asked for the report') + ') went to Corveil. ') +
      'Closing this tab frees the rest of the browser’s memory.';
    msg.hidden = false;
    $('xr-drop').scrollIntoView({ behavior: 'smooth', block: 'center' });
    msg.focus({ preventScroll: true });
    track('results_clear');
  }
  $('xr-clear').addEventListener('click', clearResults);

  // ------------------------------------------------------- steps email ----
  // A visitor who can't run the scan here (a phone, a tablet, a Chromebook)
  // can ask for the link and the three steps by email. The
  // form shows on a small screen, or on anything but a macOS, Windows or
  // Linux desktop. It sends the email and intent "later", nothing else.
  function isDesktopOs() {
    const nav = window.navigator || {};
    const uad = nav.userAgentData;
    if (uad && typeof uad.mobile === 'boolean') {
      if (uad.mobile) return false;
      if (uad.platform) return /^(macOS|Windows|Linux)$/.test(uad.platform);
    }
    const ua = String(nav.userAgent || '');
    if (/Android|iPhone|iPad|iPod|Mobile|CrOS/i.test(ua)) return false;
    // iPadOS asks for desktop sites as a Mac; a Mac has no touch screen.
    if (/Macintosh/.test(ua) && nav.maxTouchPoints > 1) return false;
    return /Macintosh|Mac OS X|Windows NT|X11|Linux/.test(ua);
  }
  const SMALL = window.matchMedia ? window.matchMedia('(max-width: 760px)') : null;
  const desktop = isDesktopOs();
  function showLater() { $('xr-later').hidden = desktop && !(SMALL && SMALL.matches); }
  showLater();
  if (SMALL) {
    if (SMALL.addEventListener) SMALL.addEventListener('change', showLater);
    else if (SMALL.addListener) SMALL.addListener(showLater);
  }
  try {
    if (window.corveilCampaign && typeof window.corveilCampaign.setAnswers === 'function') window.corveilCampaign.setAnswers({ intent: 'later' }, 'xr-later-form');
  } catch (e) { /* the form just goes without its intent */ }

  // ------------------------------------------------- where the files are ----
  // #xr-where has one set of paths and copy commands for a Mac or Linux and
  // one for Windows (PowerShell). A Windows visitor starts on the Windows
  // set; anyone can switch with the toggle. Without this script the
  // Mac / Linux set shows and the toggle stays hidden.
  function isWindows() {
    const nav = window.navigator || {};
    const uad = nav.userAgentData;
    if (uad && uad.platform) return uad.platform === 'Windows';
    return /Windows NT/.test(String(nav.userAgent || ''));
  }
  function showOs(os) {
    document.querySelectorAll('#xr-where [data-os]').forEach((el) => { el.hidden = el.dataset.os !== os; });
    document.querySelectorAll('#xr-where [data-os-pick]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.osPick === os)));
  }
  document.querySelectorAll('#xr-where [data-os-pick]').forEach((b) => b.addEventListener('click', () => showOs(b.dataset.osPick)));
  const osToggle = document.querySelector('#xr-where .xr-os');
  if (osToggle) osToggle.hidden = false;
  showOs(isWindows() ? 'windows' : 'unix');

  // ------------------------------------------------------------- misc -----
  async function copyText(text, btn) {
    try { await navigator.clipboard.writeText(text); } catch (e) {
      const ta = h('textarea', { style: 'position:fixed;left:-9999px' }); ta.value = text; document.body.append(ta); ta.select();
      try { document.execCommand('copy'); } catch (e2) {} ta.remove();
    }
    const was = btn.textContent; btn.textContent = 'Copied'; btn.classList.add('is-done');
    setTimeout(() => { btn.textContent = was; btn.classList.remove('is-done'); }, 1400);
  }
  document.querySelectorAll('[data-copy]').forEach((b) => b.addEventListener('click', () => copyText(b.dataset.copy, b)));

  const RULES = [
    ['Commands, flags and fields that do not exist', '"unknown command", "unknown flag", "flag provided but not defined", "unknown field", "command not found". Each failed call. Flagged when your own instructions spelled out the failing call.'],
    ['Permission or sandbox denial', '"Operation not permitted", sandbox denials, rejected tool calls.'],
    ['Edit that did not match', 'An edit whose old text was not in the file, matched twice, or came before reading the file.'],
    ['Failed tool call', 'Any other failed non-shell tool call: an MCP tool, a file tool, a timeout.'],
    ['Trial-and-error retries', 'A failed call followed directly by more calls of the same command until one works. The failed attempts count.'],
    ['Sleeping and polling', 'A call that sleeps and then checks once, so the agent comes back again; or one identical command run 3+ times close together with no edit in between. A single wait-until-ready loop is the fix and does not count.'],
    ['Denied, then rerun outside the sandbox', 'A sandboxed shell call that failed, followed within 3 calls by the same CLI with the sandbox disabled. The denied attempt counts.'],
    ['Many calls for one answer', '5+ consecutive calls of one lookup command (gh, glab, aws, gcloud, az, kubectl, jira, psql…) or one MCP lookup tool, with varying arguments. Build, test and browser tools iterate legitimately and are left out.'],
    ['Rereading an unchanged file', 'The same file range read again with no edit to it in between.'],
    ['Oversized output', 'A single tool result over ~10k tokens. Charged the cache reads it causes on later requests.'],
    ['Context rebuilt after idle', 'A gap longer than the cache lifetime, then 20k+ tokens written to cache again. The write premium over a cache read counts (upper bound).'],
    ['Context past 200k', 'Requests over 200k tokens of context. The tokens past 200k count, at the cache-read price.'],
    ['Secret in a command, tool output, file write or prompt', 'A known key format (Anthropic, OpenAI, Corveil, GitHub, GitLab, Slack, AWS, JWT, Bearer or Basic, private key), a password in a URL, or a letters-and-digits value given to API_KEY, *_TOKEN, --password and the like. Not priced.'],
    ['Read of a file that holds secrets', '.env files (not .env.example), ~/.ssh, ~/.aws/credentials, .pem and .key files, .npmrc, .netrc, read by the read tool or printed by cat, grep, head and the like. Not priced.'],
    ['Personal data in a prompt or tool output', 'Email addresses, Social Security numbers the SSA could have issued, and card numbers that pass the Luhn check: the gateway PII filter\u2019s categories, without phone numbers and IP addresses. Not priced.'],
  ];
  $('xr-rules').replaceChildren(...RULES.map(([a, b]) => h('tr', null, h('th', { text: a }), h('td', { text: b }))));

  // The price note is printed from the analyzer's own table, so the two
  // can't disagree.
  const NAMES = { fable: 'Fable', mythos: 'Mythos', opus: 'Opus', sonnet: 'Sonnet', haiku: 'Haiku' };
  const usd = (n) => '$' + (n < 1 ? String(n) : String(Math.round(n * 100) / 100));
  const priced3 = X.PRICES.filter(([id]) => /^claude-(fable|opus|sonnet|haiku)-5-[25]$/.test(id)).map(([id, i, o, c]) => {
    const [, fam, a, b] = id.match(/^claude-([a-z]+)-(\d)-(\d)$/);
    return NAMES[fam] + ' ' + a + '.' + b + ' ' + usd(i) + ' / ' + usd(o) + ' / ' + usd(c);
  });
  const asOf = new Date(X.PRICES_AS_OF + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  $('xr-prices').textContent = 'Anthropic API list prices as of ' + asOf + ', per million tokens, input / output / cache read: ' + priced3.join(', ') +
    ', and list prices for earlier Claude models. Haiku 5.5 prompts over 100k tokens are billed at its higher tier. Cache writes are 1.25× input (5-minute) or 2× (1-hour). Models without a published Claude price (Codex’s models, for now) are counted in tokens only. Subscription plans bill differently; the dollars show what the same work costs on the API.';
})();
