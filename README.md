# Tool-Call X-ray

This is the source of [corveil.com/x-ray](https://corveil.com/x-ray). The page reads your Claude Code or Codex session logs and shows two things:

- **Waste:** the tool calls your agents paid for that went nowhere (failed, repeated and looping calls) and the context they paid to resend.
- **Exposed secrets:** any secrets that ended up in the transcripts.

It runs entirely in your browser. Your transcripts are not uploaded, stored or sent anywhere. This repo exists so you can check that yourself.

## What's here

The scripts are byte for byte the files corveil.com serves at `/assets/js/`. They are published here automatically from Corveil's main repository whenever they change.

| Path | What it is |
|---|---|
| `redesign/x-ray.html` | The page. The server adds the standard Google Analytics 4 tag (`gtag.js`) when it serves the page; nothing else is injected. |
| `redesign/assets/js/xray-analyzer.js` | The analyzer. It is made of pure functions with fixed rules and has no network access or storage. It prices waste from the token usage the transcript itself records. |
| `redesign/assets/js/xray-worker.js` | The Web Worker that runs the analyzer off the page's main thread. It is same-origin and makes no requests. |
| `redesign/assets/js/xray-page.js` | Handles file picking, the results, the report download and the signup form. |
| `redesign/assets/js/campaign.js` | Sends the usage events to Google Analytics and handles signup forms. It is shared with Corveil's other campaign pages. |
| `redesign/assets/js/site.js` | Navigation and the menu. It is shared by the whole site. |
| `redesign/assets/x-ray/sample/` | The 20 sessions behind "See a sample X-ray". They are made up, built by `scripts/build-xray-sample.js`. |
| `tests/` | Unit tests for the analyzer, with synthetic fixtures. |

## What the page sends

- **To Google Analytics:** usage events saying that the page was used and which buttons were clicked. For example, a scan ran, the patch was copied, or the report was downloaded. These events never contain anything from your transcripts. `campaign.js` refuses any event name that isn't on its list.
- **To Corveil, only if you sign up:** your email and what you signed up for. This covers the full report, the daily team X-ray, or the "email me the steps" form on phones.

## Check it yourself

1. Open [corveil.com/x-ray](https://corveil.com/x-ray), open DevTools, and keep the Network tab open while you run a scan. You'll see the Google Analytics event requests, and the sample files if you use the sample. Your files are never sent.
2. Compare what's served with this repo:

   ```sh
   for f in xray-analyzer.js xray-worker.js xray-page.js campaign.js site.js; do
     curl -s "https://corveil.com/assets/js/$f" | diff -q - "redesign/assets/js/$f" && echo "$f matches"
   done
   ```

3. Run the tests. You need Node 22 or later, and there are no dependencies to install.

   ```sh
   npm test
   ```

## Contributing

Issues are welcome. Changes are made in Corveil's main repository and published here, so pull requests can't be merged directly. If you open one, we'll port the change and credit you.

## License

[Apache-2.0](LICENSE)
