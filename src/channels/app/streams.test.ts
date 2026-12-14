import fs from 'fs';
import os from 'os';
import path from 'path';

import { describe, expect, it } from 'vitest';

import { extractCategory } from '../app.js';
import { AppStore } from './store.js';
import { decideStream, outcomeWindowStart, readStreams, writeStreamMode, type StreamEntry } from './streams.js';

const DAY = 86_400_000;
const live = (sinceMs = Date.now() - 30 * DAY): StreamEntry => ({
  mode: 'live',
  since: new Date(sinceMs).toISOString(),
});
const none = { hits: 0, misses: 0, lastNotUsefulAt: null };

describe('proactive streams', () => {
  it('parses the stream from the hidden kind line', () => {
    expect(extractCategory('<!-- kind: suggestion; stream: bono.stale-tasks -->\nHi')).toEqual({
      text: 'Hi',
      category: 'suggestion',
      stream: 'bono.stale-tasks',
    });
    expect(extractCategory('<!--kind:brief, stream:Pip.Running-Low-->x').stream).toBe('pip.running-low');
    expect(extractCategory('<!-- kind: suggestion; stream: bad name! -->\nx').stream).toBeUndefined();
    expect(extractCategory('<!-- kind: done -->\nx')).toEqual({ text: 'x', category: 'done' });
  });

  it('holds new and practice streams, sends live ones', () => {
    expect(decideStream(undefined, none)).toEqual({ send: false, reason: 'new' });
    expect(decideStream({ mode: 'practice', since: new Date().toISOString() }, none)).toEqual({
      send: false,
      reason: 'practice',
    });
    expect(decideStream(live(), { hits: 3, misses: 2, lastNotUsefulAt: null })).toEqual({ send: true });
  });

  it('steps down at 15+ outcomes under 50% hits, not before', () => {
    expect(decideStream(live(), { hits: 4, misses: 10, lastNotUsefulAt: null }).send).toBe(true);
    const d = decideStream(live(), { hits: 7, misses: 8, lastNotUsefulAt: null });
    expect(d).toMatchObject({ send: false, reason: 'stepped-down' });
    expect(decideStream(live(), { hits: 8, misses: 8, lastNotUsefulAt: null }).send).toBe(true);
  });

  it('cools down for 3 days after a Not useful tap', () => {
    const now = Date.now();
    const recent = { hits: 5, misses: 1, lastNotUsefulAt: new Date(now - 2 * DAY).toISOString() };
    const old = { hits: 5, misses: 1, lastNotUsefulAt: new Date(now - 4 * DAY).toISOString() };
    expect(decideStream(live(), recent, now)).toEqual({ send: false, reason: 'cooldown' });
    expect(decideStream(live(), old, now).send).toBe(true);
  });

  it('counts outcomes only since the stream went live, within 21 days', () => {
    const now = Date.now();
    expect(outcomeWindowStart(live(now - 2 * DAY), now)).toBe(new Date(now - 2 * DAY).toISOString());
    expect(outcomeWindowStart(live(now - 60 * DAY), now)).toBe(new Date(now - 21 * DAY).toISOString());
  });

  it('persists modes', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'streams-')), 'app-streams.json');
    expect(readStreams(file)).toEqual({});
    writeStreamMode('bono.stale-tasks', 'live', { by: 'host' }, file);
    writeStreamMode('pip.running-low', 'practice', { by: 'host', reason: 'new' }, file);
    const s = readStreams(file);
    expect(s['bono.stale-tasks'].mode).toBe('live');
    expect(s['pip.running-low']).toMatchObject({ mode: 'practice', reason: 'new' });
    expect(() => writeStreamMode('Bad Name', 'live', { by: 'host' }, file)).toThrow();
  });

  it('scores a stream from taps and item buttons and keeps held messages apart', () => {
    const store = new AppStore(fs.mkdtempSync(path.join(os.tmpdir(), 'streams-store-')));
    const base = {
      conversationId: 'app:alex',
      userHandle: 'alex',
      direction: 'out' as const,
      kind: 'text' as const,
      card: null,
      files: [],
      senderName: null,
      failure: false,
      category: 'suggestion' as const,
    };
    store.insertMessage({
      ...base,
      id: 'm1',
      text: 'a',
      stream: 's.one',
      items: [
        { id: 'r:1', title: 'One', actions: ['done'] },
        { id: 'r:2', title: 'Two', actions: ['drop'] },
        { id: 'r:3', title: 'Three', actions: ['done'] },
      ],
    });
    store.insertMessage({ ...base, id: 'm2', text: 'b', stream: 's.one' });
    store.insertMessage({ ...base, id: 'm3', text: 'c', stream: 's.two' });
    store.setItemState('m1', 'r:1', 'done', 'Done');
    store.setItemState('m1', 'r:2', 'dropped', 'Dropped');
    store.setFeedback('m2', 'not_useful');
    store.setFeedback('m3', 'useful');
    const since = new Date(Date.now() - DAY).toISOString();
    const o = store.streamOutcomes('s.one', since);
    expect(o.hits).toBe(1);
    expect(o.misses).toBe(2);
    expect(o.lastNotUsefulAt).not.toBeNull();
    expect(store.streamOutcomes('s.two', since)).toMatchObject({ hits: 1, misses: 0 });

    store.insertHeld({
      id: 'h1',
      conversationId: 'app:alex',
      userHandle: 'alex',
      stream: 's.three',
      reason: 'new',
      category: 'suggestion',
      senderName: null,
      text: 'would have sent',
      items: null,
    });
    expect(store.heldSince(since).map((h) => h.text)).toEqual(['would have sent']);
    expect(store.heldSince(since, ['app:other'])).toEqual([]);
    expect(store.streamActivity(since)).toEqual([
      { stream: 's.one', sent: 2, held: 0 },
      { stream: 's.three', sent: 0, held: 1 },
      { stream: 's.two', sent: 1, held: 0 },
    ]);
    // Held messages never reach the chat.
    expect(store.getMessage('h1')).toBeNull();
  });
});
