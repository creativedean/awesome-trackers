/* Zero-dependency browser smoke test for Awesome Trackers.
 *
 *   npm test
 *
 * Starts the static preview server on an ephemeral port, launches a local
 * Chrome/Chromium in headless mode, drives the page over the DevTools
 * protocol and checks the catalog, filters, URL state, theme, responsive
 * layout, and the README error/retry flow. Requires Node 22+ (global
 * WebSocket/fetch) and Chrome or Chromium; set CHROME_PATH to point at a
 * specific binary, or CHROME_NO_SANDBOX=1 for containers/CI.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStaticServer } from '../server.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WAIT_CARDS = "document.querySelectorAll('.card:not(.skeleton)').length > 0";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
let failed = 0;
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
}

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    process.env.PROGRAMFILES && join(process.env.PROGRAMFILES, 'Google/Chrome/Application/chrome.exe'),
    process.env['PROGRAMFILES(X86)'] && join(process.env['PROGRAMFILES(X86)'], 'Google/Chrome/Application/chrome.exe'),
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe'),
  ].filter(Boolean);
  for (const file of candidates) if (existsSync(file)) return file;
  for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'chrome']) {
    const probe = spawnSync(process.platform === 'win32' ? 'where' : 'which', [name], { encoding: 'utf8' });
    if (probe.status === 0 && probe.stdout.trim()) return probe.stdout.split(/\r?\n/)[0].trim();
  }
  return null;
}

async function launchChrome() {
  const binary = findChrome();
  if (!binary) throw new Error('Chrome/Chromium not found. Install one or set CHROME_PATH.');
  const profile = mkdtempSync(join(tmpdir(), 'awesome-trackers-smoke-'));
  const args = [
    '--headless=new', '--disable-gpu', '--disable-dev-shm-usage', '--hide-scrollbars', '--no-first-run',
    '--no-default-browser-check', '--disable-extensions', '--disable-background-networking',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
  ];
  if (process.env.CHROME_NO_SANDBOX === '1') args.unshift('--no-sandbox');
  const child = spawn(binary, args, { stdio: 'ignore' });
  const portFile = join(profile, 'DevToolsActivePort');
  const deadline = Date.now() + 15000;
  let raw = '';
  while (Date.now() < deadline) {
    if (existsSync(portFile)) {
      raw = readFileSync(portFile, 'utf8').trim();
      if (raw) break;
    }
    await sleep(50);
  }
  const port = Number(raw.split(/\r?\n/)[0]);
  if (!port) {
    child.kill('SIGKILL');
    throw new Error('Chrome did not expose a DevTools port within 15s.');
  }
  return { child, profile, port };
}

async function openPage(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' });
  const target = await res.json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', () => reject(new Error('Could not connect to the page DevTools socket')), { once: true });
  });
  let nextId = 0;
  const pending = new Map();
  const listeners = new Map();
  const exceptions = [];
  const consoleErrors = [];
  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id) {
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      if (msg.error) entry.reject(new Error(`${msg.error.message} (${msg.error.data || ''})`));
      else entry.resolve(msg.result);
      return;
    }
    const set = listeners.get(msg.method);
    if (set) for (const fn of [...set]) fn(msg.params);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const on = (method, fn) => {
    if (!listeners.has(method)) listeners.set(method, new Set());
    listeners.get(method).add(fn);
    return () => listeners.get(method).delete(fn);
  };
  const once = (method) => new Promise((resolve) => {
    const off = on(method, (params) => { off(); resolve(params); });
  });

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');
  on('Runtime.exceptionThrown', (p) => {
    exceptions.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'exception');
  });
  on('Runtime.consoleAPICalled', (p) => {
    if (p.type === 'error') consoleErrors.push(p.args.map((a) => a.value ?? a.description ?? '').join(' '));
  });

  const evalJs = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  const waitFor = async (expression, timeout = 8000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      try { if (await evalJs(expression)) return; } catch (_) { /* navigation in progress */ }
      await sleep(60);
    }
    throw new Error(`Timed out waiting for: ${expression}`);
  };
  const page = {
    exceptions, consoleErrors, send, eval: evalJs, waitFor,
    json: async (expression) => JSON.parse(await evalJs(`JSON.stringify(${expression})`)),
    async viewport(width, height, mobile = false) {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
      await send('Emulation.setTouchEmulationEnabled', mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
    },
    async colorScheme(value) {
      await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value }] });
    },
    async goto(url, waitForExpression) {
      const loaded = once('Page.loadEventFired');
      await send('Page.navigate', { url });
      await loaded;
      if (waitForExpression) await waitFor(waitForExpression);
      await sleep(40);
    },
    async close() {
      ws.close();
      try { await fetch(`http://127.0.0.1:${port}/json/close/${target.id}`); } catch (_) { /* already gone */ }
    },
  };
  return page;
}

async function main() {
  if (typeof WebSocket === 'undefined' || typeof fetch === 'undefined') {
    throw new Error('Node 22 or newer is required (global WebSocket and fetch).');
  }
  const html = readFileSync(join(ROOT, 'index.html'), 'utf8');
  console.log('\nStatic checks');
  check('index.html: lang, viewport and title present', /<html lang="en">/.test(html) && /name="viewport"/.test(html) && /<title>Awesome Trackers/.test(html));
  check('index.html: navRepo attributes are separated', !/"navRepo"href/.test(html) && /id="navRepo"\s+href=/.test(html));
  check('index.html: stats use role="group"', /id="stats"[^>]*role="group"/.test(html));

  const server = createStaticServer(ROOT);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const base = `http://127.0.0.1:${server.address().port}/`;
  let chrome;
  let page;
  try {
    chrome = await launchChrome();
    page = await openPage(chrome.port);
    const setInput = (selector, value) => page.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      el.value = ${JSON.stringify(value)};
      el.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    const toggleChip = (group, value) => page.eval(`(() => {
      const el = document.querySelector('input[data-group="${group}"][value="${value}"]');
      if (!el) throw new Error('missing chip: ${value}');
      el.click();
    })()`);
    const clickCategory = (name) => page.eval(`(() => {
      const el = [...document.querySelectorAll('#catList .cat')].find((b) => b.textContent.trim().startsWith(${JSON.stringify(name)}));
      if (!el) throw new Error('missing category: ${JSON.stringify(name)}');
      el.click();
    })()`);
    const visibleNames = () => page.eval(`[...document.querySelectorAll('.card:not(.skeleton) .card-name .card-link')].map((a) => a.childNodes[0].textContent.trim())`);
    const search = () => page.eval(`location.search`);

    console.log('\nCatalog, search and filters (desktop, light)');
    await page.viewport(1440, 1000, false);
    await page.colorScheme('light');
    await page.goto(base, WAIT_CARDS);
    let s = await page.json(`({
      theme: document.documentElement.dataset.theme,
      cards: document.querySelectorAll('.card:not(.skeleton)').length,
      count: document.getElementById('resultCount').textContent,
      stats: [...document.querySelectorAll('.stat-num')].map((e) => e.textContent),
      sidebarHidden: document.getElementById('sidebar').hidden,
      searchDisabled: document.getElementById('search').disabled,
      sortDisabled: document.getElementById('sort').disabled,
      filtersOpen: document.getElementById('filters').open,
      footerCols: document.querySelectorAll('#footerGrid .footer-col').length,
      introParas: document.querySelectorAll('#intro p').length,
      externalRel: [...document.querySelectorAll('.card-link')].every((a) => a.rel === 'noopener noreferrer' && a.target === '_blank'),
    })`);
    check('page loads 123 trackers, first page of 48', s.cards === 48 && s.count === '123 trackers', `${s.cards} cards, "${s.count}"`);
    check('live README stats', JSON.stringify(s.stats) === JSON.stringify(['123', '8', '27', '37']), s.stats.join(', '));
    check('controls and sidebar ready; filters open on desktop', !s.sidebarHidden && !s.searchDisabled && !s.sortDisabled && s.filtersOpen && s.footerCols === 3 && s.introParas === 3);
    check('card links are safe external links', s.externalRel);
    check('hero and footer prose links get accessible new-tab hint', await page.eval(`!!document.querySelector('.hero-note a .sr-only') && !!document.querySelector('.footer-col p a .sr-only')`));

    await setInput('#search', 'letterboxd');
    s = await page.json(`({ count: document.getElementById('resultCount').textContent, cards: document.querySelectorAll('.card').length, active: document.querySelectorAll('.active-chip').length })`);
    check('search filters cards, count and URL', s.count === '13 of 123 trackers match' && s.cards === 13 && s.active === 1 && (await search()) === '?q=letterboxd', JSON.stringify({ ...s, url: await search() }));

    await page.eval(`document.getElementById('search').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    check('Escape clears the search', (await page.eval(`document.getElementById('resultCount').textContent`)) === '123 trackers' && (await search()) === '');

    await clickCategory('Books & Reading');
    s = await page.json(`({ title: document.getElementById('resultsTitle').textContent, count: document.getElementById('resultCount').textContent, cards: document.querySelectorAll('.card').length, url: location.search })`);
    check('category click filters to Books & Reading', s.title === 'Books & Reading' && s.count === '12 of 123 trackers match' && s.cards === 12 && s.url === '?category=books-and-reading', JSON.stringify(s));

    await toggleChip('plat', 'Android');
    check('platform chip intersects category', (await page.eval(`document.querySelectorAll('.card').length`)) === 9 && (await page.eval(`document.getElementById('filterCount').textContent`)) === '1');
    await toggleChip('price', 'Free');
    check('pricing chip narrows further', (await page.eval(`document.getElementById('resultCount').textContent`)) === '5 of 123 trackers match');
    await clickCategory('All trackers');
    s = await page.json(`({ count: document.getElementById('resultCount').textContent, url: location.search })`);
    check('facets combine across categories', s.count === '19 of 123 trackers match' && s.url === '?platform=Android&price=Free', JSON.stringify(s));

    await page.goto(`${base}?platform=Android&price=Free`, WAIT_CARDS);
    s = await page.json(`({
      count: document.getElementById('resultCount').textContent,
      cards: document.querySelectorAll('.card:not(.skeleton)').length,
      checked: document.querySelectorAll('input[data-group]:checked').length,
      badge: document.getElementById('filterCount').textContent,
      url: location.search,
    })`);
    check('deep link restores filters after reload', s.count === '19 of 123 trackers match' && s.cards === 19 && s.checked === 2 && s.badge === '2' && s.url === '?platform=Android&price=Free', JSON.stringify(s));

    await page.eval(`document.querySelector('#activeRow .link-btn').click()`);
    s = await page.json(`({ count: document.getElementById('resultCount').textContent, url: location.search, active: document.querySelectorAll('.active-chip').length, focus: document.activeElement.id })`);
    check('Clear all resets state and moves focus to results heading', s.count === '123 trackers' && s.url === '' && s.active === 0 && s.focus === 'resultsTitle', JSON.stringify(s));

    console.log('\nSorting, pagination and states');
    await page.eval(`(() => { const el = document.getElementById('sort'); el.value = 'az'; el.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    const names = await visibleNames();
    check('A–Z sort flattens groups and orders names', names.length === 48 && names[0] === 'Achriom' && names[1] === 'AniList' && (await search()) === '?sort=az', names.slice(0, 3).join(', '));
    check('flat cards show their category', (await page.eval(`document.querySelector('.card-cat')?.textContent`)) === 'Cross-Media Trackers');
    await page.eval(`document.getElementById('moreBtn').click()`);
    s = await page.json(`({ cards: document.querySelectorAll('.card').length, info: document.getElementById('moreInfo').textContent, focus: document.activeElement.className })`);
    check('Show more appends the next page and focuses the first new card', s.cards === 96 && s.info === 'Showing 96 of 123' && s.focus === 'card-link', JSON.stringify(s));

    await page.goto(`${base}?category=discontinued-services`, WAIT_CARDS);
    s = await page.json(`({
      count: document.getElementById('resultCount').textContent,
      cards: document.querySelectorAll('.card:not(.skeleton)').length,
      notice: !document.getElementById('notice').hidden,
      ended: document.querySelector('.card')?.dataset.discontinued,
      name: document.querySelector('.card-name .card-link')?.childNodes[0].textContent.trim(),
    })`);
    check('discontinued category shows notice, dashed card and singular count', s.count === '1 of 123 trackers matches' && s.cards === 1 && s.notice && s.ended === 'true' && s.name === 'TV Time', JSON.stringify(s));

    await page.goto(`${base}?q=zzzznotfound`, `document.getElementById('empty').hidden === false`);
    check('no-match search shows empty state', (await page.eval(`document.getElementById('resultCount').textContent`)) === '0 of 123 trackers match' && (await page.eval(`document.querySelectorAll('.card:not(.skeleton)').length`)) === 0);
    await page.eval(`document.getElementById('emptyReset').click()`);
    await sleep(50);
    s = await page.json(`({ count: document.getElementById('resultCount').textContent, url: location.search, focus: document.activeElement.id })`);
    check('empty-state reset clears filters and focuses search', s.count === '123 trackers' && s.url === '' && s.focus === 'search', JSON.stringify(s));

    await page.goto(`${base}?category=nope&sort=weird&platform=Dreamcast&price=Barter&feature=hacked`, WAIT_CARDS);
    check('invalid URL parameters are dropped', (await search()) === '' && (await page.eval(`document.getElementById('resultCount').textContent`)) === '123 trackers');

    console.log('\nTheme');
    await page.goto(base, WAIT_CARDS);
    await page.eval(`document.getElementById('themeToggle').click()`);
    s = await page.json(`({
      theme: document.documentElement.dataset.theme,
      pressed: document.getElementById('themeToggle').getAttribute('aria-pressed'),
      title: document.getElementById('themeToggle').title,
      meta: document.querySelector('meta[name="theme-color"]').content,
      stored: localStorage.getItem('theme'),
    })`);
    check('toggle switches to dark and syncs state', s.theme === 'dark' && s.pressed === 'true' && s.title === 'Switch to light mode' && s.meta === '#000000' && s.stored === 'dark', JSON.stringify(s));
    await page.colorScheme('light');
    await page.goto(base, WAIT_CARDS);
    check('saved theme survives OS scheme changes and reloads', (await page.eval(`document.documentElement.dataset.theme`)) === 'dark');
    await page.eval(`localStorage.clear()`);

    console.log('\nMobile layout and filters');
    await page.viewport(390, 844, true);
    await page.colorScheme('light');
    await page.goto(base, WAIT_CARDS);
    s = await page.json(`({
      theme: document.documentElement.dataset.theme,
      overflow: document.documentElement.scrollWidth - innerWidth,
      open: document.getElementById('filters').open,
      summaryTab: document.querySelector('#filters summary').tabIndex,
      sidebarHidden: document.getElementById('sidebar').hidden,
    })`);
    check('390px: light theme, no horizontal overflow, filters collapsed', s.theme === 'light' && s.overflow === 0 && !s.open && s.summaryTab === 0 && !s.sidebarHidden, JSON.stringify(s));
    await page.eval(`document.querySelector('#filters summary').click()`);
    await sleep(80);
    await toggleChip('plat', 'iOS');
    s = await page.json(`({ open: document.getElementById('filters').open, count: document.getElementById('resultCount').textContent, badge: document.getElementById('filterCount').textContent })`);
    check('mobile filters stay open while choosing chips', s.open && s.count === '59 of 123 trackers match' && s.badge === '1', JSON.stringify(s));
    await page.eval(`document.querySelector('#filters summary').click()`);
    await sleep(80);
    s = await page.json(`({ open: document.getElementById('filters').open, badgeHidden: document.getElementById('filterCount').hidden })`);
    check('collapsed mobile filters keep the active-count badge', !s.open && !s.badgeHidden);

    await page.viewport(320, 700, true);
    await sleep(60);
    s = await page.json(`(() => {
      const long = document.querySelector('.nav-suggest-long');
      const short = document.querySelector('.nav-suggest-short');
      const nav = document.querySelector('.nav-inner');
      return {
        overflow: document.documentElement.scrollWidth - innerWidth,
        navOverflow: nav.scrollWidth - nav.clientWidth,
        longDisplay: getComputedStyle(long).display,
        shortDisplay: getComputedStyle(short).display,
        suggest: document.getElementById('navSuggest').innerText.trim(),
        sortW: document.getElementById('sort').getBoundingClientRect().width,
        toolbarW: document.querySelector('.toolbar').getBoundingClientRect().width,
      };
    })()`);
    check('320px: compact nav label and full-width sort fit without overflow', s.overflow === 0 && s.navOverflow <= 0 && s.longDisplay === 'none' && s.shortDisplay !== 'none' && s.suggest === 'Suggest' && Math.abs(s.sortW - s.toolbarW) < 1, JSON.stringify(s));

    console.log('\nError handling and retry');
    await page.viewport(1440, 1000, false);
    await page.colorScheme('light');
    await page.send('Network.setBlockedURLs', { urls: ['*README.md*'] });
    await page.goto(base, `document.getElementById('error').hidden === false`);
    s = await page.json(`(() => {
      const layout = document.querySelector('.layout');
      const cs = getComputedStyle(layout);
      return {
        sidebarHidden: document.getElementById('sidebar').hidden,
        searchDisabled: document.getElementById('search').disabled,
        sortDisabled: document.getElementById('sort').disabled,
        busy: document.getElementById('results').getAttribute('aria-busy'),
        count: document.getElementById('resultCount').textContent,
        details: document.querySelectorAll('#errorList li').length,
        resultsW: document.getElementById('results').getBoundingClientRect().width,
        layoutInnerW: layout.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight),
      };
    })()`);
    check('failed README shows clean error state with disabled controls and full-width results', s.sidebarHidden && s.searchDisabled && s.sortDisabled && s.busy === 'false' && s.count === 'The list could not be loaded.' && s.details === 2 && Math.abs(s.resultsW - s.layoutInnerW) < 1, JSON.stringify(s));

    await page.eval(`(() => {
      const search = document.getElementById('search');
      search.value = 'letterboxd'; search.dispatchEvent(new Event('input', { bubbles: true }));
      const sort = document.getElementById('sort');
      sort.value = 'az'; sort.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await sleep(60);
    check('events while not ready do not break the error UI', (await page.eval(`document.getElementById('error').hidden`)) === false && (await page.eval(`document.getElementById('resultCount').textContent`)) === 'The list could not be loaded.');

    await page.send('Network.setBlockedURLs', { urls: [] });
    await page.eval(`document.getElementById('retryBtn').click()`);
    await page.waitFor(WAIT_CARDS);
    s = await page.json(`({
      errorVisible: !document.getElementById('error').hidden,
      sidebarHidden: document.getElementById('sidebar').hidden,
      searchDisabled: document.getElementById('search').disabled,
      sortDisabled: document.getElementById('sort').disabled,
      cards: document.querySelectorAll('.card:not(.skeleton)').length,
      count: document.getElementById('resultCount').textContent,
      url: location.search,
    })`);
    check('Try again recovers and keeps the typed query/sort', !s.errorVisible && !s.sidebarHidden && !s.searchDisabled && !s.sortDisabled && s.cards === 13 && s.count === '13 of 123 trackers match' && s.url === '?q=letterboxd&sort=az', JSON.stringify(s));

    console.log('\nRuntime');
    check('no uncaught exceptions or console errors', page.exceptions.length === 0 && page.consoleErrors.length === 0, [...page.exceptions, ...page.consoleErrors].join(' | '));
  } finally {
    if (page) await page.close();
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.(); });
    if (chrome) {
      chrome.child.kill('SIGKILL');
      await sleep(120);
      try { rmSync(chrome.profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) { /* profile cleanup is best effort */ }
    }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  return failed;
}

main().then((failed) => {
  process.exit(failed ? 1 : 0);
}).catch((err) => {
  console.error(`\nSmoke test crashed: ${err && err.message ? err.message : err}`);
  process.exit(1);
});
