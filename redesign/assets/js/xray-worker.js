/* Tool-Call X-ray scan worker.
 *
 * Started by /x-ray as new Worker('/assets/js/xray-worker.js'): a same-origin
 * script, so it runs under the site CSP without a blob: or worker-src
 * exception. It reads the files the visitor picked, in this browser, and
 * posts back progress and one report. It makes no network request: the only
 * import is the analyzer, from this same origin.
 */
/* global importScripts, self */
importScripts('/assets/js/xray-analyzer.js');

self.onmessage = async function (e) {
  var files = (e.data && e.data.files) || [];
  var rels = (e.data && e.data.rels) || [];
  var X = self.ToolCallXray;
  var sessions = [];
  var unreadable = 0;
  for (var i = 0; i < files.length; i++) {
    var f = files[i];
    try {
      sessions.push(X.analyzeText(await f.text(), f.name, rels[i] || f.name));
    } catch (err) {
      unreadable++;
    }
    self.postMessage({ type: 'progress', done: i + 1, total: files.length });
  }
  var report;
  try {
    report = X.aggregate(sessions);
    report.patch = X.patches(report);
    report.unreadable = unreadable;
  } catch (err) {
    self.postMessage({ type: 'error' });
    return;
  }
  self.postMessage({ type: 'done', report: report });
};
