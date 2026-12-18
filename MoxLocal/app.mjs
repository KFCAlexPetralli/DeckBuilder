import {
  BOARDS, FORMATS, COLOR_NAMES, newDeck, normalizeCard, addCard, parseList, identifierKey,
  exportList, typeGroup, summarize, sampleHand, normalizeTags,
} from './deck.mjs';
import { DeckLibraryClient, requestLibrary, includeBackups } from './library-client.mjs';

const byId = id => document.getElementById(id);
const dialog = byId('dialog');
const serverScryfall = byId('server-scryfall');
const visualCardSize = byId('visual-card-size');
const visualCardSizePreference = 'moxlocal.visual.card-size';
const thumbnailPreference = 'moxlocal.visual.server-thumbnails';
let library;
let retryLoad;
let state;
let view = 'List';
let board = 'main';
let grouping = 'Type';
let cardSort = 'name';
const combatStats = new Map();
let loadingCombatStats = false;
let tagFilter = '';
let hand = null;
let searchController;
let searchParams;
let submittedQuery;
let advancedSearchForm;
let advancedQuery;
let warmedPreviews = '';
let thumbnailLoads;
let searchThumbnailLoads;
let coverImageLoads;
let previewImageLoads;
let nextScryfallRequest = 0;
let searchCards = [];

function tabSetting(key, value) {
  try {
    if (value === undefined) return sessionStorage.getItem(key);
    sessionStorage.setItem(key, value);
  } catch {
    // The open editor can still keep its own selection in memory.
  }
}

async function openProfiles(resume = false) {
  byId('shell').hidden = true;
  byId('startup').hidden = false;
  byId('profile-picker').hidden = true;
  byId('retry-load').hidden = true;
  byId('choose-another-profile').hidden = true;
  byId('startup-status').textContent = 'Loading profiles…';
  retryLoad = () => openProfiles(resume);
  try {
    const profiles = includeBackups(await requestLibrary('/profiles'));
    const previous = resume && profiles.find(item => item.id === tabSetting('moxlocal.profile'));
    if (previous) {
      await openLibrary(previous);
      return;
    }
    byId('startup-status').textContent = 'Choose a profile.';
    byId('profile-list').replaceChildren(...profiles.map(profile =>
      button(profile.name, () => openLibrary(profile))));
    byId('profile-picker').hidden = false;
  } catch (error) {
    byId('startup-status').textContent = 'Could not load profiles. ' + error.message;
    byId('retry-load').hidden = false;
  }
}

async function openLibrary(profile) {
  byId('profile-picker').hidden = true;
  byId('retry-load').hidden = true;
  byId('choose-another-profile').hidden = true;
  byId('startup-status').textContent = 'Opening your deck library…';
  retryLoad = () => openLibrary(profile);
  try {
    library = new DeckLibraryClient(profile, (message, canRetry = false) => {
      byId('save-status').textContent = message;
      byId('retry-save').hidden = !canRetry;
    }, chooseDeckVersion, decks => {
      state.decks = decks.length ? decks : [newDeck()];
      selectDeck(state.decks.find(deck => deck.id === state.active)?.id ?? state.decks[0].id);
    });
    state = await library.load();
    if (!state.decks.length) state.decks.push(newDeck());
    const previous = tabSetting('moxlocal.deck.' + profile.id);
    state.active = state.decks.find(deck => deck.id === previous)?.id
      ?? state.decks.find(deck => deck.id === state.active)?.id ?? state.decks[0].id;
    tabSetting('moxlocal.profile', profile.id);
    view = 'List';
    board = 'main';
    tagFilter = '';
    hand = null;
    searchController?.abort();
    searchParams = null;
    advancedSearchForm = null;
    byId('query').value = '';
    byId('target').value = 'main';
    byId('search-pagination').hidden = true;
    renderSuggestions();
    byId('switch-profile').textContent = 'Switch profile · ' + profile.name;
    render();
    byId('startup').hidden = true;
    byId('shell').hidden = false;
  } catch (error) {
    byId('startup-status').textContent = 'Could not open the deck library. ' + error.message;
    byId('retry-load').hidden = false;
    byId('choose-another-profile').hidden = false;
  }
}

function currentDeck() {
  return state.decks.find(deck => deck.id === state.active);
}

function save() {
  library.save(state.decks, state.active);
}

function element(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  for (const child of children.flat(Infinity)) {
    if (child != null) node.append(child);
  }
  return node;
}

function button(label, handler, className = 'button', description = '') {
  const node = element('button', { type: 'button', class: className }, label);
  if (description) {
    node.title = description;
    node.setAttribute('aria-label', description);
  }
  node.addEventListener('click', handler);
  return node;
}

function selectOptions(options, value) {
  return options.map(([key, label]) => {
    const option = element('option', { value: key }, label);
    option.selected = key === value;
    return option;
  });
}

function selectDeck(id) {
  state.active = id;
  library.select(id);
  tabSetting('moxlocal.deck.' + library.profile.id, id);
  board = 'main';
  tagFilter = '';
  byId('copy-status').textContent = '';
  hand = null;
  render();
}

function safeUrl(value, domains) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && domains.some(domain => url.hostname === domain || url.hostname.endsWith('.' + domain))) {
      return url.href;
    }
  } catch {
    return null;
  }
  return null;
}

function serverImageKey(url) {
  const source = new URL(url);
  const path = source.pathname + source.search;
  if (source.host !== 'cards.scryfall.io' ||
      !/^\/(small|normal|art_crop)\/(front|back)\/[a-f0-9]\/[a-f0-9]\/[a-f0-9-]{36}\.jpg(?:\?[0-9]{1,16})?$/.test(path)) {
    return null;
  }
  return path.startsWith('/small/') ? path.slice('/small/'.length) : path.slice(1);
}

function image(url, className, alt, signal, observer) {
  const direct = safeUrl(url, ['scryfall.io', 'scryfall.com']);
  const key = serverScryfall.checked && direct ? serverImageKey(direct) : null;
  const src = serverScryfall.checked ? key && '/api/thumbnails/' + key : direct;
  if (!src) return element('div', { class: className + ' image-placeholder' }, alt);
  const picture = element('img', { 'data-thumbnail': src, class: className, alt });
  if (observer) observer.observe(picture);
  else loadThumbnail(picture, signal);
  return picture;
}

function preloadThumbnails(entries) {
  const keys = [...new Set(entries.map(entry => {
    const src = safeUrl(entry.card.images[0]?.small, ['cards.scryfall.io']);
    return src && new URL(src).pathname.startsWith('/small/') ? serverImageKey(src) : null;
  }).filter(Boolean))].slice(0, 24);
  const batch = keys.join('\n');
  if (!batch || batch === warmedPreviews) return;
  warmedPreviews = batch;
  fetch('/api/thumbnails/preload', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(keys),
  }).catch(() => {});
}

function manaSymbols(cost) {
  const symbols = Array.from(cost.matchAll(/\{([^}]+)\}/g), match => match[1]);
  if (!symbols.length) return null;
  return element('span', { class: 'mana', 'aria-label': 'Mana cost ' + symbols.join(', ') },
    symbols.map(symbol => element('span', { class: 'pip pip-' + (symbol.length === 1 ? symbol : ''), 'aria-hidden': 'true' }, symbol)));
}

function colors(symbols, total) {
  if (!total) return [];
  return (symbols.length ? symbols : ['C']).map(symbol =>
    element('span', { class: 'pip pip-' + symbol, title: COLOR_NAMES[symbol], 'aria-label': COLOR_NAMES[symbol] }, symbol));
}

function render() {
  thumbnailLoads?.abort();
  const deck = currentDeck();
  const summary = summarize(deck);
  byId('library-count').textContent = String(state.decks.length);
  byId('library').replaceChildren(...state.decks.map(item => {
    const control = button([
      element('span', { 'aria-hidden': 'true' }, '◇'),
      element('span', {}, element('strong', {}, item.name), element('small', {}, FORMATS[item.format][0])),
    ], () => selectDeck(item.id), 'deck-link');
    if (item.id === deck.id) control.setAttribute('aria-current', 'true');
    return control;
  }));
  byId('deck-name').textContent = deck.name;
  byId('deck-format').textContent = FORMATS[deck.format][0];
  byId('deck-count').textContent = summary.total + (summary.target ? ' / ' + summary.target : '') + ' cards';
  byId('deck-colors').replaceChildren(...colors(summary.colors, summary.total));
  const coverEntry = deck.entries.find(entry => entry.board === 'commander' && entry.card.images[0]?.art)
    ?? deck.entries.find(entry => entry.board === 'main' && entry.card.images[0]?.art);
  const coverArt = safeUrl(coverEntry?.card.images[0]?.art, ['scryfall.io', 'scryfall.com']);
  const cover = byId('cover-art');
  const coverKey = (serverScryfall.checked ? 'server:' : 'direct:') + (coverArt ?? '');
  if (cover.dataset.art !== coverKey) {
    cover.dataset.art = coverKey;
    coverImageLoads?.abort();
    coverImageLoads = new AbortController();
    cover.replaceChildren(...(coverArt ? [image(coverArt, 'cover-picture', '', coverImageLoads.signal)] : []));
  }
  byId('views').replaceChildren(...['List', 'Visual', 'Stats', 'Sample hand', 'Notes'].map(name => {
    const control = button(name, () => {
      view = name;
      render();
      byId('views').querySelector('[aria-pressed="true"]').focus();
    }, 'view-tab');
    control.setAttribute('aria-pressed', String(name === view));
    return control;
  }));
  refreshSearchFilters();
  byId('visual-card-size-control').hidden = view !== 'Visual';
  byId('export').disabled = deck.entries.length === 0;
  byId('copy-main').disabled = !summary.counts.main;
  if (view === 'Notes') {
    const notes = element('textarea', { class: 'notes-field', 'aria-label': 'Deck notes', placeholder: 'Game plan, card swaps, matchup notes…' });
    notes.value = deck.notes;
    notes.addEventListener('input', () => {
      deck.notes = notes.value;
      save();
    });
    byId('deck-pane').replaceChildren(element('h2', { class: 'view-heading' }, 'Deck notes'), notes);
  } else if (view === 'Stats') {
    renderStats(summary);
  } else if (view === 'Sample hand') {
    renderHand(deck);
  } else {
    renderBoard(deck, summary);
  }
}

function updateDeck(change) {
  change(currentDeck());
  hand = null;
  save();
  render();
}

function compareBoardCards(a, b) {
  const byName = () => a.card.name.localeCompare(b.card.name);
  if (cardSort === 'name') return byName();
  const readValue = ({ card }) => {
    const value = card[cardSort] === undefined ? combatStats.get(card.id)?.[cardSort] : card[cardSort];
    if (value == null || value === '') return null;
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : null;
  };
  const left = readValue(a);
  const right = readValue(b);
  if (left === right) return byName();
  if (left === null) return 1;
  if (right === null) return -1;
  return cardSort === 'value' ? left - right : right - left;
}

function sortingByCombatStat() {
  return cardSort === 'power' || cardSort === 'toughness';
}

async function loadCombatStats(entries, status) {
  if (!sortingByCombatStat()) return;
  const ids = new Set(entries.filter(({ card }) => card[cardSort] === undefined && !combatStats.has(card.id))
    .map(({ card }) => card.id));
  if (!ids.size) return;
  status.textContent = 'Loading card stats…';
  if (loadingCombatStats) return;
  loadingCombatStats = true;
  try {
    const rows = [...ids].map(id => ({ identifier: { id } }));
    const { matches } = await resolveList(rows, AbortSignal.timeout(20_000));
    for (const { identifier } of rows) {
      const card = matches.get(identifierKey(identifier));
      combatStats.set(identifier.id, { power: card?.power ?? null, toughness: card?.toughness ?? null });
    }
  } catch {
    const currentStatus = byId('sort-status');
    if (currentStatus && sortingByCombatStat()) currentStatus.textContent = 'Could not load some card stats.';
    return;
  } finally {
    loadingCombatStats = false;
  }
  if (byId('shell').hidden || !['List', 'Visual'].includes(view) || !sortingByCombatStat()) return;
  const focus = document.activeElement?.id === 'board-sort';
  const deck = currentDeck();
  renderBoard(deck, summarize(deck));
  if (focus) byId('board-sort')?.focus();
}

function renderBoard(deck, summary) {
  thumbnailLoads?.abort();
  thumbnailLoads = new AbortController();
  const thumbnails = thumbnailLoader(thumbnailLoads.signal);
  const zones = element('div', { class: 'zones', 'aria-label': 'Deck zone' }, Object.entries(BOARDS).map(([key, name]) => {
    const control = button([name, element('span', {}, String(summary.counts[key]))], () => {
      board = key;
      tagFilter = '';
      renderBoard(deck, summary);
      byId('deck-pane').querySelector('[aria-pressed="true"]').focus();
    }, 'zone-tab');
    control.setAttribute('aria-pressed', String(board === key));
    return control;
  }));
  const groupsSelect = element('select', { 'aria-label': 'Group cards by' },
    selectOptions([['Type', 'Group by type'], ['Mana value', 'Group by mana'], ['None', 'No grouping']], grouping));
  groupsSelect.addEventListener('change', () => {
    grouping = groupsSelect.value;
    renderBoard(deck, summary);
    byId('deck-pane').querySelector('[aria-label="Group cards by"]').focus();
  });
  const sortSelect = element('select', { id: 'board-sort', 'aria-label': 'Sort by' }, selectOptions([
    ['name', 'Alphabetical'], ['value', 'Mana value'], ['power', 'Power'],
    ['toughness', 'Toughness'], ['eur', 'Price (EUR)'],
  ], cardSort));
  sortSelect.addEventListener('change', () => {
    cardSort = sortSelect.value;
    renderBoard(deck, summary);
    byId('board-sort').focus();
  });
  const zoneEntries = deck.entries.filter(entry => entry.board === board);
  const tags = normalizeTags(zoneEntries.flatMap(entry => entry.tags ?? [])).sort((a, b) => a.localeCompare(b));
  if (!tags.some(tag => tag.toLowerCase() === tagFilter)) tagFilter = '';
  const entries = tagFilter
    ? zoneEntries.filter(entry => entry.tags?.some(tag => tag.toLowerCase() === tagFilter))
    : zoneEntries;
  const tagSelect = element('select', { 'aria-label': 'Filter cards by tag' }, selectOptions(
    [['', 'All tags'], ...tags.map(tag => [tag.toLowerCase(), tag])], tagFilter));
  tagSelect.addEventListener('change', () => {
    tagFilter = tagSelect.value;
    renderBoard(deck, summary);
    byId('deck-pane').querySelector('[aria-label="Filter cards by tag"]').focus();
  });
  const pane = byId('deck-pane');
  const sortStatus = element('span', { id: 'sort-status', class: 'muted', role: 'status' });
  pane.replaceChildren(element('div', { class: 'pane-tools' }, zones,
    entries.length ? element('div', { class: 'board-order-controls' }, groupsSelect,
      element('label', { class: 'filter-label' }, 'Sort by', sortSelect),
      tags.length ? tagSelect : null, sortStatus) : null));
  if (!entries.length) {
    const addLabel = 'Find cards for ' + BOARDS[board].toLowerCase();
    pane.append(element('div', { class: 'empty-state' },
      element('div', { class: 'empty-mark', 'aria-hidden': 'true' }, '◇'),
      element('h2', {}, board === 'main' ? 'Build your main deck' : BOARDS[board] + ' is empty'),
      element('p', {}, 'Search Scryfall for cards or import a decklist.'),
      button(addLabel, () => {
        byId('target').value = board;
        byId('query').focus();
      })));
    return;
  }
  const groups = new Map();
  for (const entry of [...entries].sort(compareBoardCards)) {
    const label = grouping === 'Type' ? typeGroup(entry.card) : grouping === 'Mana value' ? String(entry.card.value) : 'All cards';
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(entry);
  }
  const sortedGroups = [...groups].sort(([a], [b]) =>
    grouping === 'Mana value' ? Number(a) - Number(b) : a.localeCompare(b));
  const eager = new Set();
  if (view === 'Visual') {
    const visibleEntries = sortedGroups.flatMap(([, rows]) => rows);
    if (serverScryfall.checked) preloadThumbnails(visibleEntries);
    for (const entry of visibleEntries.slice(0, 12)) eager.add(entry.id);
  }
  for (const [label, rows] of sortedGroups) {
    if (grouping !== 'None') {
      const quantity = rows.reduce((sum, row) => sum + row.quantity, 0);
      const title = grouping === 'Mana value' ? 'Mana value ' + label : label;
      pane.append(element('h3', { class: 'group-title' }, title + ' · ' + quantity));
    }
    pane.append(element('ul', { class: view === 'Visual' ? 'visual-grid board-list' : 'board-list' },
      rows.map(entry => renderEntry(entry, eager.has(entry.id), thumbnails))));
  }
  loadCombatStats(entries, sortStatus);
}

function thumbnailLoader(signal) {
  const observer = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      if (!isIntersecting) continue;
      observer.unobserve(target);
      loadThumbnail(target, signal);
    }
  }, { rootMargin: '250px' });
  signal.addEventListener('abort', () => observer.disconnect(), { once: true });
  return (card, className, eager) => {
    const face = card.images[0];
    return image(face?.small || face?.normal, className, card.name, signal, eager ? null : observer);
  };
}

async function loadThumbnail(picture, signal) {
  let objectUrl;
  try {
    const response = await fetch(picture.dataset.thumbnail, { signal });
    if (!response.ok) throw new Error('Thumbnail unavailable');
    const blob = await response.blob();
    if (signal.aborted) return;
    objectUrl = URL.createObjectURL(blob);
    picture.src = objectUrl;
    await picture.decode();
  } catch {
    if (!signal.aborted) {
      picture.replaceWith(element('div', { class: picture.className + ' image-placeholder' }, picture.alt));
    }
  } finally {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }
}

function renderEntry(entry, eager, thumbnails) {
  const { card, id } = entry;
  const preview = () => showCard(card, entry);
  const editQuantity = (delta, control) => {
    updateDeck(deck => {
      entry.quantity += delta;
      if (entry.quantity === 0) deck.entries = deck.entries.filter(row => row.id !== id);
    });
    const row = document.getElementById('entry-' + id);
    (row?.querySelector('[data-quantity="' + control + '"]') ?? byId('deck-pane').querySelector('button')).focus();
  };
  const less = button('−', () => editQuantity(-1, 'less'), 'button square', 'Remove one ' + card.name);
  less.dataset.quantity = 'less';
  const more = button('+', () => editQuantity(1, 'more'), 'button square', 'Add one ' + card.name);
  more.dataset.quantity = 'more';
  const actions = element('div', { class: 'row-actions' }, less,
    element('span', { class: 'quantity', 'aria-label': 'Quantity' }, String(entry.quantity)), more);
  const name = button(card.name, preview, 'card-name');
  const tags = entry.tags?.length ? element('div', { class: 'card-tags' },
    entry.tags.map(tag => element('span', { class: 'card-tag' }, tag))) : null;
  if (view === 'Visual') {
    const artwork = button(thumbnails(card, 'card-image', eager), preview, 'card-name');
    return element('li', { class: 'visual-card', id: 'entry-' + id }, artwork, name, tags, actions);
  }
  return element('li', { class: 'card-row', id: 'entry-' + id },
    element('div', { class: 'row-text' }, name, element('small', {}, card.type), tags),
    manaSymbols(card.mana), actions);
}

function stat(label, value) {
  return element('div', { class: 'stat' }, element('strong', {}, value), element('span', {}, label));
}

function renderStats(summary) {
  const max = Math.max(1, ...summary.curve);
  const price = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'EUR' }).format(summary.cost);
  byId('deck-pane').replaceChildren(
    element('h2', { class: 'view-heading' }, 'Deck statistics'),
    element('div', { class: 'stats' },
      stat('Deck + commanders', String(summary.total)), stat('Lands', String(summary.lands)),
      stat('Average mana value', summary.average.toFixed(2)),
      stat('EUR estimate', summary.priced ? price : '—')),
    element('p', { class: 'muted' }, summary.priced + ' of ' + summary.total + ' cards priced.'),
    element('h3', { class: 'curve-heading' }, 'Mana curve'),
    element('p', { class: 'muted' }, 'Excludes lands.'),
    element('div', { class: 'curve', 'aria-label': 'Mana curve' }, summary.curve.map((quantity, index) =>
      element('div', { class: 'curve-column', 'aria-label': 'Mana value ' + index + (index === 7 ? ' and up' : '') + ': ' + quantity },
        String(quantity), element('div', { class: 'curve-bar', style: 'height:' + Math.round(quantity / max * 95) + 'px' }),
        String(index) + (index === 7 ? '+' : '')))),
    element('h3', {}, 'Format checks'),
    summary.warnings.length ? element('ul', { class: 'warnings' }, summary.warnings.map(warning => element('li', {}, warning)))
      : element('p', { class: 'muted' }, 'No issues flagged by the basic format checks.'));
}

function renderHand(deck) {
  const pane = byId('deck-pane');
  hand ??= sampleHand(deck);
  pane.replaceChildren(element('div', { class: 'pane-tools' },
    element('h2', { class: 'view-heading' }, 'Sample hand'),
    ...(hand.length ? [button('Draw again', () => {
      hand = sampleHand(deck);
      renderHand(deck);
      pane.querySelector('button').focus();
    })] : [])));
  if (!hand.length) {
    pane.append(element('p', { class: 'empty-state muted' }, 'Add cards to the main deck to draw an opening hand.'));
    return;
  }
  thumbnailLoads?.abort();
  thumbnailLoads = new AbortController();
  const thumbnails = thumbnailLoader(thumbnailLoads.signal);
  pane.append(element('div', { class: 'sample-grid' }, hand.map(card =>
    button([thumbnails(card, 'card-image', true), element('span', {}, card.name)], () => showCard(card), 'card-name'))));
}

async function scryfallRequest(path, options = {}) {
  const throughServer = serverScryfall.checked;
  let endpoint = '/api/' + path;
  if (!throughServer) {
    const original = new URL(endpoint, location.origin);
    const search = original.pathname === '/api/search';
    const params = original.searchParams;
    if (search) {
      params.set('unique', params.get('prints') === '1' ? 'prints' : 'cards');
      params.delete('prints');
    }
    endpoint = 'https://api.scryfall.com/cards/' + (search ? 'search?' + params : 'collection');
    const now = performance.now();
    const start = Math.max(now, nextScryfallRequest);
    nextScryfallRequest = start + 100;
    if (start > now) await new Promise(resolve => setTimeout(resolve, start - now));
    options.signal?.throwIfAborted();
  }
  const headers = new Headers(options.headers);
  headers.set('Accept', 'application/json');
  const response = await fetch(endpoint, { ...options, headers });
  if (throughServer && response.status === 401) window.dispatchEvent(new Event("session-expired"));
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.details || 'Scryfall request failed.'), { status: response.status });
  return data;
}

function renderSuggestions() {
  searchCards = [];
  searchThumbnailLoads?.abort();
  byId('search-status').textContent = 'Try a card name or a Scryfall query.';
  byId('search-results').replaceChildren(element('div', { class: 'suggestions' },
    ['Sol Ring', 't:land c:g', 't:creature mv<=2'].map(query => button(query, () => {
      byId('query').value = query;
      startSearch();
    }))));
}

const SCRYFALL_TAGS = [
  ['mana-rock', 'Mana rock'], ['mana-dork', 'Mana dork'], ['ramp', 'Ramp'],
  ['removal', 'Removal'], ['board-wipe', 'Board wipe'], ['counterspell', 'Counterspell'],
  ['draw', 'Card draw'], ['tutor', 'Tutor'], ['recursion', 'Recursion'],
  ['sacrifice-outlet', 'Sacrifice outlet'], ['graveyard-hate', 'Graveyard hate'],
];

function openAdvancedSearch() {
  const queryInput = byId('query');
  if (advancedSearchForm && queryInput.value === advancedQuery) {
    openDialog('Advanced card search', advancedSearchForm);
    return;
  }
  advancedQuery = queryInput.value;
  const field = (name, type = 'text') => element('input', { name, type });
  const name = field('name');
  const type = field('type');
  const rules = field('rules');
  const set = field('set');
  const min = element('input', { type: 'number', min: '0', step: '1' });
  const max = element('input', { type: 'number', min: '0', step: '1' });
  const rarity = element('select', {}, selectOptions([
    ['', 'Any rarity'], ['common', 'Common'], ['uncommon', 'Uncommon'],
    ['rare', 'Rare'], ['mythic', 'Mythic'], ['special', 'Special'], ['bonus', 'Bonus'],
  ], ''));
  const extra = field('syntax');
  extra.value = advancedQuery;
  const tagPicker = element('select', {}, selectOptions([['', 'Choose a tag'], ...SCRYFALL_TAGS], ''));
  const selected = new Map();
  const chips = element('div', { class: 'dialog-actions' });
  const error = element('p', { class: 'dialog-error', role: 'status' });
  tagPicker.addEventListener('change', () => {
    const tag = tagPicker.value;
    const label = tagPicker.selectedOptions[0].textContent;
    tagPicker.value = '';
    if (!tag || selected.has(tag)) return;
    const chip = button(label + ' ×', () => {
      selected.delete(tag);
      chip.remove();
      tagPicker.focus();
    }, 'button', 'Remove tag ' + label);
    selected.set(tag, chip);
    chips.append(chip);
  });
  const label = (text, control) => element('label', {}, text, control);
  const identity = element('select', {}, selectOptions([
    ['', 'Any identity'], ['c', 'Colorless'], ...[...'WUBRG'].map(color => [color.toLowerCase(), COLOR_NAMES[color]]),
  ], ''));
  const form = element('form', { class: 'dialog-form' },
    element('div', { class: 'advanced-fields' },
      label('Card name', name), label('Type or subtype', type),
      label('Rules text', rules), label('Set code', set),
      label('Minimum mana value', min), label('Maximum mana value', max),
      label('Rarity', rarity), label('Color identity within', identity), label('Add Scryfall tag', tagPicker)),
    chips, label('Additional Scryfall syntax', extra), error,
    element('button', { type: 'submit', class: 'button primary' }, 'Search cards'));
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (min.value !== '' && max.value !== '' && min.valueAsNumber > max.valueAsNumber) {
      error.textContent = 'Maximum mana value must be at least the minimum.';
      return;
    }
    const parts = [];
    for (const [operator, input] of [['name', name], ['type', type], ['oracle', rules], ['set', set]]) {
      const value = input.value.replaceAll('"', '').trim();
      if (value) parts.push(operator + ':"' + value + '"');
    }
    if (min.value !== '') parts.push('mv>=' + min.value);
    if (max.value !== '') parts.push('mv<=' + max.value);
    if (rarity.value) parts.push('rarity:' + rarity.value);
    if (identity.value) parts.push(identity.value === 'c' ? 'id:c' : 'id<=' + identity.value);
    for (const tag of selected.keys()) parts.push('otag:' + tag);
    if (extra.value.trim()) parts.push('(' + extra.value.trim() + ')');
    const query = parts.join(' ');
    if (!query || query.length > queryInput.maxLength) {
      error.textContent = query ? 'Shorten your search to 550 characters.' : 'Enter at least one search condition.';
      return;
    }
    advancedQuery = queryInput.value = query;
    dialog.close();
    startSearch();
  });
  advancedSearchForm = form;
  openDialog('Advanced card search', form);
}

function startSearch() {
  const query = byId('query').value.trim();
  if (!query) {
    searchController?.abort();
    searchParams = null;
    byId('search-pagination').hidden = true;
    renderSuggestions();
    return;
  }
  submittedQuery = query;
  searchParams = { q: filteredSearchQuery() };
  search(1);
}

function filteredSearchQuery() {
  const deck = currentDeck();
  const filters = [];
  if (byId('format-filter').checked && deck.format !== 'casual') {
    filters.push('legal:' + deck.format);
  }
  const commanders = deck.entries.filter(entry => entry.board === 'commander');
  const identity = new Set(commanders.flatMap(entry => entry.card.identity));
  const colors = [...'WUBRG'].filter(color => identity.has(color));
  const checkbox = byId('commander-filter');
  checkbox.disabled = !commanders.length;
  byId('commander-filter-label').textContent = commanders.length
    ? 'Commander identity · ' + (colors.join('') || 'Colorless')
    : 'Commander identity · No commander';
  if (commanders.length && checkbox.checked) {
    filters.push(colors.length ? 'id<=' + colors.join('').toLowerCase() : 'id:c');
  }
  return filters.length ? ['(' + submittedQuery + ')', ...filters].join(' ') : submittedQuery;
}

function refreshSearchFilters() {
  const q = filteredSearchQuery();
  if (searchParams && q !== searchParams.q) {
    searchParams = { q };
    search(1);
  }
}

async function search(page) {
  searchController?.abort();
  const controller = new AbortController();
  searchController = controller;
  const status = byId('search-status');
  const results = byId('search-results');
  const pagination = byId('search-pagination');
  status.textContent = 'Searching Scryfall…';
  searchCards = [];
  searchThumbnailLoads?.abort();
  results.replaceChildren();
  pagination.hidden = true;
  try {
    const data = await scryfallRequest('search?' + new URLSearchParams({ ...searchParams, page }), { signal: controller.signal });
    if (controller.signal.aborted) return;
    status.textContent = new Intl.NumberFormat().format(data.total_cards ?? data.data.length) + ' matches';
    searchCards = data.data.map(normalizeCard);
    renderSearchCards();
    results.scrollTop = 0;
    if (page > 1 || data.has_more) {
      const previous = button('Previous', () => search(page - 1));
      const next = button('Next', () => search(page + 1));
      previous.disabled = page <= 1;
      next.disabled = !data.has_more;
      pagination.replaceChildren(previous, element('span', {}, 'Page ' + page), next);
      pagination.hidden = false;
    }
  } catch (error) {
    if (controller.signal.aborted) return;
    status.textContent = error.status === 404 ? 'No cards match this query.' : error.message;
  }
}

function renderSearchCards() {
  searchThumbnailLoads?.abort();
  searchThumbnailLoads = new AbortController();
  const thumbnails = thumbnailLoader(searchThumbnailLoads.signal);
  const status = byId('search-status');
  byId('search-results').replaceChildren(element('ul', { class: 'search-list' }, searchCards.map(card => {
    const add = button('+', () => {
      const target = byId('target').value;
      updateDeck(deck => addCard(deck, target, card));
      status.textContent = 'Added ' + card.name + ' to ' + BOARDS[target].toLowerCase() + '.';
    }, 'button square', 'Add ' + card.name);
    return element('li', { class: 'search-row' },
      thumbnails(card, 'search-thumb'),
      element('div', { class: 'row-text' }, button(card.name, () => showCard(card), 'card-name'),
        element('small', {}, card.type)), add);
  })));
}


function compareDecks(browser, online) {
  const rows = [];
  for (const [label, field] of [['Name', 'name'], ['Format', 'format'], ['Notes', 'notes'], ['Moxfield link', 'moxfieldUrl']]) {
    if (browser?.[field] !== online?.[field]) {
      rows.push([label, browser?.[field] || '—', online?.[field] || '—']);
    }
  }
  const cardCounts = deck => {
    const cards = new Map();
    for (const { card, board, quantity, tags } of deck?.entries ?? []) {
      const key = JSON.stringify([card.id, board]);
      const printing = [card.set?.toUpperCase(), card.number].filter(Boolean).join(' ');
      const label = [card.name, printing, BOARDS[board]].filter(Boolean).join(' · ');
      const previous = cards.get(key);
      cards.set(key, { label, quantity: (previous?.quantity ?? 0) + quantity,
        tags: normalizeTags([...(previous?.tags ?? []), ...(tags ?? [])]).sort() });
    }
    return cards;
  };
  const localCards = cardCounts(browser);
  const serverCards = cardCounts(online);
  for (const key of new Set([...localCards.keys(), ...serverCards.keys()])) {
    const local = localCards.get(key);
    const server = serverCards.get(key);
    if (local?.quantity !== server?.quantity) {
      rows.push([local?.label ?? server.label, String(local?.quantity ?? 0), String(server?.quantity ?? 0)]);
    }
    const localTags = local?.tags.join(', ') ?? '';
    const serverTags = server?.tags.join(', ') ?? '';
    if (localTags !== serverTags) {
      rows.push([(local?.label ?? server.label) + ' tags', localTags || '—', serverTags || '—']);
    }
  }
  return rows;
}

function chooseDeckVersion(browser, online) {
  const prompt = byId('deck-conflict');
  const timestamp = deck => {
    if (!deck) return 'Deleted or missing';
    const date = new Date(deck.updatedAt);
    return Number.isFinite(date.getTime()) ? date.toLocaleString() : 'Save time unavailable';
  };
  const rows = compareDecks(browser, online);
  const table = element('table', { class: 'deck-comparison' },
    element('thead', {}, element('tr', {},
      element('th', { scope: 'col' }, 'Difference'),
      element('th', { scope: 'col' }, 'Browser'),
      element('th', { scope: 'col' }, 'Online'))),
    element('tbody', {},
      [['Last edited', timestamp(browser), timestamp(online)], ...rows].map(([label, local, server]) =>
        element('tr', {}, element('th', { scope: 'row' }, label),
          element('td', {}, local), element('td', {}, server)))));
  return new Promise(resolve => {
    const choose = version => {
      prompt.close();
      resolve(version);
    };
    prompt.replaceChildren(
      element('h2', { id: 'deck-conflict-title' }, 'Choose a version of ' + (browser ?? online).name),
      element('p', {}, 'This deck has conflicting changes. Your choice will be saved in both places.'),
      table,
      rows.length ? null : element('p', {}, 'Card details or deck ordering differ.'),
      element('div', { class: 'dialog-actions' },
        button(browser ? 'Keep browser version' : 'Keep browser deletion', () => choose('browser')),
        button(online ? 'Keep online version' : 'Keep online deletion', () => choose('online'))));
    prompt.showModal();
  });
}

function openDialog(title, content) {
  const body = byId('dialog-body');
  body.replaceChildren(
    element('div', { class: 'dialog-head' }, element('h2', { id: 'dialog-title' }, title),
      button('×', () => dialog.close(), 'button square', 'Close dialog')),
    content);
  if (!dialog.open) dialog.showModal();
}

function showCard(card, entry) {
  function previewFace(face) {
    previewImageLoads?.abort();
    previewImageLoads = new AbortController();
    const images = card.images[face];
    const alt = face ? card.name + ' face ' + (face + 1) : card.name;
    return image(images?.normal || images?.small, 'card-image', alt, previewImageLoads.signal);
  }
  const art = previewFace(0);
  const artColumn = element('div', {}, art);
  if (card.images.length > 1) {
    let face = 0;
    artColumn.append(button('Flip card', () => {
      face = (face + 1) % card.images.length;
      artColumn.firstChild.replaceWith(previewFace(face));
    }));
  }
  const url = safeUrl(card.url, ['scryfall.com']);
  const details = element('div', { class: 'preview-text' },
    element('p', {}, manaSymbols(card.mana)),
    element('p', {}, card.type),
    element('p', { class: 'text-block' }, card.text),
    element('p', { class: 'muted' }, card.setName ?? '', card.number ? ' · ' + card.number : '', card.eur ? ' · €' + card.eur : ''),
    url ? element('p', {}, element('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, 'View on Scryfall ↗')) : null);
  if (entry) {
    const destination = element('select', { 'aria-label': 'Move card to zone' }, selectOptions(Object.entries(BOARDS), entry.board));
    const move = button('Move', () => {
      if (destination.value === entry.board) return;
      updateDeck(deck => {
        deck.entries = deck.entries.filter(row => row.id !== entry.id);
        addCard(deck, destination.value, card, entry.quantity, entry.tags);
      });
      dialog.close();
    });
    details.append(element('div', { class: 'dialog-actions' }, destination, move,
      button('Remove all copies', () => {
        updateDeck(deck => { deck.entries = deck.entries.filter(row => row.id !== entry.id); });
        dialog.close();
      }, 'button danger')));
    details.append(editCardTags(entry));
    if (card.printsQuery) {
      const choices = element('div', { class: 'print-options' });
      details.append(button('Change printing', function () {
        this.disabled = true;
        showPrintings(entry, choices, 1);
      }), choices);
    }
  } else {
    details.append(button('Add to ' + BOARDS[byId('target').value].toLowerCase(), () => {
      updateDeck(deck => addCard(deck, byId('target').value, card));
      dialog.close();
    }, 'button primary'));
  }
  openDialog(card.name, element('div', { class: 'preview' }, artColumn, details));
}

function editCardTags(entry) {
  const input = element('input', { type: 'text', placeholder: 'Ramp, removal' });
  input.value = (entry.tags ?? []).join(', ');
  const status = element('p', { class: 'muted', role: 'status' });
  const form = element('form', { class: 'dialog-form card-tag-editor' },
    element('label', {}, 'Card tags (comma-separated)', input),
    element('div', { class: 'dialog-actions' },
      element('button', { type: 'submit', class: 'button' }, 'Save tags')), status);
  form.addEventListener('submit', event => {
    event.preventDefault();
    const tags = normalizeTags(input.value.split(','));
    if (tags.some(tag => [...tag].length > 40)) {
      status.textContent = 'Each tag can be up to 40 characters.';
      return;
    }
    if (JSON.stringify(tags) !== JSON.stringify(entry.tags ?? [])) {
      updateDeck(() => {
        if (tags.length) entry.tags = tags;
        else delete entry.tags;
      });
    }
    input.value = tags.join(', ');
    status.textContent = 'Tags updated.';
  });
  return form;
}

async function showPrintings(entry, choices, page) {
  choices.textContent = 'Loading printings…';
  try {
    const data = await scryfallRequest('search?' + new URLSearchParams({ q: entry.card.printsQuery, prints: '1', page }));
    const options = data.data.map(normalizeCard);
    const picker = element('select', { 'aria-label': 'Choose a printing' }, selectOptions(
      [['', 'Choose a printing'], ...options.map(card => [card.id, card.setName + ' · #' + card.number])], ''));
    const use = button('Use printing', () => {
      const printing = options.find(card => card.id === picker.value);
      if (!printing || printing.id === entry.card.id) return;
      updateDeck(deck => {
        deck.entries = deck.entries.filter(row => row.id !== entry.id);
        addCard(deck, entry.board, printing, entry.quantity, entry.tags);
      });
      dialog.close();
    }, 'button primary');
    use.disabled = true;
    picker.addEventListener('change', () => { use.disabled = !picker.value || picker.value === entry.card.id; });
    choices.replaceChildren(picker, use);
    if (page > 1) choices.append(button('Previous printings', () => showPrintings(entry, choices, page - 1)));
    if (data.has_more) choices.append(button('More printings', () => showPrintings(entry, choices, page + 1)));
  } catch (error) {
    choices.replaceChildren(element('p', { class: 'dialog-error' }, error.message),
      button('Retry printings', () => showPrintings(entry, choices, page)));
  }
}

function deckSettings(deck) {
  const name = element('input', { required: '', maxlength: '100', autofocus: '' });
  name.value = deck?.name ?? '';
  const format = element('select', {}, selectOptions(Object.entries(FORMATS).map(([key, [label]]) => [key, label]),
    deck?.format ?? 'commander'));
  const form = element('form', { class: 'dialog-form' },
    element('label', {}, 'Deck name', name), element('label', {}, 'Format', format));
  const actions = element('div', { class: 'dialog-actions' },
    element('button', { type: 'submit', class: 'button primary' }, deck ? 'Save settings' : 'Create deck'));
  if (deck) {
    actions.append(button('Duplicate', () => {
      const copy = newDeck((deck.name + ' copy').slice(0, 100), deck.format);
      copy.entries = structuredClone(deck.entries).map(entry => ({ ...entry, id: crypto.randomUUID() }));
      copy.notes = deck.notes;
      if (deck.moxfieldUrl) copy.moxfieldUrl = deck.moxfieldUrl;
      state.decks.push(copy);
      selectDeck(copy.id);
      save();
      dialog.close();
    }), button('Delete deck', () => {
      openDialog('Delete ' + deck.name + '?', element('div', { class: 'dialog-form' },
        element('p', {}, 'This permanently removes the deck from this profile.'),
        element('div', { class: 'dialog-actions' }, button('Cancel', () => deckSettings(deck)),
          button('Delete deck', () => {
            state.decks = state.decks.filter(item => item.id !== deck.id);
            if (!state.decks.length) state.decks.push(newDeck());
            selectDeck(state.decks[0].id);
            save();
            dialog.close();
          }, 'button danger'))));
    }, 'button danger'));
  }
  form.append(actions);
  form.addEventListener('submit', event => {
    event.preventDefault();
    const nameValue = name.value.trim();
    if (!nameValue) {
      name.setCustomValidity('Enter a deck name.');
      name.reportValidity();
      return;
    }
    if (deck) {
      updateDeck(item => { item.name = nameValue; item.format = format.value; });
    } else {
      const created = newDeck(nameValue, format.value);
      state.decks.push(created);
      view = 'List';
      selectDeck(created.id);
      save();
    }
    dialog.close();
  });
  name.addEventListener('input', () => name.setCustomValidity(''));
  openDialog(deck ? 'Deck settings' : 'New deck', form);
}

function canonicalName(name) {
  return name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[‘’]/g, "'")
    .replace(/\s*\/\/\s*/g, ' // ').trim().toLowerCase();
}

async function resolveList(rows, signal) {
  const identifiers = new Map(rows.map(row => [identifierKey(row.identifier), row.identifier]));
  const keys = [...identifiers.keys()];
  const matches = new Map();
  for (let index = 0; index < keys.length; index += 75) {
    const chunk = keys.slice(index, index + 75);
    const { data } = await scryfallRequest('collection', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
      body: JSON.stringify({ identifiers: chunk.map(key => identifiers.get(key)) }),
    });
    const prints = new Map();
    const names = new Map();
    for (const raw of data) {
      const card = normalizeCard(raw);
      if (card.set && card.number) prints.set(identifierKey({ set: card.set, collector_number: card.number }), card);
      if (card.id) prints.set(identifierKey({ id: card.id }), card);
      const aliases = [raw.name, raw.flavor_name, raw.printed_name, ...(raw.card_faces ?? []).map(face => face.name)];
      for (const alias of aliases.filter(Boolean)) names.set(canonicalName(alias), card);
    }
    for (const key of chunk) {
      const identifier = identifiers.get(key);
      const card = identifier.name ? names.get(canonicalName(identifier.name)) : prints.get(key);
      if (card) matches.set(key, card);
    }
  }
  return { matches, missing: rows.filter(row => !matches.has(identifierKey(row.identifier))) };
}

function moxfieldDeckLink(value) {
  try {
    const url = new URL(value);
    const path = url.pathname.match(/^\/decks\/([A-Za-z0-9_-]{22})\/?$/);
    if (url.protocol === 'https:' && ['moxfield.com', 'www.moxfield.com'].includes(url.host)
        && !url.username && !url.password && path) {
      return { id: path[1], url: 'https://moxfield.com/decks/' + path[1] };
    }
  } catch {
    // The form shows the required link format.
  }
  return null;
}

function synchronizeEntries(deck, rows, matches) {
  const key = (zone, cardId) => JSON.stringify([zone, cardId]);
  const oldEntries = new Map(deck.entries.map(entry => [key(entry.board, entry.card.id), entry]));
  const entries = new Map();
  for (const row of rows) {
    const card = matches.get(identifierKey(row.identifier));
    const id = key(row.board, card.id);
    const existing = entries.get(id);
    if (existing) {
      existing.quantity += row.quantity;
      if (!Number.isSafeInteger(existing.quantity)) throw new Error('The deck has an invalid card quantity.');
      continue;
    }
    const previous = oldEntries.get(id);
    entries.set(id, {
      id: previous?.id ?? crypto.randomUUID(), board: row.board, card, quantity: row.quantity,
      ...(previous?.tags?.length ? { tags: previous.tags } : {}),
    });
  }
  return [...entries.values()];
}

function showMoxfield() {
  const deck = currentDeck();
  const input = element('input', { type: 'url', placeholder: 'https://moxfield.com/decks/…', maxlength: '300' });
  input.value = deck.moxfieldUrl ?? '';
  const status = element('p', { class: 'text-block', role: 'status' });
  const readLink = (required = false) => {
    const value = input.value.trim();
    const link = moxfieldDeckLink(value);
    if (!link && (value || required)) throw new Error('Enter a Moxfield deck link beginning with https://moxfield.com/decks/.');
    return link;
  };
  const saveLink = link => {
    if (deck.moxfieldUrl === link?.url) return;
    if (link) deck.moxfieldUrl = link.url;
    else delete deck.moxfieldUrl;
    save();
  };
  const saveButton = button('Save link', () => {
    try {
      const link = readLink();
      saveLink(link);
      status.textContent = link ? 'Moxfield link saved.' : 'Moxfield link removed.';
    } catch (error) {
      status.textContent = error.message;
    }
  });
  const syncButton = element('button', { type: 'submit', class: 'button primary' }, 'Synchronize');
  const form = element('form', { class: 'dialog-form' },
    element('label', {}, 'Moxfield deck link', input),
    element('p', {}, 'Synchronize updates this deck’s name and card list from Moxfield.'),
    element('div', { class: 'dialog-actions' }, saveButton, syncButton), status);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    let controller;
    const cancel = () => controller?.abort();
    try {
      const link = readLink(true);
      saveLink(link);
      controller = new AbortController();
      dialog.addEventListener('close', cancel, { once: true });
      input.disabled = saveButton.disabled = syncButton.disabled = true;
      status.textContent = 'Reading the Moxfield deck…';
      const response = await fetch('/api/moxfield/' + link.id, {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]),
      });
      if (response.status === 401) window.dispatchEvent(new Event('session-expired'));
      const { name, rows, details } = await response.json();
      if (!response.ok) throw new Error(details || 'Could not read the Moxfield deck.');
      if (typeof name !== 'string' || !name.trim()) {
        throw new Error('Moxfield did not return a deck name.');
      }
      status.textContent = 'Matching card printings…';
      const { matches, missing } = await resolveList(rows, controller.signal);
      if (!form.isConnected || !dialog.open || currentDeck() !== deck || controller.signal.aborted) return;
      if (missing.length) {
        const examples = [...new Set(missing.map(row => row.name))].slice(0, 8).join(', ');
        throw new Error('Could not match ' + missing.length + ' card entries. First unmatched cards: ' + examples);
      }
      const entries = synchronizeEntries(deck, rows, matches);
      updateDeck(item => {
        item.name = name.trim();
        item.entries = entries;
      });
      status.textContent = 'Synchronized ' + entries.reduce((count, row) => count + row.quantity, 0) + ' cards from Moxfield.';
    } catch (error) {
      if (!controller?.signal.aborted) status.textContent = error.message;
    } finally {
      dialog.removeEventListener('close', cancel);
      input.disabled = saveButton.disabled = syncButton.disabled = false;
    }
  });
  openDialog('Moxfield synchronization', form);
}

function showImport() {
  const list = element('textarea', { required: '', maxlength: '90000', spellcheck: 'false', autofocus: '',
    placeholder: 'Commander\n1 Giada, Font of Hope\n\nDeck\n1 Sol Ring\n24 Plains' });
  const mode = element('select', {}, selectOptions([['merge', 'Add to current deck'], ['replace', 'Replace current decklist']], 'merge'));
  const status = element('p', { class: 'dialog-error', role: 'status' });
  const submit = element('button', { type: 'submit', class: 'button primary' }, 'Import cards');
  const form = element('form', { class: 'dialog-form' },
    element('p', { class: 'muted' }, 'Paste a Moxfield, Arena, or plain-text list. Include quantities and optional section headers.'),
    element('label', {}, 'Decklist', list), element('label', {}, 'Import mode', mode), status, submit);
  const deck = currentDeck();
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const { rows, errors } = parseList(list.value);
    if (errors.length || !rows.length) {
      status.textContent = errors.length ? 'Check these lines:\n' + errors.join('\n') : 'Enter at least one card.';
      return;
    }
    const importMode = mode.value;
    submit.disabled = list.disabled = mode.disabled = true;
    status.textContent = 'Looking up ' + rows.length + ' decklist lines…';
    try {
      const { matches, missing } = await resolveList(rows);
      if (!form.isConnected || !dialog.open || currentDeck() !== deck) return;
      if (missing.length) {
        status.textContent = 'Could not match these cards. Correct the entries and retry:\n' + missing.map(row =>
          row.name + (row.identifier.set ? ' (' + row.identifier.set.toUpperCase() + ') ' + row.identifier.collector_number : '')).join('\n');
        return;
      }
      updateDeck(item => {
        if (importMode === 'replace') item.entries = [];
        for (const row of rows) addCard(item, row.board, matches.get(identifierKey(row.identifier)), row.quantity);
      });
      dialog.close();
    } catch (error) {
      status.textContent = error.message;
    } finally {
      submit.disabled = list.disabled = mode.disabled = false;
    }
  });
  openDialog('Import decklist', form);
}

async function copyMainDeck() {
  try {
    await navigator.clipboard.writeText(exportList(currentDeck(), 'main'));
    byId('copy-status').textContent = 'Main deck copied.';
  } catch {
    showExport('main');
    const output = byId('dialog').querySelector('textarea');
    output.focus();
    output.select();
    byId('export-status').textContent = 'Use Ctrl+C or Command+C to copy the selected list.';
  }
}

function showExport(onlyBoard) {
  const deck = currentDeck();
  const text = exportList(deck, onlyBoard);
  const output = element('textarea', { readonly: '', 'aria-label': 'Exported decklist' });
  output.value = text;
  const status = element('p', { id: 'export-status', class: 'muted', role: 'status' });
  openDialog(onlyBoard ? 'Copy main deck' : 'Export decklist', element('div', { class: 'dialog-form' }, output,
    element('div', { class: 'dialog-actions' }, button('Copy', async () => {
      try {
        await navigator.clipboard.writeText(text);
        status.textContent = 'Decklist copied.';
      } catch {
        output.select();
        status.textContent = 'Text selected. Use Ctrl+C or Command+C to copy.';
      }
    }, 'button primary'), button('Download .txt', () => {
      const url = URL.createObjectURL(new Blob([text + '\n'], { type: 'text/plain;charset=utf-8' }));
      const filename = deck.name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/, '') || 'decklist';
      element('a', { href: url, download: filename + '.txt' }).click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    })), status));
}

byId('target').replaceChildren(...selectOptions(Object.entries(BOARDS), 'main'));
byId('search-form').addEventListener('submit', event => {
  event.preventDefault();
  startSearch();
});
byId('format-filter').addEventListener('change', refreshSearchFilters);
byId('commander-filter').addEventListener('change', refreshSearchFilters);
byId('advanced-search').addEventListener('click', openAdvancedSearch);
byId('new-deck').addEventListener('click', () => deckSettings());
byId('settings').addEventListener('click', () => deckSettings(currentDeck()));
byId('import').addEventListener('click', showImport);
byId('moxfield').addEventListener('click', showMoxfield);
byId('export').addEventListener('click', () => showExport());
byId('copy-main').addEventListener('click', copyMainDeck);
byId('profile-form').addEventListener('submit', async event => {
  event.preventDefault();
  const input = byId('profile-name');
  const submit = event.currentTarget.querySelector('button');
  const name = input.value.trim();
  if (!name) return;
  submit.disabled = true;
  try {
    const profile = await requestLibrary('/profiles', 'POST', { name });
    input.value = '';
    await openLibrary(profile);
  } catch (error) {
    byId('startup-status').textContent = error.message;
  } finally {
    submit.disabled = false;
  }
});
byId('switch-profile').addEventListener('click', () => {
  if (library.saving || library.hasUnsavedChanges) {
    if (library.saving) byId('save-status').textContent = 'Saving changes. Try switching again in a moment.';
    return;
  }
  openProfiles();
});
byId('retry-load').addEventListener('click', () => retryLoad());
byId('choose-another-profile').addEventListener('click', () => openProfiles());
byId('retry-save').addEventListener('click', () => library.refresh());
function refreshOpenProfile() {
  if (!library || byId('shell').hidden || document.hidden || document.querySelector('dialog[open]')) return;
  if (document.activeElement?.matches('textarea, input:not([type="checkbox"])')) return;
  library.refresh();
}
window.addEventListener('online', refreshOpenProfile);
window.addEventListener('focus', refreshOpenProfile);
document.addEventListener('visibilitychange', refreshOpenProfile);
setInterval(refreshOpenProfile, 30_000);
window.addEventListener('beforeunload', event => {
  if (library?.hasUnsavedChanges) event.preventDefault();
});
dialog.addEventListener('close', () => previewImageLoads?.abort());
byId('deck-conflict').addEventListener('cancel', event => event.preventDefault());
window.addEventListener('session-expired', () => {
  const prompt = byId('expired');
  if (!prompt.open) prompt.showModal();
});
try {
  serverScryfall.checked = localStorage.getItem(thumbnailPreference) === '1';
} catch {
  // Use direct loading when browser storage is unavailable.
}
serverScryfall.addEventListener('change', () => {
  try {
    localStorage.setItem(thumbnailPreference, serverScryfall.checked ? '1' : '0');
  } catch {
    // The new setting still applies to the current page.
  }
  warmedPreviews = '';
  render();
  if (searchCards.length) renderSearchCards();
});
function updateVisualCardSize() {
  byId('deck-pane').style.setProperty('--visual-card-size', visualCardSize.value + 'px');
}

try {
  const stored = Number(localStorage.getItem(visualCardSizePreference));
  if (stored >= Number(visualCardSize.min) && stored <= Number(visualCardSize.max)) {
    visualCardSize.value = String(stored);
  }
} catch {
  // Use the default card size when browser storage is unavailable.
}
updateVisualCardSize();
visualCardSize.addEventListener('input', updateVisualCardSize);
visualCardSize.addEventListener('change', () => {
  try {
    localStorage.setItem(visualCardSizePreference, visualCardSize.value);
  } catch {
    // The current view still uses the chosen size.
  }
});
openProfiles(true);
