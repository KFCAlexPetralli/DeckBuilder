import { DeckLibraryClient, includeBackups, requestLibrary } from './library-client.mjs';

const BACKUP_PREFIX = 'moxlocal.riftbound.backup.v1.';
const API = '/api/riftbound';
const CATALOG = 'https://api.riftcodex.com';
const RIFT_IMAGE_PATH = /^\/sanity\/images\/dsfx7636\/game_data_live\/([a-f0-9]{40}-[0-9]{1,5}x[0-9]{1,5}\.(?:png|jpe?g|webp))$/;
const SOURCE_KEY = 'moxlocal.riftbound.use-server';

const ZONES = {
  legend: 'Legend', champion: 'Chosen champion', main: 'Main deck',
  runes: 'Runes', battlefields: 'Battlefields', side: 'Sideboard',
};
const $ = id => document.getElementById(id);
const useServer = $('rift-server-source');
let library;
let decks = [];
let active;
let zone = 'main';
let view = 'List';
let query = '';
let catalogPage = 1;
let searchController;
let catalogLoaded = false;

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  for (const child of children.flat(Infinity)) if (child != null) node.append(child);
  return node;
}
function button(label, action, attrs = {}) {
  const control = el('button', { type: 'button', class: 'button', ...attrs }, label);
  control.addEventListener('click', action);
  return control;
}
function tabValue(key, value) {
  try {
    if (value === undefined) return sessionStorage.getItem(key);
    sessionStorage.setItem(key, value);
  } catch {
    return null;
  }
}
function currentDeck() {
  return decks.find(deck => deck.id === active);
}
function setDecks(next) {
  decks = next;
  const remembered = active ?? tabValue('moxlocal.riftbound.deck.' + library.profile.id);
  active = decks.find(deck => deck.id === remembered)?.id ?? decks[0]?.id;
  render();
}
function save() {
  library.save(decks, active);
}
function update(change) {
  const deck = currentDeck();
  if (!deck) return;
  change(deck);
  save();
  render();
}
function showDialog(title, content) {
  const dialog = $('rift-dialog');
  dialog.replaceChildren(el('div', { class: 'dialog-head' },
    el('h2', { id: 'rift-dialog-title' }, title), button('Close', () => dialog.close())), content);
  if (!dialog.open) dialog.showModal();
}

async function openProfiles(resume = false) {
  $('rift-shell').hidden = true;
  $('rift-start').hidden = false;
  $('rift-create-profile').hidden = true;
  $('rift-start-status').textContent = 'Loading profiles…';
  $('rift-profiles').replaceChildren();
  try {
    const profiles = includeBackups(await requestLibrary('/profiles'), BACKUP_PREFIX);
    const previous = resume && profiles.find(profile => profile.id === tabValue('moxlocal.profile'));
    if (previous) return openProfile(previous);
    $('rift-start-status').textContent = 'Choose a profile.';
    $('rift-create-profile').hidden = false;
    $('rift-profiles').replaceChildren(...profiles.map(profile => button(profile.name, () => openProfile(profile))));
  } catch (error) {
    $('rift-start-status').textContent = error.message;
    $('rift-profiles').append(button('Retry', () => openProfiles(resume)));
  }
}
async function openProfile(profile) {
  $('rift-profiles').replaceChildren();
  $('rift-create-profile').hidden = true;
  $('rift-start-status').textContent = 'Opening your Riftbound decks…';
  try {
    library = new DeckLibraryClient(profile, (message, retry) => {
      $('rift-save').textContent = message;
      $('rift-retry').hidden = !retry;
    }, chooseVersion, setDecks, { prefix: BACKUP_PREFIX, api: API, migrateLegacy: false });
    active = undefined;
    zone = 'main';
    const loaded = await library.load();
    tabValue('moxlocal.profile', profile.id);
    $('rift-profile').textContent = profile.name;
    setDecks(loaded.decks);
    $('rift-start').hidden = true;
    $('rift-shell').hidden = false;
    if (!catalogLoaded) search();
  } catch (error) {
    $('rift-start-status').textContent = error.message;
    $('rift-profiles').append(button('Retry', () => openProfile(profile)), button('Choose another profile', () => openProfiles()));
  }
}
function selectDeck(id) {
  active = id;
  zone = 'main';
  tabValue('moxlocal.riftbound.deck.' + library.profile.id, active);
  library.select(active);
  render();
}
function editName(deck) {
  const input = el('input', { required: '', maxlength: '100' });
  input.value = deck?.name ?? '';
  const form = el('form', { class: 'dialog-form' }, el('label', {}, 'Deck name', input),
    el('button', { class: 'button primary' }, deck ? 'Save name' : 'Create deck'));
  form.addEventListener('submit', event => {
    event.preventDefault();
    const name = input.value.trim();
    if (!name) return;
    if (deck) update(current => { current.name = name; });
    else {
      const created = { id: crypto.randomUUID(), name, format: 'riftbound', notes: '', entries: [] };
      decks.push(created);
      selectDeck(created.id);
      save();
    }
    $('rift-dialog').close();
  });
  showDialog(deck ? 'Rename deck' : 'New Riftbound deck', form);
}
function render() {
  const deck = currentDeck();
  $('rift-decks').replaceChildren(...decks.map(item => button(item.name, () => selectDeck(item.id),
    { class: 'deck-link', 'aria-current': item.id === active ? 'true' : 'false' })));
  $('rift-title').textContent = deck?.name ?? 'Your Riftbound decks';
  const totals = deck ? [
    ['Main + champion', quantity(deck, 'main') + quantity(deck, 'champion')],
    ...['legend', 'runes', 'battlefields', 'side'].map(key => [ZONES[key], quantity(deck, key)]),
  ] : [];
  $('rift-count').replaceChildren(...totals.map(([label, count]) =>
    el('span', { class: 'rift-total' }, el('strong', {}, String(count)), ' ', label)));
  const featured = deck?.entries.find(entry => entry.board === 'legend')?.card ??
    deck?.entries.find(entry => entry.board === 'champion')?.card;
  const art = $('rift-featured');
  const artKey = (useServer.checked ? 'server:' : 'direct:') + (featured?.image ?? '');
  if (art.dataset.card !== artKey) {
    art.dataset.card = artKey;
    const picture = featured && cardImage(featured, 'rift-featured-image');
    art.replaceChildren(...(picture ? [picture] : []));
  }
  for (const id of ['rift-rename', 'rift-delete']) $(id).disabled = !deck;
  $('rift-copy').disabled = !deck?.entries.length;
  $('rift-views').replaceChildren(...(deck ? ['List', 'Visual', 'Notes'].map(name =>
    button(name, () => { view = name; render(); }, { class: 'view-tab', 'aria-pressed': String(view === name) })) : []));
  if (!deck) {
    $('rift-board').replaceChildren(el('div', { class: 'empty-state' },
      el('h2', {}, 'Build a Riftbound deck'), button('Create a deck', () => editName())));
    return;
  }
  if (view === 'Notes') {
    const notes = el('textarea', { class: 'notes-field', 'aria-label': 'Riftbound deck notes' });
    notes.value = deck.notes;
    notes.addEventListener('input', () => { deck.notes = notes.value; save(); });
    $('rift-board').replaceChildren(notes);
    return;
  }
  const zones = el('div', { class: 'zones', 'aria-label': 'Riftbound deck zone' },
    Object.entries(ZONES).map(([key, label]) => button([label, el('span', {}, String(quantity(deck, key)))],
      () => { zone = key; render(); }, { class: 'zone-tab', 'aria-pressed': String(zone === key) })));
  const entries = deck.entries.filter(entry => entry.board === zone).sort((a, b) => a.card.name.localeCompare(b.card.name));
  $('rift-board').replaceChildren(zones, entries.length
    ? el('ul', { class: view === 'Visual' ? 'visual-grid board-list' : 'board-list' },
      entries.map(entry => cardRow(entry)))
    : el('p', { class: 'empty-state muted' }, 'Add cards from search to this zone.'));
}
function quantity(deck, board) {
  return deck.entries.reduce((count, entry) => count + (entry.board === board ? entry.quantity : 0), 0);
}
function cardImage(card, className) {
  try {
    const url = new URL(card.image);
    if (url.protocol === 'https:' && url.host === 'cmsassets.rgpub.io' && !url.username && !url.password) {
      const filename = url.pathname.match(RIFT_IMAGE_PATH)?.[1];
      if (useServer.checked && !filename) return null;
      const src = useServer.checked ? API + '/images/' + filename : url.href;
      const picture = el('img', { src, class: className, loading: 'lazy', alt: card.name });
      picture.addEventListener('error', () => {
        if (className === 'rift-catalog-image') picture.replaceWith(el('span', {}, card.name));
        else picture.remove();
      }, { once: true });
      return picture;
    }
  } catch {
    // Missing artwork still leaves the card available to add.
  }
  return null;
}
function cardDetails(card) {
  return [card.type, ...card.domains, card.energy == null ? null : card.energy + ' energy'].filter(Boolean).join(' · ');
}
function preview(card, entry) {
  const details = el('div', { class: 'preview-text' },
    el('p', {}, cardDetails(card)), el('p', { class: 'text-block' }, card.text));
  if (entry) {
    const target = el('select', { 'aria-label': 'Move Riftbound card to zone' });
    for (const [key, label] of Object.entries(ZONES)) {
      target.append(el('option', { value: key }, label));
    }
    target.value = entry.board;
    details.append(el('div', { class: 'dialog-actions' }, target, button('Move', () => {
      if (target.value === entry.board) return;
      update(deck => {
        const same = deck.entries.find(row => row.board === target.value && row.card.id === entry.card.id);
        if (same) {
          same.quantity += entry.quantity;
          deck.entries = deck.entries.filter(row => row.id !== entry.id);
        } else {
          entry.board = target.value;
        }
      });
      $('rift-dialog').close();
    })));
  }
  showDialog(card.name, el('div', { class: 'preview' },
    el('div', {}, cardImage(card, 'rift-card-image')), details));
}
function cardRow(entry) {
  const name = button(entry.card.name, () => preview(entry.card, entry), { class: 'card-name' });
  const change = delta => update(deck => {
    entry.quantity += delta;
    if (!entry.quantity) deck.entries = deck.entries.filter(item => item.id !== entry.id);
  });
  const actions = el('div', { class: 'row-actions' },
    button('−', () => change(-1), { 'aria-label': 'Remove one ' + entry.card.name }),
    el('span', { class: 'quantity' }, String(entry.quantity)),
    button('+', () => change(1), { 'aria-label': 'Add one ' + entry.card.name }));
  if (view === 'Visual') return el('li', { class: 'visual-card' }, cardImage(entry.card, 'rift-card-image'), name, actions);
  return el('li', { class: 'card-row' },
    el('div', { class: 'row-text' }, name, el('small', {}, cardDetails(entry.card))), actions);
}
function addCard(card) {
  if (!currentDeck()) {
    editName();
    return;
  }
  const automatic = { Legend: 'legend', Rune: 'runes', Battlefield: 'battlefields' };
  const board = $('rift-destination').value || automatic[card.type] || 'main';
  update(deck => {
    const entry = deck.entries.find(item => item.board === board && item.card.id === card.id);
    if (entry) entry.quantity += 1;
    else deck.entries.push({ id: crypto.randomUUID(), board, quantity: 1, card });
  });
  $('rift-search-status').textContent = 'Added ' + card.name + ' to ' + ZONES[board].toLowerCase() + '.';
}

function normalizeCatalogCard(raw) {
  return {
    id: raw.riftbound_id || raw.id,
    name: raw.name,
    type: raw.classification?.type || '',
    domains: raw.classification?.domain || [],
    energy: raw.attributes?.energy ?? null,
    text: raw.text?.plain || '',
    image: raw.media?.image_url || '',
  };
}

async function requestCatalog(page, signal) {
  const throughServer = useServer.checked;
  const params = throughServer
    ? new URLSearchParams({ q: query, page })
    : new URLSearchParams({ page, size: 24 });
  if (query && !throughServer) params.set('fuzzy', query);
  const endpoint = throughServer ? API + '/cards' : CATALOG + (query ? '/cards/name' : '/cards');
  const response = await fetch(endpoint + '?' + params, { signal, headers: { Accept: 'application/json' } });
  if (throughServer && response.status === 401) window.dispatchEvent(new Event('session-expired'));
  const data = await response.json();
  if (!response.ok) throw new Error(data.details || 'Could not load cards.');
  if (throughServer) return data;
  return { cards: data.items.map(normalizeCatalogCard), pages: data.pages };
}

async function search(page = 1) {
  catalogPage = page;
  searchController?.abort();
  const controller = new AbortController();
  searchController = controller;
  $('rift-search-status').textContent = 'Loading Riftbound cards…';
  $('rift-results').replaceChildren();
  $('rift-pages').replaceChildren();
  try {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
    const data = await requestCatalog(page, signal);
    if (controller.signal.aborted) return;
    catalogLoaded = true;
    $('rift-search-status').textContent = data.cards.length ? '' : 'No matching cards.';
    $('rift-results').replaceChildren(el('ul', { class: 'search-list rift-catalog' },
      data.cards.map(card => {
        const art = cardImage(card, 'rift-catalog-image');
        const inspect = button(art ?? el('span', {}, card.name), () => preview(card),
          { class: 'rift-catalog-preview', 'aria-label': 'Preview ' + card.name });
        return el('li', { class: 'search-row rift-catalog-card' },
          inspect,
          el('div', { class: 'rift-catalog-info' },
            el('div', { class: 'row-text' }, button(card.name, () => preview(card), { class: 'card-name' }),
              el('small', {}, cardDetails(card))),
            button('+', () => addCard(card), { class: 'button rift-add-card', 'aria-label': 'Add ' + card.name })));
      })));
    if (page > 1) $('rift-pages').append(button('Previous', () => search(page - 1)));
    if (data.pages > 1) $('rift-pages').append(el('span', {}, 'Page ' + page + ' of ' + data.pages));
    if (page < data.pages) $('rift-pages').append(button('Next', () => search(page + 1)));
  } catch (error) {
    if (!controller.signal.aborted) $('rift-search-status').textContent = error.message;
  }
}
function deckText(deck, includeNotes = false) {
  if (!deck) return 'Deleted or missing';
  return [deck.name, ...Object.entries(ZONES).flatMap(([key, label]) => {
    const entries = deck.entries.filter(entry => entry.board === key);
    return entries.length ? ['', label, ...entries.map(entry => entry.quantity + ' ' + entry.card.name + ' [' + entry.card.id + ']')] : [];
  }), ...(includeNotes && deck.notes ? ['', 'Notes', deck.notes] : [])].join('\n');
}
async function copyDeck() {
  const text = deckText(currentDeck());
  try {
    await navigator.clipboard.writeText(text);
    $('rift-save').textContent = 'Riftbound decklist copied.';
  } catch {
    const output = el('textarea', { readonly: '', 'aria-label': 'Riftbound decklist' });
    output.value = text;
    showDialog('Copy Riftbound decklist', el('div', { class: 'dialog-form' }, output));
    output.select();
  }
}
function chooseVersion(browser, online) {
  const dialog = $('rift-conflict');
  const version = (label, deck) => el('section', {}, el('h3', {}, label),
    deck?.updatedAt ? el('p', {}, new Date(deck.updatedAt).toLocaleString()) : null,
    el('pre', { class: 'text-block' }, deckText(deck, true)));
  return new Promise(resolve => {
    const choose = selected => { dialog.close(); resolve(selected); };
    dialog.replaceChildren(el('h2', { id: 'rift-conflict-title' }, 'Choose a Riftbound deck version'),
      el('div', { class: 'rift-conflict-grid' }, version('Browser', browser), version('Online', online)),
      el('div', { class: 'dialog-actions' }, button('Keep browser version', () => choose('browser')),
        button('Keep online version', () => choose('online'))));
    dialog.showModal();
  });
}

$('rift-destination').replaceChildren(el('option', { value: '' }, 'Automatic'),
  ...Object.entries(ZONES).map(([key, label]) => el('option', { value: key }, label)));
$('rift-create-profile').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  try {
    const profile = await requestLibrary('/profiles', 'POST', { name: form.elements.profile.value });
    form.reset();
    await openProfile(profile);
  } catch (error) {
    $('rift-start-status').textContent = error.message;
  }
});
$('rift-search').addEventListener('submit', event => {
  event.preventDefault();
  query = $('rift-query').value.trim();
  search();
});
$('rift-new').addEventListener('click', () => editName());
$('rift-rename').addEventListener('click', () => editName(currentDeck()));
$('rift-delete').addEventListener('click', () => {
  const deck = currentDeck();
  if (!deck) return;
  showDialog('Delete ' + deck.name + '?', button('Delete deck', () => {
    decks = decks.filter(item => item.id !== deck.id);
    active = decks[0]?.id;
    save();
    render();
    $('rift-dialog').close();
  }, { class: 'button danger' }));
});
$('rift-copy').addEventListener('click', copyDeck);
$('rift-conflict').addEventListener('cancel', event => event.preventDefault());
$('rift-switch').addEventListener('click', () => {
  if (!library.saving && !library.hasUnsavedChanges) openProfiles();
  else $('rift-save').textContent = 'Wait for syncing to finish before switching profiles.';
});
$('rift-retry').addEventListener('click', () => library.refresh());
window.addEventListener('session-expired', () => showDialog('Sign in again',
  el('a', { href: '/login?workspace=riftbound', target: '_blank', rel: 'noopener' }, 'Enter access key')));
window.addEventListener('beforeunload', event => {
  if (library?.hasUnsavedChanges) event.preventDefault();
});
function refresh() {
  if (!document.hidden && !$('rift-shell').hidden && !document.querySelector('dialog[open]')
      && document.activeElement?.tagName !== 'TEXTAREA') library.refresh();
}
window.addEventListener('online', refresh);
window.addEventListener('focus', refresh);
setInterval(refresh, 30_000);
try {
  useServer.checked = localStorage.getItem(SOURCE_KEY) === '1';
} catch {
  // Direct loading is the default when browser storage is unavailable.
}
useServer.addEventListener('change', () => {
  try {
    localStorage.setItem(SOURCE_KEY, useServer.checked ? '1' : '0');
  } catch {
    // The source selection still applies for this visit.
  }
  render();
  search(catalogPage);
});
openProfiles(true);
