/* Zero-dependency browser smoke test for the Awesome Trackers static site.
 *
 *   npm test
 *
 * Starts the static preview server on an ephemeral port, launches a local
 * Chrome/Chromium in headless mode, drives the page over the DevTools
 * protocol and checks the catalog, filters, URL state, theme, responsive
 * layout, and the README error/retry flow. Expectations are derived from the
 * catalog rendered from the current README, so adding or removing trackers
 * never requires editing this file. Requires Node 22+ (global WebSocket/fetch)
 * and Chrome or Chromium; set CHROME_PATH to point at a specific binary, or
 * CHROME_NO_SANDBOX=1 for containers/CI.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStaticServer } from '../server.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PAGE_SIZE = 48;
const WAIT_CARDS = "document.querySelectorAll('.card:not(.skeleton)').length > 0";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
let failed = 0;
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
}

function parseResultCount(text) {
  let match = /^(\d+) trackers?$/.exec(text);
  if (match) {
    const count = Number(match[1]);
    return { count, total: count, full: true };
  }
  match = /^(\d+) of (\d+) trackers (?:matches|match)$/.exec(text);
  if (match) return { count: Number(match[1]), total: Number(match[2]), full: false };
  return null;
}

function expectedCountText(count, total) {
  if (count === total) return `${total} ${total === 1 ? 'tracker' : 'trackers'}`;
  return `${count} of ${total} trackers ${count === 1 ? 'matches' : 'match'}`;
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

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function launchChrome() {
  const binary = findChrome();
  if (!binary) throw new Error('Chrome/Chromium not found. Install one or set CHROME_PATH.');
  const profile = mkdtempSync(join(tmpdir(), 'awesome-site-smoke-'));
  const port = await freePort();
  const args = [
    '--headless=new', '--disable-gpu', '--disable-dev-shm-usage', '--hide-scrollbars', '--no-first-run',
    '--no-default-browser-check', '--disable-extensions', '--disable-background-networking',
    '--disable-component-update', '--disable-default-apps', '--disable-sync', '--mute-audio',
    '--password-store=basic', '--use-mock-keychain',
    `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, 'about:blank',
  ];
  if (process.env.CHROME_NO_SANDBOX === '1') args.unshift('--no-sandbox', '--disable-setuid-sandbox');
  const child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  const collect = (chunk) => { output = (output + chunk.toString()).slice(-4000); };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  let exited = null;
  child.once('exit', (code, signal) => { exited = { code, signal }; });
  const deadline = Date.now() + 20000;
  let ready = false;
  while (Date.now() < deadline) {
    if (exited) break;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) { ready = true; break; }
    } catch (_) { /* Chrome is still starting */ }
    await sleep(150);
  }
  if (!ready) {
    child.kill('SIGKILL');
    const exitInfo = exited ? `; exited code=${exited.code} signal=${exited.signal}` : '';
    const log = output.trim() ? `\nChrome output:\n${output.trim()}` : '';
    throw new Error(`Chrome did not expose DevTools on port ${port} (${binary})${exitInfo}${log}`);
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
  check('index.html: lang, viewport and Awesome title present', /<html lang="en">/.test(html) && /name="viewport"/.test(html) && /<title>Awesome[^<]*Trackers/.test(html));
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
      const el = [...document.querySelectorAll('input[data-group="${group}"]')].find((input) => input.value === ${JSON.stringify(value)});
      if (!el) throw new Error('missing chip: ' + ${JSON.stringify(value)});
      el.click();
    })()`);
    const listChips = (group) => page.json(`[...document.querySelectorAll('input[data-group="${group}"]')].map((input) => ({
      value: input.value,
      count: Number(input.closest('.chip').querySelector('.chip-count').textContent),
      checked: input.checked,
    }))`);
    const clickCategory = (name) => page.eval(`(() => {
      const el = [...document.querySelectorAll('#catList .cat')].find((b) => b.querySelector('.cat-name').textContent.trim() === ${JSON.stringify(name)});
      if (!el) throw new Error('missing category: ' + ${JSON.stringify(name)});
      el.click();
    })()`);
    const visibleNames = () => page.eval(`[...document.querySelectorAll('.card:not(.skeleton) .card-name .card-link')].map((a) => a.childNodes[0].textContent.trim())`);
    const search = () => page.eval(`location.search`);

    console.log('\nCatalog, search and filters (desktop, light)');
    await page.viewport(1440, 1000, false);
    await page.colorScheme('light');
    await page.goto(base, WAIT_CARDS);
    let s = await page.json(`({
      cards: document.querySelectorAll('.card:not(.skeleton)').length,
      groups: document.querySelectorAll('.group').length,
      countText: document.getElementById('resultCount').textContent,
      stats: [...document.querySelectorAll('.stat-num')].map((e) => e.textContent),
      sidebarHidden: document.getElementById('sidebar').hidden,
      searchDisabled: document.getElementById('search').disabled,
      sortDisabled: document.getElementById('sort').disabled,
      filtersOpen: document.getElementById('filters').open,
      footerCols: document.querySelectorAll('#footerGrid .footer-col').length,
      introParas: document.querySelectorAll('#intro p').length,
      externalRel: [...document.querySelectorAll('.card-link')].every((a) => a.rel === 'noopener noreferrer' && a.target === '_blank'),
      categories: [...document.querySelectorAll('#catList .cat')].map((b) => ({
        id: b.dataset.cat,
        name: b.querySelector('.cat-name').textContent.trim(),
        count: Number(b.querySelector('.cat-count').textContent),
      })),
      flags: [...document.querySelectorAll('input[data-group="flags"]')].map((input) => ({
        value: input.value,
        count: Number(input.closest('.chip').querySelector('.chip-count').textContent),
      })),
    })`);
    const initial = parseResultCount(s.countText);
    const TOTAL = initial ? initial.total : NaN;
    const categoryButtons = s.categories.filter((cat) => cat.id !== 'all');
    const discontinuedCat = categoryButtons.find((cat) => /discontinued/i.test(cat.name));
    const activeCats = categoryButtons.filter((cat) => !/discontinued/i.test(cat.name));
    const featureCount = (value) => {
      const feature = s.flags.find((flag) => flag.value === value);
      return feature ? feature.count : 0;
    };
    check('page loads the live README catalog', !!initial && initial.full && TOTAL > 0 && s.cards === Math.min(TOTAL, PAGE_SIZE) && s.groups > 0, `${s.cards} cards, "${s.countText}"`);
    check('live stats agree with the catalog, categories and feature chips', s.stats[0] === String(TOTAL) && s.stats[1] === String(activeCats.length) && s.stats[2] === String(featureCount('selfHosted')) && s.stats[3] === String(featureCount('openSource')), JSON.stringify({ stats: s.stats, activeCats: activeCats.length, flags: s.flags }));
    check('controls and sidebar ready; filters open on desktop', !s.sidebarHidden && !s.searchDisabled && !s.sortDisabled && s.filtersOpen && s.footerCols === 3 && s.introParas >= 1);
    check('card links are safe external links', s.externalRel);
    check('hero and footer prose links get accessible new-tab hint', await page.eval(`!!document.querySelector('.hero-note a .sr-only') && !!document.querySelector('.footer-col p a .sr-only')`));

    const sampleName = (await visibleNames())[0];
    if (!sampleName) throw new Error('No tracker card rendered; cannot derive a search sample.');

    await setInput('#search', sampleName);
    s = await page.json(`({
      countText: document.getElementById('resultCount').textContent,
      cards: document.querySelectorAll('.card').length,
      active: document.querySelectorAll('.active-chip').length,
      q: new URLSearchParams(location.search).get('q'),
      names: [...document.querySelectorAll('.card:not(.skeleton) .card-name .card-link')].map((a) => a.childNodes[0].textContent.trim()),
    })`);
    let c = parseResultCount(s.countText);
    check('search filters cards, count and URL', !!c && c.total === TOTAL && c.count >= 1 && c.count <= TOTAL && s.cards === Math.min(c.count, PAGE_SIZE) && s.active === 1 && s.q === sampleName && s.names.includes(sampleName), JSON.stringify({ count: s.countText, cards: s.cards, active: s.active, q: s.q, term: sampleName }));

    await page.eval(`document.getElementById('search').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    s = await page.json(`({ countText: document.getElementById('resultCount').textContent, q: new URLSearchParams(location.search).get('q') })`);
    check('Escape clears the search', s.countText === expectedCountText(TOTAL, TOTAL) && s.q === null, `${s.countText}, q=${s.q}`);

    const targetCat = activeCats[0];
    if (!targetCat) throw new Error('README has no active category to test.');
    await clickCategory(targetCat.name);
    s = await page.json(`({
      title: document.getElementById('resultsTitle').textContent,
      countText: document.getElementById('resultCount').textContent,
      cards: document.querySelectorAll('.card').length,
      category: new URLSearchParams(location.search).get('category'),
      active: [...document.querySelectorAll('.active-chip')].map((b) => b.getAttribute('aria-label')),
    })`);
    c = parseResultCount(s.countText);
    check('category click filters to the chosen category', s.title === targetCat.name && !!c && c.count === targetCat.count && c.total === TOTAL && s.cards === Math.min(c.count, PAGE_SIZE) && s.category === targetCat.id && s.active.some((label) => label.includes(targetCat.name)), JSON.stringify({ ...s, expected: targetCat }));

    const platPick = (await listChips('plat')).find((chip) => chip.count > 0);
    if (!platPick) throw new Error(`No platform chip with matches in category "${targetCat.name}".`);
    await toggleChip('plat', platPick.value);
    s = await page.json(`({
      countText: document.getElementById('resultCount').textContent,
      cards: document.querySelectorAll('.card').length,
      filterCount: document.getElementById('filterCount').textContent,
      category: new URLSearchParams(location.search).get('category'),
      platform: new URLSearchParams(location.search).get('platform'),
      price: new URLSearchParams(location.search).get('price'),
    })`);
    c = parseResultCount(s.countText);
    check('platform chip intersects the chosen category', !!c && c.count === platPick.count && c.total === TOTAL && s.cards === Math.min(c.count, PAGE_SIZE) && s.filterCount === '1' && s.platform === platPick.value && s.category === targetCat.id && s.price === null, JSON.stringify({ ...s, expectedPlatformCount: platPick.count }));

    const pricePick = (await listChips('price')).find((chip) => chip.count > 0);
    if (!pricePick) throw new Error('No pricing chip with matches for the current filters.');
    await toggleChip('price', pricePick.value);
    s = await page.json(`({
      countText: document.getElementById('resultCount').textContent,
      cards: document.querySelectorAll('.card').length,
      filterCount: document.getElementById('filterCount').textContent,
      category: new URLSearchParams(location.search).get('category'),
      platform: new URLSearchParams(location.search).get('platform'),
      price: new URLSearchParams(location.search).get('price'),
    })`);
    const narrowed = parseResultCount(s.countText);
    check('pricing chip narrows further and updates URL', !!narrowed && narrowed.count === pricePick.count && narrowed.total === TOTAL && s.cards === Math.min(narrowed.count, PAGE_SIZE) && s.filterCount === '2' && s.platform === platPick.value && s.price === pricePick.value && s.category === targetCat.id, JSON.stringify({ ...s, expectedPriceCount: pricePick.count }));

    await clickCategory('All trackers');
    s = await page.json(`({
      title: document.getElementById('resultsTitle').textContent,
      countText: document.getElementById('resultCount').textContent,
      cards: document.querySelectorAll('.card').length,
      category: new URLSearchParams(location.search).get('category'),
      platform: new URLSearchParams(location.search).get('platform'),
      price: new URLSearchParams(location.search).get('price'),
      activeCount: document.querySelectorAll('.active-chip').length,
      texts: [...document.querySelectorAll('.card:not(.skeleton)')].map((card) => card.textContent.replace(/\\s+/g, ' ').toLowerCase()),
    })`);
    const broad = parseResultCount(s.countText);
    const platformLower = platPick.value.toLowerCase();
    const priceLower = pricePick.value.toLowerCase();
    check('facets combine across categories', s.title === 'All trackers' && !!broad && broad.total === TOTAL && !!narrowed && broad.count >= narrowed.count && s.cards === Math.min(broad.count, PAGE_SIZE) && s.category === null && s.platform === platPick.value && s.price === pricePick.value && s.activeCount === 2 && s.texts.every((text) => text.includes(platformLower) && text.includes(priceLower)), JSON.stringify({ count: s.countText, cards: s.cards, category: s.category, platform: s.platform, price: s.price, activeCount: s.activeCount, filteredInCategory: narrowed && narrowed.count }));

    const deepSearch = await search();
    await page.goto(base + deepSearch, WAIT_CARDS);
    s = await page.json(`({
      countText: document.getElementById('resultCount').textContent,
      cards: document.querySelectorAll('.card:not(.skeleton)').length,
      checked: document.querySelectorAll('input[data-group]:checked').length,
      badge: document.getElementById('filterCount').textContent,
      badgeHidden: document.getElementById('filterCount').hidden,
      url: location.search,
    })`);
    c = parseResultCount(s.countText);
    check('deep link restores filters after reload', !!broad && !!c && c.count === broad.count && c.total === TOTAL && s.cards === Math.min(broad.count, PAGE_SIZE) && s.checked === 2 && s.badge === '2' && !s.badgeHidden && s.url === deepSearch, JSON.stringify(s));

    await page.eval(`document.querySelector('#activeRow .link-btn').click()`);
    s = await page.json(`({
      countText: document.getElementById('resultCount').textContent,
      url: location.search,
      active: document.querySelectorAll('.active-chip').length,
      focus: document.activeElement.id,
    })`);
    check('Clear all resets state and moves focus to results heading', s.countText === expectedCountText(TOTAL, TOTAL) && s.url === '' && s.active === 0 && s.focus === 'resultsTitle', JSON.stringify(s));

    console.log('\nSorting, pagination and states');
    await page.eval(`(() => { const el = document.getElementById('sort'); el.value = 'az'; el.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    const names = await visibleNames();
    const collator = new Intl.Collator('en', { sensitivity: 'base', numeric: true });
    const isSorted = names.every((name, index) => index === 0 || collator.compare(names[index - 1], name) <= 0);
    check('A–Z sort flattens groups and orders names', names.length === Math.min(TOTAL, PAGE_SIZE) && names.length > 1 && isSorted && (await search()) === '?sort=az' && (await page.eval(`document.querySelectorAll('.group').length`)) === 0, names.slice(0, 4).join(', '));
    check('flat cards show their category', await page.eval(`!!document.querySelector('.card-cat')?.textContent.trim()`));

    s = await page.json(`({
      cards: document.querySelectorAll('.card').length,
      moreHidden: document.getElementById('moreWrap').hidden,
      info: document.getElementById('moreInfo').textContent,
    })`);
    if (TOTAL > PAGE_SIZE) {
      const nextCount = Math.min(TOTAL, PAGE_SIZE * 2);
      check('Show more button is offered when the catalog exceeds one page', !s.moreHidden && s.cards === PAGE_SIZE && s.info === `Showing ${PAGE_SIZE} of ${TOTAL}`, JSON.stringify(s));
      await page.eval(`document.getElementById('moreBtn').click()`);
      s = await page.json(`({
        cards: document.querySelectorAll('.card').length,
        info: document.getElementById('moreInfo').textContent,
        focus: document.activeElement.className,
      })`);
      check('Show more appends the next page and focuses the first new card', s.cards === nextCount && s.info === `Showing ${nextCount} of ${TOTAL}` && s.focus === 'card-link', JSON.stringify(s));
    } else {
      check('all trackers fit on one page; Show more stays hidden', s.moreHidden && s.cards === TOTAL, JSON.stringify(s));
    }

    await page.goto(base, WAIT_CARDS);
    if (discontinuedCat) {
      await clickCategory(discontinuedCat.name);
      s = await page.json(`({
        countText: document.getElementById('resultCount').textContent,
        cards: document.querySelectorAll('.card:not(.skeleton)').length,
        notice: !document.getElementById('notice').hidden,
        allEnded: [...document.querySelectorAll('.card:not(.skeleton)')].every((card) => card.dataset.discontinued === 'true'),
      })`);
      c = parseResultCount(s.countText);
      check('discontinued category shows the notice and marks every card', s.notice && !!c && c.count === discontinuedCat.count && c.total === TOTAL && s.cards === Math.min(c.count, PAGE_SIZE) && s.allEnded, JSON.stringify(s));
    } else {
      s = await page.json(`({
        labels: [...document.querySelectorAll('#catList .cat-name')].map((el) => el.textContent.trim()),
        noticeHidden: document.getElementById('notice').hidden,
      })`);
      check('empty Discontinued Services section stays hidden', !s.labels.some((label) => /discontinued/i.test(label)) && s.noticeHidden, JSON.stringify(s));
    }

    await page.goto(`${base}?q=zzzznotfound`, `document.getElementById('empty').hidden === false`);
    s = await page.json(`({
      countText: document.getElementById('resultCount').textContent,
      cards: document.querySelectorAll('.card:not(.skeleton)').length,
      emptyVisible: !document.getElementById('empty').hidden,
    })`);
    check('no-match search shows empty state', s.countText === expectedCountText(0, TOTAL) && s.cards === 0 && s.emptyVisible, JSON.stringify(s));
    await page.eval(`document.getElementById('emptyReset').click()`);
    await sleep(50);
    s = await page.json(`({
      countText: document.getElementById('resultCount').textContent,
      url: location.search,
      focus: document.activeElement.id,
    })`);
    check('empty-state reset clears filters and focuses search', s.countText === expectedCountText(TOTAL, TOTAL) && s.url === '' && s.focus === 'search', JSON.stringify(s));

    await page.goto(`${base}?category=nope&sort=weird&platform=Dreamcast&price=Barter&feature=hacked`, WAIT_CARDS);
    check('invalid URL parameters are dropped', (await search()) === '' && (await page.eval(`document.getElementById('resultCount').textContent`)) === expectedCountText(TOTAL, TOTAL));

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
    const mobileChips = await listChips('plat');
    const mobilePick = mobileChips.find((chip) => chip.count > 0 && chip.count < TOTAL) || mobileChips.find((chip) => chip.count > 0);
    if (!mobilePick) throw new Error('No platform chip with matches for the mobile filter test.');
    await toggleChip('plat', mobilePick.value);
    s = await page.json(`({
      open: document.getElementById('filters').open,
      countText: document.getElementById('resultCount').textContent,
      badge: document.getElementById('filterCount').textContent,
      platform: new URLSearchParams(location.search).get('platform'),
    })`);
    check('mobile filters stay open while choosing chips', s.open && s.countText === expectedCountText(mobilePick.count, TOTAL) && s.badge === '1' && s.platform === mobilePick.value, JSON.stringify({ ...s, expectedCount: mobilePick.count, value: mobilePick.value }));
    await page.eval(`document.querySelector('#filters summary').click()`);
    await sleep(80);
    s = await page.json(`({ open: document.getElementById('filters').open, badgeHidden: document.getElementById('filterCount').hidden })`);
    check('collapsed mobile filters keep the active-count badge', !s.open && !s.badgeHidden, JSON.stringify(s));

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
      search.value = ${JSON.stringify(sampleName)}; search.dispatchEvent(new Event('input', { bubbles: true }));
      const sort = document.getElementById('sort');
      sort.value = 'az'; sort.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await sleep(60);
    check('events while not ready do not break the error UI', (await page.eval(`document.getElementById('error').hidden`)) === false && (await page.eval(`document.getElementById('resultCount').textContent`)) === 'The list could not be loaded.');

    await page.send('Network.setBlockedURLs', { urls: [] });
    await page.eval(`document.getElementById('retryBtn').click()`);
    await page.waitFor(WAIT_CARDS);
    s = await page.json(`(() => {
      const params = new URLSearchParams(location.search);
      return {
        errorVisible: !document.getElementById('error').hidden,
        sidebarHidden: document.getElementById('sidebar').hidden,
        searchDisabled: document.getElementById('search').disabled,
        sortDisabled: document.getElementById('sort').disabled,
        cards: document.querySelectorAll('.card:not(.skeleton)').length,
        countText: document.getElementById('resultCount').textContent,
        q: params.get('q'),
        sort: params.get('sort'),
        input: document.getElementById('search').value,
        active: [...document.querySelectorAll('.active-chip')].map((b) => b.getAttribute('aria-label')),
      };
    })()`);
    c = parseResultCount(s.countText);
    check('Try again recovers and keeps the typed query/sort', !s.errorVisible && !s.sidebarHidden && !s.searchDisabled && !s.sortDisabled && !!c && c.total === TOTAL && c.count >= 1 && c.count <= TOTAL && s.cards === Math.min(c.count, PAGE_SIZE) && s.q === sampleName && s.sort === 'az' && s.input === sampleName && s.active.some((label) => label.includes('Search:') && label.includes(sampleName)), JSON.stringify({ ...s, expectedTerm: sampleName }));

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
