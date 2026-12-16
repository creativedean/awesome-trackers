/* Awesome Trackers — static catalog fed directly by README.md.
 *
 * On load the page fetches README.md (the file sitting next to index.html when
 * hosted from the repository on GitHub Pages), parses it in the browser and
 * renders categories, filters and cards. Editing the README is the only
 * step needed to update the site. If the local file is not reachable (for
 * example when index.html is opened from disk) it falls back to the public
 * README on GitHub.
 */
(function () {
  'use strict';

  /* ── Configuration ─────────────────────────────────────────────── */
  const CONFIG = {
    repo: 'creativedean/awesome-trackers',
    localReadme: 'README.md',
    ref: 'HEAD',
    pageSize: 48,
    fetchTimeout: 12000,
  };
  const REPO_URL = `https://github.com/${CONFIG.repo}`;
  const BLOB_BASE = `${REPO_URL}/blob/${CONFIG.ref}/`;
  const SOURCES = [
    { kind: 'local', label: 'README.md (this site)', url: CONFIG.localReadme },
    { kind: 'remote', label: 'GitHub raw README', url: `https://raw.githubusercontent.com/${CONFIG.repo}/${CONFIG.ref}/README.md` },
  ];

  const PLATFORM_ORDER = ['Web', 'Android', 'iOS', 'iPadOS', 'macOS', 'Windows', 'Linux', 'tvOS', 'Apple TV', 'Apple Watch', 'visionOS', 'Docker', 'PWA'];
  const KNOWN_PLATFORMS = new Set(PLATFORM_ORDER);
  const PRICING = ['Free', 'Freemium', 'Paid'];
  const FLAGS = [
    { key: 'selfHosted', label: 'Self-hosted' },
    { key: 'openSource', label: 'Open source' },
    { key: 'noAds', label: 'No ads' },
  ];
  const FLAG_BY_TEXT = { 'self-hosted': 'selfHosted', 'open source': 'openSource', 'no ads': 'noAds' };
  const NON_CATEGORY = new Set(['contents', 'legend', 'contributing', 'disclaimer', 'license']);
  const SORTS = new Set(['category', 'az', 'za']);
  const SVG_NS = 'http://www.w3.org/2000/svg';

  /* ── Tiny DOM helpers (textContent / properties only, never innerHTML) ── */
  const $ = (selector, root = document) => root.querySelector(selector);

  function h(tag, props, ...kids) {
    const node = document.createElement(tag);
    if (props) {
      for (const [key, value] of Object.entries(props)) {
        if (value == null || value === false) continue;
        if (key === 'class') node.className = value;
        else if (key === 'text') node.textContent = value;
        else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
        else node.setAttribute(key, value === true ? '' : String(value));
      }
    }
    for (const kid of kids.flat()) {
      if (kid == null || kid === false) continue;
      node.append(typeof kid === 'object' ? kid : document.createTextNode(String(kid)));
    }
    return node;
  }

  function icon(name) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'od-icon');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    const use = document.createElementNS(SVG_NS, 'use');
    use.setAttribute('href', `#i-${name}`);
    svg.append(use);
    return svg;
  }

  /* ── README parsing ────────────────────────────────────────────── */
  const slug = (text) => text.toLowerCase().replace(/&/g, 'and').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

  function stripInline(text) {
    return text
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/[*`]/g, '')
      .trim();
  }

  function paragraphs(lines) {
    const out = [];
    let buf = [];
    const flush = () => { if (buf.length) out.push(buf.join(' ').trim()); buf = []; };
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line === '---' || /^#{1,6}\s/.test(line) || /^!?\[!\[/.test(line)) { flush(); continue; }
      buf.push(line);
    }
    flush();
    return out.filter(Boolean);
  }

  function parseItem(line, category) {
    const m = line.match(/^\s*[-*]\s+\[([^\]]+)\]\(([^)\s]+)\)\s+[-–—]\s+(.*)$/);
    if (!m) return null;
    const [, name, url, rest] = m;

    const segments = rest.split(/\s+·\s+/);
    const head = segments.shift() || '';
    let description = head.trim();
    let platforms = [];
    const cut = head.lastIndexOf('. ');
    if (cut > -1) {
      const tokens = head.slice(cut + 2).split(',').map((s) => s.trim().replace(/\.$/, '')).filter(Boolean);
      if (tokens.length && tokens.every((t) => KNOWN_PLATFORMS.has(t))) {
        description = head.slice(0, cut + 1).trim();
        platforms = tokens;
      }
    }

    let pricing = null;
    const flags = { selfHosted: false, openSource: false, noAds: false };
    let license = null;
    let licenseUrl = null;
    for (const raw of segments) {
      const segment = raw.replace(/\.\s*$/, '').trim();
      /* Label only: drop bold marks and everything from the first "(" (e.g. the licence link,
         whose URL contains its own parentheses). */
      const plain = segment.replace(/\*+/g, '').split('(')[0].trim();
      const price = PRICING.find((p) => p.toLowerCase() === plain.toLowerCase());
      if (price) { pricing = price; continue; }
      const flag = FLAG_BY_TEXT[plain.toLowerCase()];
      if (!flag) continue;
      flags[flag] = true;
      if (flag === 'openSource') {
        const lm = segment.match(/\[([^\]]+)\]\(([^)\s]+)\)/);
        if (lm) { license = lm[1]; licenseUrl = lm[2]; }
      }
    }

    return {
      name: name.trim(),
      url,
      description,
      platforms,
      pricing,
      ...flags,
      license,
      licenseUrl,
      category: category.id,
      discontinued: category.discontinued,
    };
  }

  function parseReadme(markdown) {
    const lines = markdown.split(/\r?\n/);
    let title = '';
    const introLines = [];
    const extra = {};
    const categories = [];
    let current = null;
    let extraKey = null;
    let pastIntro = false;

    for (const line of lines) {
      const h1 = line.match(/^#\s+(.+?)\s*$/);
      if (h1 && !title) { title = stripInline(h1[1]); continue; }

      const h2 = line.match(/^##\s+(.+?)\s*$/);
      if (h2) {
        pastIntro = true;
        const name = stripInline(h2[1]);
        const key = name.toLowerCase();
        if (NON_CATEGORY.has(key)) { current = null; extraKey = key; extra[key] = []; }
        else {
          extraKey = null;
          current = { id: slug(name), name, discontinued: /discontinued/i.test(name), items: [] };
          categories.push(current);
        }
        continue;
      }

      if (!pastIntro) { introLines.push(line); continue; }
      if (extraKey) { extra[extraKey].push(line); continue; }
      if (!current) continue;
      const item = parseItem(line, current);
      if (item) current.items.push(item);
    }

    const kept = categories.filter((c) => c.items.length);
    const items = [];
    kept.forEach((cat) => cat.items.forEach((item) => {
      item.id = `${cat.id}-${slug(item.name)}-${items.length}`;
      item.hay = [item.name, item.description, item.platforms.join(' '), item.license || '', item.pricing || '',
        cat.name, item.selfHosted ? 'self-hosted' : '', item.openSource ? 'open source' : '', item.noAds ? 'no ads' : '']
        .join(' ').toLowerCase();
      items.push(item);
    }));

    return {
      title,
      intro: paragraphs(introLines),
      extra: Object.fromEntries(Object.entries(extra).map(([k, v]) => [k, paragraphs(v)])),
      categories: kept.map(({ id, name, discontinued }) => ({ id, name, discontinued })),
      items,
    };
  }

  /* Inline Markdown subset used by the README: [text](url), **bold**, `code`. */
  function safeUrl(raw) {
    try {
      const url = new URL(raw, BLOB_BASE);
      return /^(https?:|mailto:)$/.test(url.protocol) ? url.href : null;
    } catch (_) { return null; }
  }

  function inline(text) {
    const frag = document.createDocumentFragment();
    const re = /\[([^\]]+)\]\(([^)\s]+)\)|\*\*([^*]+)\*\*|`([^`]+)`/g;
    let last = 0;
    let m;
    while ((m = re.exec(text))) {
      if (m.index > last) frag.append(text.slice(last, m.index));
      if (m[1]) {
        const href = safeUrl(m[2]);
        frag.append(href
          ? h('a', { href, target: '_blank', rel: 'noopener noreferrer' },
            m[1], h('span', { class: 'sr-only', text: ' (opens in a new tab)' }))
          : m[1]);
      } else if (m[3]) frag.append(h('strong', null, m[3]));
      else frag.append(h('code', null, m[4]));
      last = re.lastIndex;
    }
    if (last < text.length) frag.append(text.slice(last));
    return frag;
  }

  /* ── State ─────────────────────────────────────────────────────── */
  const state = {
    q: '',
    tokens: [],
    cat: 'all',
    plat: new Set(),
    price: new Set(),
    flags: new Set(),
    sort: 'category',
    limit: CONFIG.pageSize,
  };
  let items = [];
  let categories = [];
  let ready = false;
  let catById = new Map();
  let catOrder = new Map();
  const catButtons = new Map();
  let facetChips = [];
  const els = {};
  const collator = new Intl.Collator('en', { sensitivity: 'base', numeric: true });

  function setQuery(value) {
    state.q = value;
    state.tokens = value.toLowerCase().split(/\s+/).filter(Boolean);
  }

  /* ── URL <-> state (optional metadata: failures never block the UI) ── */
  function readUrl() {
    let params;
    try { params = new URLSearchParams(location.search); } catch (_) { return; }
    setQuery((params.get('q') || '').trim());
    state.cat = params.get('category') || 'all';
    state.sort = params.get('sort') || 'category';
    const list = (key) => (params.get(key) || '').split(',').map((s) => s.trim()).filter(Boolean);
    list('platform').forEach((v) => state.plat.add(v));
    list('price').forEach((v) => state.price.add(v));
    list('feature').forEach((v) => state.flags.add(v));
  }

  function writeUrl() {
    try {
      const params = new URLSearchParams();
      if (state.q) params.set('q', state.q);
      if (state.cat !== 'all') params.set('category', state.cat);
      if (state.plat.size) params.set('platform', [...state.plat].join(','));
      if (state.price.size) params.set('price', [...state.price].join(','));
      if (state.flags.size) params.set('feature', [...state.flags].join(','));
      if (state.sort !== 'category') params.set('sort', state.sort);
      const qs = params.toString();
      history.replaceState(null, '', location.pathname + (qs ? `?${qs}` : '') + location.hash);
    } catch (_) { /* sandboxed preview or file:// — the URL is optional */ }
  }

  function sanitizeState(platforms) {
    if (state.cat !== 'all' && !catById.has(state.cat)) state.cat = 'all';
    if (!SORTS.has(state.sort)) state.sort = 'category';
    for (const v of [...state.plat]) if (!platforms.includes(v)) state.plat.delete(v);
    for (const v of [...state.price]) if (!PRICING.includes(v)) state.price.delete(v);
    for (const v of [...state.flags]) if (!FLAGS.some((f) => f.key === v)) state.flags.delete(v);
  }

  /* ── Filtering ─────────────────────────────────────────────────── */
  function matches(item, ignore) {
    if (ignore !== 'cat' && state.cat !== 'all' && item.category !== state.cat) return false;
    if (ignore !== 'q' && state.tokens.length && !state.tokens.every((t) => item.hay.includes(t))) return false;
    if (ignore !== 'plat' && state.plat.size && !item.platforms.some((p) => state.plat.has(p))) return false;
    if (ignore !== 'price' && state.price.size && !state.price.has(item.pricing)) return false;
    if (ignore !== 'flags' && [...state.flags].some((f) => !item[f])) return false;
    return true;
  }

  function sortItems(list) {
    const byName = (a, b) => collator.compare(a.name, b.name);
    const out = list.slice();
    if (state.sort === 'za') out.sort((a, b) => byName(b, a));
    else if (state.sort === 'az') out.sort(byName);
    else out.sort((a, b) => (catOrder.get(a.category) - catOrder.get(b.category)) || byName(a, b));
    return out;
  }

  /* ── Building the controls (once, after the data is loaded) ───── */
  function buildCategories() {
    els.catList.replaceChildren();
    catButtons.clear();
    const make = (id, name) => {
      const count = h('span', { class: 'cat-count', text: '0' });
      const button = h('button', {
        type: 'button', class: 'cat', 'data-cat': id,
        'aria-current': id === state.cat ? 'true' : 'false',
      }, h('span', { class: 'cat-name', text: name }), count);
      els.catList.append(h('li', null, button));
      catButtons.set(id, { button, count });
    };
    make('all', 'All trackers');
    categories.forEach((c) => make(c.id, c.name));
  }

  function makeChip(group, value, label) {
    const input = h('input', { type: 'checkbox', class: 'sr-only', value, 'data-group': group });
    input.checked = state[group].has(value);
    const count = h('span', { class: 'chip-count', text: '0' });
    const chip = h('label', { class: 'chip' }, input,
      h('span', { class: 'chip-body od-row' }, icon('check'), h('span', { text: label }), count));
    facetChips.push({ group, value, input, count, chip });
    return chip;
  }

  function buildFacets() {
    facetChips = [];
    const present = new Set(items.flatMap((i) => i.platforms));
    const platforms = [
      ...PLATFORM_ORDER.filter((p) => present.has(p)),
      ...[...present].filter((p) => !KNOWN_PLATFORMS.has(p)).sort(collator.compare),
    ];
    els.platformChips.replaceChildren(...platforms.map((p) => makeChip('plat', p, p)));

    const prices = PRICING.filter((p) => items.some((i) => i.pricing === p));
    els.priceChips.replaceChildren(...prices.map((p) => makeChip('price', p, p)));
    els.flagChips.replaceChildren(...FLAGS.map((f) => makeChip('flags', f.key, f.label)));
    return platforms;
  }

  function buildPage(data, source) {
    if (data.title) $('#pageTitle').textContent = data.title;

    if (data.intro.length) {
      els.intro.replaceChildren(...data.intro.slice(0, 3).map((text, i) => h('p', { class: i === 0 ? 'lead' : 'hero-note' }, inline(text))));
    }

    const open = items.filter((i) => i.openSource).length;
    const hosted = items.filter((i) => i.selfHosted).length;
    els.statTotal.textContent = String(items.length);
    els.statCats.textContent = String(categories.filter((c) => !c.discontinued).length);
    els.statSelf.textContent = String(hosted);
    els.statOss.textContent = String(open);
    els.stats.hidden = false;

    const footer = [['contributing', 'Contributing'], ['disclaimer', 'Disclaimer'], ['license', 'License']]
      .filter(([key]) => data.extra[key] && data.extra[key].length)
      .map(([key, label]) => h('div', { class: 'footer-col' }, h('h2', { text: label }),
        data.extra[key].map((text) => h('p', null, inline(text)))));
    if (footer.length) els.footerGrid.replaceChildren(...footer);

    els.sourceNote.textContent = source.kind === 'local'
      ? 'Read live from README.md. Edit the README and this page follows.'
      : 'Read live from the public README on GitHub.';
  }

  /* ── Rendering ─────────────────────────────────────────────────── */
  function badge(text) {
    return h('span', { class: 'badge badge-flag', text });
  }

  function licenseBadge(item) {
    const text = item.license ? `Open source (${item.license})` : 'Open source';
    const href = item.licenseUrl ? safeUrl(item.licenseUrl) : null;
    if (!href) return badge(text);
    return h('a', { class: 'badge badge-flag', href, target: '_blank', rel: 'noopener noreferrer' },
      text, h('span', { class: 'sr-only', text: ' (license, opens in a new tab)' }));
  }

  /* The category line only appears when the list is not already grouped by category. */
  function card(item, index, showCat) {
    const cat = catById.get(item.category);
    const href = safeUrl(item.url);
    const link = href
      ? h('a', { class: 'card-link', href, target: '_blank', rel: 'noopener noreferrer' },
        item.name, h('span', { class: 'sr-only', text: ' (opens in a new tab)' }))
      : item.name;

    return h('li', { class: 'card', 'data-index': index, 'data-discontinued': item.discontinued ? 'true' : null },
      h('div', { class: 'od-field card-title' },
        h('h3', { class: 'card-name' }, link),
        showCat && cat ? h('p', { class: 'card-cat od-truncate', text: cat.name }) : null),
      h('p', { class: 'card-desc' }, inline(item.description)),
      item.platforms.length
        ? h('p', { class: 'card-platforms' }, h('span', { class: 'sr-only', text: 'Platforms: ' }), item.platforms.join(', '))
        : null,
      h('div', { class: 'meta' },
        item.pricing ? h('span', { class: 'badge badge-price', text: item.pricing }) : null,
        item.discontinued ? h('span', { class: 'badge badge-ended' }, icon('alert'), 'Discontinued') : null,
        item.selfHosted ? badge('Self-hosted') : null,
        item.noAds ? badge('No ads') : null,
        item.openSource ? licenseBadge(item) : null));
  }

  function updateCategories() {
    const base = items.filter((i) => matches(i, 'cat'));
    catButtons.get('all').count.textContent = String(base.length);
    const counts = new Map();
    base.forEach((i) => counts.set(i.category, (counts.get(i.category) || 0) + 1));
    categories.forEach((c) => { catButtons.get(c.id).count.textContent = String(counts.get(c.id) || 0); });
    catButtons.forEach(({ button }, id) => {
      button.setAttribute('aria-current', id === state.cat ? 'true' : 'false');
      button.dataset.empty = id !== 'all' && !counts.get(id) ? 'true' : 'false';
    });
  }

  function updateFacets() {
    for (const f of facetChips) {
      let n;
      if (f.group === 'flags') {
        n = items.filter((i) => matches(i, 'flags') && i[f.value] && [...state.flags].every((k) => i[k])).length;
      } else if (f.group === 'plat') {
        n = items.filter((i) => matches(i, 'plat') && i.platforms.includes(f.value)).length;
      } else {
        n = items.filter((i) => matches(i, 'price') && i.pricing === f.value).length;
      }
      f.count.textContent = String(n);
      f.chip.dataset.empty = n === 0 ? 'true' : 'false';
      f.input.checked = state[f.group].has(f.value);
    }
    const active = state.plat.size + state.price.size + state.flags.size;
    els.filterCount.textContent = String(active);
    els.filterCount.hidden = active === 0;
  }

  function activeFilters() {
    const list = [];
    if (state.q) list.push({ label: `Search: “${state.q}”`, remove: () => { setQuery(''); els.search.value = ''; } });
    if (state.cat !== 'all') list.push({ label: catById.get(state.cat).name, remove: () => { state.cat = 'all'; } });
    state.plat.forEach((v) => list.push({ label: v, remove: () => state.plat.delete(v) }));
    state.price.forEach((v) => list.push({ label: v, remove: () => state.price.delete(v) }));
    state.flags.forEach((v) => list.push({ label: FLAGS.find((f) => f.key === v).label, remove: () => state.flags.delete(v) }));
    return list;
  }

  function renderActive() {
    const list = activeFilters();
    els.activeRow.hidden = list.length === 0;
    if (!list.length) { els.activeRow.replaceChildren(); return; }
    const chips = list.map((entry) => h('button', {
      type: 'button', class: 'active-chip', 'aria-label': `Remove filter: ${entry.label}`,
      onclick: () => { entry.remove(); changed(); focusResultsIfLost(); },
    }, entry.label, icon('x')));
    chips.push(h('button', { type: 'button', class: 'link-btn', onclick: () => { clearAll(); focusResultsIfLost(); } }, 'Clear all'));
    els.activeRow.replaceChildren(...chips);
  }

  function renderGroups(filtered, visible) {
    els.groups.replaceChildren();
    const grouped = state.sort === 'category' && state.cat === 'all';
    const totals = new Map();
    filtered.forEach((i) => totals.set(i.category, (totals.get(i.category) || 0) + 1));

    let list = null;
    let lastCat = null;
    visible.forEach((item, index) => {
      if (grouped && item.category !== lastCat) {
        lastCat = item.category;
        const cat = catById.get(item.category);
        const total = totals.get(item.category);
        list = h('ul', { class: 'grid', role: 'list' });
        els.groups.append(h('section', { class: 'group', 'aria-labelledby': `g-${cat.id}` },
          h('div', { class: 'group-head od-row' },
            h('h3', { id: `g-${cat.id}`, text: cat.name }),
            h('p', { class: 'group-count od-nowrap', text: `${total} ${total === 1 ? 'tracker' : 'trackers'}` })),
          list));
      }
      if (!list) { list = h('ul', { class: 'grid', role: 'list' }); els.groups.append(list); }
      list.append(card(item, index, !grouped && state.cat === 'all'));
    });
  }

  function render(opts = {}) {
    if (!ready) return;
    const filtered = sortItems(items.filter((i) => matches(i)));
    const visible = filtered.slice(0, state.limit);

    updateCategories();
    updateFacets();
    renderActive();
    renderGroups(filtered, visible);

    const cat = state.cat === 'all' ? null : catById.get(state.cat);
    els.resultsTitle.textContent = cat ? cat.name : 'All trackers';
    const singular = filtered.length === 1;
    els.resultCount.textContent = filtered.length === items.length
      ? `${filtered.length} ${singular ? 'tracker' : 'trackers'}`
      : `${filtered.length} of ${items.length} trackers ${singular ? 'matches' : 'match'}`;

    els.notice.hidden = !(cat && cat.discontinued);
    els.empty.hidden = filtered.length > 0;
    els.sort.value = state.sort;

    const remaining = filtered.length - visible.length;
    els.moreWrap.hidden = remaining <= 0;
    if (remaining > 0) {
      els.moreInfo.textContent = `Showing ${visible.length} of ${filtered.length}`;
      els.moreBtn.textContent = `Show ${Math.min(CONFIG.pageSize, remaining)} more`;
    }

    writeUrl();

    if (opts.focusIndex != null) {
      const target = $(`.card[data-index="${opts.focusIndex}"] .card-link`);
      if (target) target.focus();
    }
  }

  function changed() {
    state.limit = CONFIG.pageSize;
    render();
  }

  function clearAll() {
    setQuery('');
    els.search.value = '';
    state.cat = 'all';
    state.plat.clear();
    state.price.clear();
    state.flags.clear();
    changed();
  }

  function focusResultsIfLost() {
    const active = document.activeElement;
    if (!active || active === document.body || !document.contains(active)) els.resultsTitle.focus({ preventScroll: true });
  }

  /* ── Loading states ────────────────────────────────────────────── */
  function showLoading() {
    ready = false;
    els.results.setAttribute('aria-busy', 'true');
    els.search.disabled = true;
    els.sort.disabled = true;
    els.sidebar.hidden = true;
    [els.statTotal, els.statCats, els.statSelf, els.statOss].forEach((el) => { el.textContent = '—'; });
    els.stats.hidden = false;
    els.error.hidden = true;
    els.empty.hidden = true;
    els.moreWrap.hidden = true;
    els.resultCount.textContent = 'Loading the list…';
    const skeleton = () => h('li', { class: 'card skeleton', 'aria-hidden': 'true' },
      h('span', { class: 'sk sk-title sk-w-60' }),
      h('span', { class: 'sk sk-w-90' }), h('span', { class: 'sk sk-w-90' }), h('span', { class: 'sk sk-w-60' }),
      h('span', { class: 'sk sk-w-40' }));
    els.groups.replaceChildren(h('ul', { class: 'grid', role: 'presentation' }, Array.from({ length: 6 }, skeleton)));
  }

  function showError(error) {
    ready = false;
    els.results.setAttribute('aria-busy', 'false');
    els.search.disabled = true;
    els.sort.disabled = true;
    els.sidebar.hidden = true;
    els.stats.hidden = true;
    els.groups.replaceChildren();
    els.resultCount.textContent = 'The list could not be loaded.';
    els.errorList.replaceChildren(...((error && error.details) || [String(error)]).map((text) => h('li', { text })));
    els.error.hidden = false;
    els.sourceNote.textContent = 'README.md could not be read.';
  }

  async function fetchReadme(url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CONFIG.fetchTimeout);
    try {
      const res = await fetch(url, { cache: 'no-cache', signal: controller.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (err) {
      if (err && err.name === 'AbortError') throw new Error(`timed out after ${CONFIG.fetchTimeout / 1000}s`);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async function loadReadme() {
    const details = [];
    for (const source of SOURCES) {
      try {
        const data = parseReadme(await fetchReadme(source.url));
        if (!data.items.length) throw new Error('no trackers found in the file');
        return { data, source };
      } catch (err) {
        details.push(`${source.label}: ${err && err.message ? err.message : err}`);
      }
    }
    const failure = new Error('Could not load README.md');
    failure.details = details;
    throw failure;
  }

  async function start() {
    showLoading();
    try {
      const { data, source } = await loadReadme();
      items = data.items;
      categories = data.categories;
      catById = new Map(categories.map((c) => [c.id, c]));
      catOrder = new Map(categories.map((c, i) => [c.id, i]));
      buildCategories();
      const platforms = buildFacets();
      sanitizeState(platforms);
      buildCategories();
      buildFacets();
      buildPage(data, source);
      ready = true;
      els.search.disabled = false;
      els.sort.disabled = false;
      els.sidebar.hidden = false;
      els.results.setAttribute('aria-busy', 'false');
      render();
    } catch (error) {
      showError(error);
    }
  }

  /* ── Events ────────────────────────────────────────────────────── */
  function bind() {
    els.search.addEventListener('input', () => { setQuery(els.search.value.trim()); changed(); });
    els.search.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && els.search.value) { els.search.value = ''; setQuery(''); changed(); }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
      const tag = (document.activeElement && document.activeElement.tagName) || '';
      if (/^(INPUT|SELECT|TEXTAREA)$/.test(tag)) return;
      e.preventDefault();
      els.search.focus();
    });

    els.catList.addEventListener('click', (e) => {
      const button = e.target.closest('[data-cat]');
      if (!button) return;
      state.cat = button.dataset.cat;
      changed();
    });

    els.filters.addEventListener('change', (e) => {
      const input = e.target;
      if (!input || !input.dataset || !input.dataset.group) return;
      const set = state[input.dataset.group];
      if (input.checked) set.add(input.value); else set.delete(input.value);
      changed();
    });

    els.sort.addEventListener('change', () => { state.sort = SORTS.has(els.sort.value) ? els.sort.value : 'category'; changed(); });
    els.moreBtn.addEventListener('click', () => {
      const previous = state.limit;
      state.limit += CONFIG.pageSize;
      render({ focusIndex: previous });
    });
    els.emptyReset.addEventListener('click', () => { clearAll(); els.search.focus(); });
    els.retryBtn.addEventListener('click', start);

    // Filters are an always-open sidebar on desktop and a disclosure on small screens.
    const summary = $('summary', els.filters);
    const desktop = window.matchMedia('(min-width: 1024px)');
    const sync = () => { els.filters.open = desktop.matches; summary.tabIndex = desktop.matches ? -1 : 0; };
    summary.addEventListener('click', (e) => { if (desktop.matches) e.preventDefault(); });
    if (desktop.addEventListener) desktop.addEventListener('change', sync); else desktop.addListener(sync);
    sync();
  }

  /* ── Theme (light / dark) ─────────────────────────────────────────
     The initial value is set before first paint by the inline script in
     index.html. Here we wire the toggle, persist an explicit choice, and
     keep following the system setting until the user picks one. */
  function initTheme() {
    const root = document.documentElement;
    const toggle = document.getElementById('themeToggle');
    const themeMeta = document.querySelector('meta[name="theme-color"]');
    const query = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    const stored = () => { try { const v = localStorage.getItem('theme'); return v === 'dark' || v === 'light' ? v : null; } catch (_) { return null; } };
    const apply = (theme) => {
      const dark = theme === 'dark';
      root.setAttribute('data-theme', theme);
      if (toggle) {
        toggle.setAttribute('aria-pressed', String(dark));
        toggle.title = dark ? 'Switch to light mode' : 'Switch to dark mode';
      }
      if (themeMeta) themeMeta.setAttribute('content', dark ? '#000000' : '#ffffff');
    };
    apply(root.getAttribute('data-theme') === 'dark' ? 'dark' : 'light');
    if (toggle) {
      toggle.addEventListener('click', () => {
        const next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
        apply(next);
        try { localStorage.setItem('theme', next); } catch (_) { /* storage blocked: choice lasts for this visit */ }
      });
    }
    if (query) {
      const follow = (e) => { if (!stored()) apply(e.matches ? 'dark' : 'light'); };
      if (query.addEventListener) query.addEventListener('change', follow); else query.addListener(follow);
    }
  }

  function init() {
    initTheme();
    const ids = ['search', 'intro', 'stats', 'statTotal', 'statCats', 'statSelf', 'statOss', 'sidebar', 'catList', 'filters',
      'platformChips', 'priceChips', 'flagChips', 'filterCount',
      'results', 'resultsTitle', 'resultCount', 'sort', 'activeRow', 'notice', 'groups', 'moreWrap', 'moreInfo', 'moreBtn',
      'empty', 'emptyReset', 'error', 'errorList', 'retryBtn', 'footerGrid', 'sourceNote'];
    ids.forEach((id) => { els[id] = document.getElementById(id); });
    readUrl();
    els.search.value = state.q;
    bind();
    start();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
