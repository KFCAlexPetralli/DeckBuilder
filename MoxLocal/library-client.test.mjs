import test from 'node:test';
import assert from 'node:assert/strict';
import { DeckLibraryClient, includeBackups } from './library-client.mjs';
import { newDeck } from './deck.mjs';

test('restore named profile, cards and notes after a fresh SQLite database', async t => {
  const profile = { id: 'a'.repeat(32), name: 'Player' };
  const storage = {};
  globalThis.localStorage = Object.assign(storage, {
    getItem: key => storage[key] ?? null,
    setItem: (key, value) => { storage[key] = value; },
  });
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
    delete globalThis.localStorage;
  });
  let database = 'first';
  let offline = false;
  let saved;
  let restored;
  globalThis.fetch = async (_, { method, body }) => {
    if (method === 'POST') {
      restored = JSON.parse(body).restoreId;
      return Response.json(profile);
    }
    if (method === 'PATCH') {
      if (offline) throw new Error('offline');
      saved = JSON.parse(body);
      return new Response(null, { status: 204 });
    }
    return Response.json({ decks: [], database });
  };
  const client = new DeckLibraryClient(profile, () => {});
  await client.load();
  const deck = newDeck('Forest');
  deck.entries.push({ id: 'entry', card: { name: 'Forest' }, quantity: 12, board: 'main' });
  offline = true;
  deck.notes = 'Keep this draft';
  client.save([deck], deck.id);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(client.hasUnsavedChanges, true);
  database = 'second';
  offline = false;
  const recovery = new DeckLibraryClient(includeBackups([])[0], () => {});
  const state = await recovery.load();
  assert.equal(restored, profile.id);
  assert.equal(state.active, deck.id);
  assert.deepEqual(state.decks, [deck]);
  assert.deepEqual(saved, { database, changes: [{ id: deck.id, before: null, after: deck }] });
});
