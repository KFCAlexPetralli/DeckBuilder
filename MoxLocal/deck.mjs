export const BOARDS = {
  commander: 'Commander', main: 'Main deck', side: 'Sideboard', maybe: 'Maybeboard',
};

export const FORMATS = {
  commander: ['Commander', 100], modern: ['Modern', 60], standard: ['Standard', 60],
  pioneer: ['Pioneer', 60], pauper: ['Pauper', 60], legacy: ['Legacy', 60],
  vintage: ['Vintage', 60], premodern: ['Premodern', 60], brawl: ['Brawl', 100],
  standardbrawl: ['Standard Brawl', 60], historic: ['Historic', 60], casual: ['Casual', null],
};

export const COLOR_NAMES = { W: 'White', U: 'Blue', B: 'Black', R: 'Red', G: 'Green', C: 'Colorless' };

export function newDeck(name = 'Untitled deck', format = 'commander') {
  return { id: crypto.randomUUID(), name, format, notes: '', entries: [] };
}

export function normalizeCard(card) {
  const faces = card.card_faces ?? [];
  const images = card.image_uris ? [card.image_uris] : faces.map(face => face.image_uris).filter(Boolean);
  return {
    id: card.id, oracleId: card.oracle_id || card.id, name: card.name,
    type: card.type_line ?? faces.map(face => face.type_line).join(' // '),
    mana: card.mana_cost ?? faces.map(face => face.mana_cost ?? '').join(' // '),
    value: card.cmc ?? 0,
    power: card.power ?? faces[0]?.power ?? null,
    toughness: card.toughness ?? faces[0]?.toughness ?? null,
    identity: card.color_identity ?? [],
    text: card.oracle_text ?? faces.map(face => face.oracle_text ?? '').join('\n\n'),
    images: images.map(image => ({ small: image.small, normal: image.normal, art: image.art_crop })),
    set: card.set, setName: card.set_name, number: card.collector_number,
    eur: card.prices?.eur, legalities: card.legalities ?? {}, url: card.scryfall_uri,
    printsQuery: card.prints_search_uri ? new URL(card.prints_search_uri).searchParams.get('q') : null,
  };
}

export function normalizeTags(tags) {
  const unique = new Map();
  for (const raw of tags) {
    const tag = raw.trim().replace(/\s+/g, ' ');
    if (tag && !unique.has(tag.toLowerCase())) unique.set(tag.toLowerCase(), tag);
  }
  return [...unique.values()];
}

export function addCard(deck, board, card, quantity = 1, tags = []) {
  const existing = deck.entries.find(entry => entry.card.id === card.id && entry.board === board);
  if (existing) {
    existing.quantity += quantity;
    if (tags.length) existing.tags = normalizeTags([...(existing.tags ?? []), ...tags]);
    return;
  }
  deck.entries.push({ id: crypto.randomUUID(), card, board, quantity, ...(tags.length ? { tags } : {}) });
}

const headers = new Map([
  ['commander', 'commander'], ['commanders', 'commander'], ['deck', 'main'],
  ['main', 'main'], ['mainboard', 'main'], ['main deck', 'main'],
  ['sideboard', 'side'], ['maybeboard', 'maybe'],
]);

export function parseList(text) {
  let board = 'main';
  const rows = [], errors = [];
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('//') || line.startsWith('#')) continue;
    const header = headers.get(line.replace(/:$/, '').toLowerCase());
    if (header) {
      board = header;
      continue;
    }
    const match = /^(?:(SB):\s*)?(\d+)x?\s+(.+)$/i.exec(line);
    const quantity = Number(match?.[2]);
    if (!match || !Number.isInteger(quantity) || quantity < 1 || quantity > 999) {
      errors.push('Line ' + (index + 1) + ' — ' + line);
      continue;
    }
    const suffix = match[3].replace(/\s+\*[A-Z]\*$/i, '');
    const printing = /^(.+?)\s+\(([a-z0-9]{2,8})\)\s+(\S+)$/i.exec(suffix);
    rows.push({
      board: match[1] ? 'side' : board,
      quantity, name: printing?.[1] ?? suffix,
      identifier: printing ? { set: printing[2].toLowerCase(), collector_number: printing[3] } : { name: suffix },
    });
  }
  return { rows, errors };
}

export function identifierKey(identifier) {
  if (identifier.id) return 'id:' + identifier.id.toLowerCase();
  return identifier.name ? 'name:' + identifier.name.trim().toLowerCase()
    : 'print:' + identifier.set.toLowerCase() + ':' + identifier.collector_number.toLowerCase();
}

export function exportList(deck, onlyBoard) {
  return Object.entries(BOARDS).flatMap(([board, name]) => {
    if (onlyBoard && board !== onlyBoard) return [];
    const rows = deck.entries.filter(entry => entry.board === board)
      .sort((a, b) => a.card.name.localeCompare(b.card.name));
    if (!rows.length) return [];
    return [...(onlyBoard ? [] : [board === 'main' ? 'Deck' : name]), ...rows.map(({ card, quantity }) => {
      const set = card.set && card.number ? ' (' + card.set.toUpperCase() + ') ' + card.number : '';
      return quantity + ' ' + card.name + set;
    }), ''];
  }).join('\n').trimEnd();
}

export function isLand(card) {
  return /\bLand\b/.test(card.type.split(' // ')[0].split(' — ')[0]);
}

export function typeGroup(card) {
  const front = card.type.split(' // ')[0].split(' — ')[0];
  return [
    ['Creature', 'Creatures'], ['Planeswalker', 'Planeswalkers'], ['Battle', 'Battles'],
    ['Instant', 'Instants'], ['Sorcery', 'Sorceries'], ['Artifact', 'Artifacts'],
    ['Enchantment', 'Enchantments'], ['Land', 'Lands'],
  ].find(([type]) => front.split(' ').includes(type))?.[1] ?? 'Other';
}

export function summarize(deck) {
  const counts = { commander: 0, main: 0, side: 0, maybe: 0 };
  const mainIdentity = new Set(), commanderIdentity = new Set();
  const curve = Array(8).fill(0);
  const warnings = new Set();
  const [format, target] = FORMATS[deck.format];
  let manaTotal = 0, spells = 0, lands = 0, cost = 0, priced = 0;
  for (const { card, board, quantity } of deck.entries) {
    counts[board] += quantity;
    if (board === 'commander') for (const color of card.identity) commanderIdentity.add(color);
    if (board === 'main' || board === 'commander') {
      for (const color of card.identity) mainIdentity.add(color);
      if (card.eur != null && Number.isFinite(Number(card.eur))) {
        cost += Number(card.eur) * quantity;
        priced += quantity;
      }
      if (isLand(card)) lands += quantity;
      else {
        const value = Math.max(0, card.value);
        spells += quantity;
        manaTotal += value * quantity;
        curve[Math.min(7, Math.floor(value))] += quantity;
      }
    }
    const legality = card.legalities[deck.format];
    if (board !== 'maybe' && (legality === 'banned' || legality === 'not_legal')) {
      warnings.add(card.name + ' is ' + (legality === 'banned' ? 'banned' : 'unavailable') + ' in ' + format + '.');
    }
  }
  const total = counts.main + counts.commander;
  const commandFormat = ['commander', 'brawl', 'standardbrawl'].includes(deck.format);
  if (commandFormat && !counts.commander) warnings.add('Choose a commander for this deck.');
  if (commandFormat && counts.commander && [...mainIdentity].some(color => !commanderIdentity.has(color))) {
    warnings.add('Some cards fall outside the commander color identity.');
  }
  if (target && (total < target || (commandFormat && total > target))) {
    warnings.add('Deck size is ' + total + ' / ' + target + ' cards.');
  }
  return {
    counts, total, target, curve, average: spells ? manaTotal / spells : 0, lands, cost, priced,
    colors: [...Object.keys(COLOR_NAMES)].filter(color => mainIdentity.has(color)),
    warnings: [...warnings],
  };
}

export function sampleHand(deck, random = Math.random) {
  const remaining = deck.entries.filter(entry => entry.board === 'main')
    .map(entry => ({ ...entry }));
  let total = remaining.reduce((sum, entry) => sum + entry.quantity, 0);
  const hand = [];
  while (total > 0 && hand.length < 7) {
    let ticket = Math.floor(random() * total);
    const chosen = remaining.find(entry => {
      ticket -= entry.quantity;
      return ticket < 0;
    });
    hand.push(chosen.card);
    chosen.quantity--;
    total--;
  }
  return hand;
}
