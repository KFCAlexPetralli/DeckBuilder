const LEGACY_KEY = 'moxlocal.library.v1';
const MIGRATED_KEY = 'moxlocal.library.sqlite-imported';

const PREFIX = 'moxlocal.backup.v2.';

function readBackup(key, prefix = PREFIX) {
  try {
    const data = JSON.parse(localStorage.getItem(key));
    if (data && prefix + data.profile.id === key && Array.isArray(data.decks)
        && data.decks.every(deck => deck?.id && Array.isArray(deck.entries))
        && Array.isArray(data.pending)) return data;
  } catch {
    // Storage can be unavailable or contain invalid JSON.
  }
}

export function includeBackups(profiles, prefix = PREFIX) {
  try {
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(prefix)) continue;
      const profile = readBackup(key, prefix)?.profile;
      if (profile && !profiles.some(item => item.id === profile.id)) {
        // A pre-existing custom profile may now have a built-in ID after a reset.
        const builtIn = profiles.find(item => ['alex', 'kevin', 'guest'].includes(item.id)
          && item.id === profile.name.toLowerCase());
        if (builtIn && !readBackup(prefix + builtIn.id, prefix)) {
          const backup = readBackup(key, prefix);
          localStorage.setItem(prefix + builtIn.id, JSON.stringify({ ...backup, profile: builtIn }));
          localStorage.removeItem(key);
        } else {
          profiles.push({ ...profile, restore: true });
        }
      }
    }
  } catch {
    // SQLite still works when site storage is disabled.
  }
  return profiles;
}

// Flask can serialize object keys in a different order from the browser.
function same(a, b) {
  const sorted = (_, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value;
  return JSON.stringify(a, sorted) === JSON.stringify(b, sorted);
}

function sameContent(a, b) {
  if (!a || !b) return a === b;
  const { updatedAt: aTime, ...aContent } = a;
  const { updatedAt: bTime, ...bContent } = b;
  return same(aContent, bContent);
}

async function reconcile(library, backup, chooseVersion) {
  const decks = new Map(library.decks.map(deck => [deck.id, deck]));
  const local = new Map(backup.decks.map(deck => [deck.id, deck]));
  const pending = new Map(backup.pending.map(change => [change.id, change.before]));
  const reset = library.database !== backup.database;
  if (reset) {
    for (const id of local.keys()) {
      if (!pending.has(id)) pending.set(id, null);
    }
  }
  for (const [id, before] of pending) {
    const browser = local.get(id) ?? null;
    const online = decks.get(id) ?? null;
    if (sameContent(browser, online)) continue;
    if (!reset && sameContent(browser, before)) continue;
    const canSync = sameContent(online, before) || (reset && !online);
    if (canSync || await chooseVersion(browser, online) === 'browser') {
      if (browser) decks.set(id, browser);
      else decks.delete(id);
    }
  }
  return [...decks.values()];
}

export class DeckLibraryClient {
  constructor(profile, onStatus, chooseVersion, onReconciled, {
    prefix = PREFIX, api = '/api/library', migrateLegacy = true,
  } = {}) {
    this.profile = { id: profile.id, name: profile.name };
    this.restore = profile.restore;
    this.key = prefix + profile.id;
    this.prefix = prefix;
    this.api = api;
    this.migrateLegacy = migrateLegacy;
    this.onStatus = onStatus;
    this.chooseVersion = chooseVersion;
    this.onReconciled = onReconciled;
    this.saved = [];
    this.last = [];
    this.pending = null;
    this.queued = null;
    this.saving = false;
  }

  get hasUnsavedChanges() {
    return Boolean(this.pending || this.queued);
  }

  select(active) {
    this.active = active;
    const backup = readBackup(this.key, this.prefix);
    if (backup) this.write({ ...backup, active });
  }

  write(data) {
    try {
      localStorage.setItem(this.key, JSON.stringify(data));
      this.local = true;
    } catch {
      this.local = false;
    }
  }

  // Merge only this tab's edits, preserving other tabs' decks and pending writes.
  backup(decks, initial = false) {
    const old = !initial && readBackup(this.key, this.prefix);
    const items = new Map((old ? old.decks : decks).map(deck => [deck.id, deck]));
    const pending = new Map((old ? old.pending : []).map(item => [item.id, item.before]));
    if (old) {
      for (const { id, after } of deckChanges(this.last, decks)) {
        if (after) items.set(id, after);
        else items.delete(id);
      }
    }
    for (const { id, before } of deckChanges(this.saved, decks)) pending.set(id, before);
    for (const deck of this.saved) {
      if (pending.has(deck.id) && same(deck, items.get(deck.id))) pending.delete(deck.id);
    }
    for (const id of pending.keys()) {
      if (!items.has(id) && !this.saved.some(deck => deck.id === id)
          && !decks.some(deck => deck.id === id)) pending.delete(id);
    }
    this.last = structuredClone(decks);
    this.write({ profile: this.profile, database: this.database, active: this.active,
      decks: [...items.values()], pending: Array.from(pending, ([id, before]) => ({ id, before })) });
  }

  async load() {
    const backup = readBackup(this.key, this.prefix);
    if (this.restore && backup) {
      await this.restoreProfile();
      this.restore = false;
    }
    let legacy;
    try {
      if (this.migrateLegacy && this.profile.id === 'default' && !localStorage.getItem(MIGRATED_KEY)) {
        legacy = JSON.parse(localStorage.getItem(LEGACY_KEY));
      }
    } catch {
      // Continue without legacy data.
    }
    const library = legacy?.decks?.length
      ? await requestLibrary('/import', 'POST', legacy)
      : await requestLibrary(this.profilePath, undefined, undefined, this.api);
    if (legacy?.decks?.length) {
      try {
        localStorage.setItem(MIGRATED_KEY, '1');
      } catch {
        // The database can recognize repeated imports of the same library.
      }
    }
    this.saved = structuredClone(library.decks);
    this.database = library.database;
    this.active = backup?.active ?? library.active;
    const decks = backup ? await reconcile(library, backup, this.chooseVersion) : library.decks;
    this.backup(decks, true);
    if (deckChanges(this.saved, decks).length) {
      this.queued = structuredClone(decks);
      this.flush();
    } else {
      this.onStatus(this.local ? 'SQLite and browser ready' : 'SQLite only · browser storage unavailable');
    }
    return { active: this.active, decks };
  }

  get profilePath() {
    return '/profiles/' + encodeURIComponent(this.profile.id);
  }

  save(decks, active) {
    this.active = active;
    const previous = new Map(this.last.map(deck => [deck.id, deck]));
    for (const deck of decks) {
      if (!sameContent(deck, previous.get(deck.id) ?? null)) {
        deck.updatedAt = new Date().toISOString();
      }
    }
    this.backup(decks);
    this.queued = structuredClone(decks);
    this.flush();
  }

  async restoreProfile() {
    try {
      await requestLibrary('/profiles', 'POST', { name: this.profile.name, restoreId: this.profile.id });
    } catch (error) {
      if (error.status !== 409) throw error;
      // Another browser may have just restored this same profile.
      await requestLibrary(this.profilePath, undefined, undefined, this.api);
    }
  }

  async readOnline() {
    try {
      return await requestLibrary(this.profilePath, undefined, undefined, this.api);
    } catch (error) {
      if (error.status !== 404 || !/^[0-9a-f]{32}$/.test(this.profile.id)) throw error;
      await this.restoreProfile();
      return requestLibrary(this.profilePath, undefined, undefined, this.api);
    }
  }

  async mergeOnline(online) {
    const decks = this.queued ?? this.pending ?? this.saved;
    const merged = await reconcile(online, {
      database: this.database,
      decks,
      pending: deckChanges(this.saved, decks),
    }, this.chooseVersion);
    // Preserve edits that arrived while the comparison was open.
    const later = new Map(merged.map(deck => [deck.id, deck]));
    for (const { id, after } of deckChanges(decks, this.queued ?? decks)) {
      if (after) later.set(id, after);
      else later.delete(id);
    }
    const mergedDecks = [...later.values()];
    const changed = deckChanges(decks, mergedDecks).length > 0;
    this.saved = online.decks;
    this.database = online.database;
    this.pending = null;
    this.queued = deckChanges(this.saved, mergedDecks).length ? mergedDecks : null;
    this.backup(mergedDecks);
    if (changed) this.onReconciled?.(structuredClone(mergedDecks));
  }

  async refresh() {
    if (this.saving) return;
    if (this.hasUnsavedChanges) return this.flush();
    this.saving = true;
    try {
      const online = await this.readOnline();
      if (online.database !== this.database || deckChanges(this.saved, online.decks).length) {
        await this.mergeOnline(online);
        this.onStatus(this.local ? 'Synced with SQLite and browser' : 'SQLite only · browser storage unavailable');
      }
    } catch (error) {
      if (error.status !== 401) this.onStatus('Could not check for online changes. Will retry.', true);
    } finally {
      this.saving = false;
    }
    if (this.hasUnsavedChanges) await this.flush();
  }

  async flush() {
    if (this.saving || !this.hasUnsavedChanges) return;
    this.saving = true;
    this.onStatus(this.local ? 'Saved in browser · saving to SQLite…' : 'Browser storage unavailable · saving to SQLite…');
    try {
      while (this.hasUnsavedChanges) {
        if (!this.pending) {
          this.pending = this.queued;
          this.queued = null;
        }
        const changes = deckChanges(this.saved, this.pending);
        if (changes.length) {
          try {
            await requestLibrary(this.profilePath, 'PATCH', { changes, database: this.database }, this.api);
          } catch (error) {
            if (error.status !== 409 && error.status !== 404) throw error;
            await this.mergeOnline(await this.readOnline());
            continue;
          }
        }
        this.saved = this.pending;
        this.pending = null;
        this.backup(this.queued ?? this.saved);
      }
      this.onStatus(this.local ? 'Saved to SQLite and browser' : 'SQLite only · browser storage full or disabled');
    } catch (error) {
      if (error.status === 404) {
        this.onStatus(this.local ? 'Server changed. Browser copy saved. Reload to recover.' : 'Save conflict. Export before reloading.');
      } else {
        this.onStatus(this.local ? 'Saved in browser only. Retry SQLite save.' : 'Save failed. Export your decks.', true);
      }
    } finally {
      this.saving = false;
    }
  }

}

function deckChanges(previous, next) {
  const before = new Map(previous.map(deck => [deck.id, deck]));
  const after = new Map(next.map(deck => [deck.id, deck]));
  const ids = new Set([...before.keys(), ...after.keys()]);
  return Array.from(ids, id => ({ id, before: before.get(id) ?? null, after: after.get(id) ?? null }))
    .filter(change => !same(change.before, change.after));
}

export async function requestLibrary(path, method = 'GET', payload, api = '/api/library') {
  const options = { method, cache: 'no-store', signal: AbortSignal.timeout(15_000) };
  if (payload !== undefined) {
    options.headers = { 'Content-Type': 'application/json' };
    options.body = JSON.stringify(payload);
  }
  const response = await fetch(api + path, options);
  if (response.status === 401) window.dispatchEvent(new Event('session-expired'));
  if (response.status === 204) return;
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.details || 'Deck library request failed.'), { status: response.status });
  return data;
}
