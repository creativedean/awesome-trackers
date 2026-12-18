# Awesome Trackers website

This repository doubles as the source for the Awesome Trackers website: a static catalog that reads `README.md` directly in the browser. There is no build step and no runtime dependency.

## How it works

| File | Purpose |
| --- | --- |
| `index.html` | Page shell, icon sprite, static intro and footer. |
| `app.js` | Fetches and parses `README.md`, then renders categories, filters, cards, URL state and the theme toggle. Falls back to the raw GitHub README when the local file cannot be fetched. |
| `styles.css` | Design tokens, light and dark themes, responsive layout and states. |
| `server.mjs` | Zero-dependency preview server used by `npm start`. |
| `tests/smoke.mjs` | Headless Chrome smoke test used by `npm test` and CI. |
| `.github/workflows/pages.yml` | Tests the site, stages production files in `_site/` and deploys them to GitHub Pages. |

Editing `README.md` is the only step needed to update the catalog. The parser expects categories as `##` headings and tracker entries as Markdown links followed by the description, platforms and metadata already used by the list.

## Local preview

Requirements: Node.js 22 or newer.

```bash
npm start
```

Open <http://127.0.0.1:4173/>. To use another port:

```bash
PORT=8080 npm start
```

Python's built-in server works as an alternative:

```bash
python3 -m http.server 4173 --bind 127.0.0.1
```

Opening `index.html` directly through `file://` only works while online, because browsers block fetching the local `README.md` from that scheme and the page falls back to the public README on GitHub.

## Tests

```bash
npm test
```

There are no dependencies to install. The smoke test requires Node.js 22+ and Google Chrome or Chromium. Set `CHROME_PATH` to use a specific browser binary, or `CHROME_NO_SANDBOX=1` in containers and CI environments.

The test starts the preview server on an ephemeral port, drives the page in headless Chrome and checks the catalog, search, filters, shareable URL state, sorting, pagination, theme persistence, mobile layout (390 px and 320 px), and the README error/retry flow. Its expectations are derived from the catalog rendered from the current `README.md`, so adding or removing trackers does not require editing the test.

CI runs the same test on every pull request and push. Pull requests only run the test job; deployment is limited to `main` and manual `workflow_dispatch` runs.

## Deployment

The workflow in `.github/workflows/pages.yml` publishes the site to GitHub Pages:

1. `test` runs `npm test`.
2. `build` copies `index.html`, `app.js`, `styles.css` and `README.md` into `_site/` and uploads the Pages artifact.
3. `deploy` publishes the artifact with the `github-pages` environment.

Only the four production files are published; tests, tooling and repository metadata stay out of the artifact. The root `.nojekyll` file is kept as a fallback for branch-based Pages deployments.

One-time repository setup: in **Settings → Pages**, set **Source** to **GitHub Actions**. The site is then available at <https://creativedean.github.io/awesome-trackers/> and updated automatically after every merge to `main`.
