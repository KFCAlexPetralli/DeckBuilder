const LEGACY_KEY = 'moxlocal.library.v1';
const MIGRATED_KEY = 'moxlocal.library.sqlite-imported';

export class DeckLibraryClient {
  constructor(onStatus) {
    this.onStatus = onStatus;
    this.revision = 0;
    this.pending = null;
    this.queued = null;
    this.saving = false;
    this.conflicted = false;
  }

  get hasUnsavedChanges() {
    return Boolean(this.pending || this.queued);
  }

  async load() {
    let legacy;
    try {
      if (!localStorage.getItem(MIGRATED_KEY)) {
        legacy = JSON.parse(localStorage.getItem(LEGACY_KEY));
      }
    } catch {
      // Browser storage is only needed to recover decks from the old version.
    }
    const library = legacy?.decks?.length
      ? await this.request('/import', 'POST', legacy)
      : await this.request();
    if (legacy?.decks?.length) {
      try {
        localStorage.setItem(MIGRATED_KEY, '1');
      } catch {
        // The database can recognize repeated imports of the same library.
      }
    }
    this.revision = library.revision;
    this.onStatus('SQLite library ready');
    return { active: library.active, decks: library.decks };
  }

  save(library) {
    this.queued = structuredClone(library);
    this.flush();
  }

  async flush() {
    if (this.saving || this.conflicted || !this.hasUnsavedChanges) return;
    this.saving = true;
    this.onStatus('Saving to SQLite…');
    try {
      while (this.hasUnsavedChanges) {
        if (!this.pending) {
          this.pending = this.queued;
          this.queued = null;
        }
        const result = await this.request('', 'PUT', { ...this.pending, revision: this.revision });
        this.revision = result.revision;
        this.pending = null;
      }
      this.onStatus('Saved to SQLite');
    } catch (error) {
      if (error.status === 409) {
        this.conflicted = true;
        this.onStatus('Another tab saved changes. Export unsaved decklists before reloading.');
      } else {
        this.onStatus('Deck changes could not be saved.', true);
      }
    } finally {
      this.saving = false;
    }
  }

  async request(path = '', method = 'GET', payload) {
    const options = { method, signal: AbortSignal.timeout(15_000) };
    if (payload !== undefined) {
      options.headers = { 'Content-Type': 'application/json' };
      options.body = JSON.stringify(payload);
    }
    const response = await fetch('/api/library' + path, options);
    const data = await response.json();
    if (!response.ok) throw Object.assign(new Error(data.details || 'Deck library request failed.'), { status: response.status });
    return data;
  }
}
