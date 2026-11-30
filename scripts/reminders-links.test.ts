import { describe, expect, it } from 'vitest';

import {
  type Deps,
  findLink,
  isShareCapture,
  modelInput,
  parseKind,
  type Reminder,
  runOnce,
  type State,
  summaryMessage,
} from './reminders-links.js';

const r = (over: Partial<Reminder>): Reminder => ({ id: 'A1', title: 'x', list: 'Reminders', ...over });

describe('findLink', () => {
  it('prefers the URL field, then notes, then title', () => {
    expect(findLink(r({ url: 'https://a.example/x', notes: 'https://b.example' }))).toBe('https://a.example/x');
    expect(findLink(r({ notes: 'Source: https://b.example/post.' }))).toBe('https://b.example/post');
    expect(findLink(r({ title: 'see https://c.example/p' }))).toBe('https://c.example/p');
  });
  it('skips private, tailnet and mail links', () => {
    expect(findLink(r({ notes: 'http://100.117.135.121:3087' }))).toBeNull();
    expect(findLink(r({ notes: 'https://mail.google.com/mail/u/0/#inbox/1a' }))).toBeNull();
    expect(findLink(r({ notes: 'https://links.bhlr.dev/x https://host.tailnet.ts.net/' }))).toBeNull();
    expect(findLink(r({ notes: 'Mind_Sweep.pdf <https://gettingthingsdone.com/a.pdf>' }))).toBe(
      'https://gettingthingsdone.com/a.pdf',
    );
  });
  it('returns null without a link', () => {
    expect(findLink(r({ title: 'Buy milk', notes: 'Location: Home lab' }))).toBeNull();
  });
});

describe('classification helpers', () => {
  it('treats share-sheet captures as read-later', () => {
    expect(isShareCapture('🔗 Reddit')).toBe(true);
    expect(isShareCapture('Review Reddit thread')).toBe(false);
  });
  it('gives the model hosts, not full links', () => {
    const s = modelInput(r({ title: 'Explore X', notes: 'Source: https://x.example/a?utm_source=fb' }));
    expect(s).toContain('[link: x.example]');
    expect(s).not.toContain('utm_source');
  });
  it('parses the model answer defensively', () => {
    expect(parseKind('{"kind":"read_later"}')).toBe('read_later');
    expect(parseKind('{"kind":"task"}')).toBe('task');
    expect(parseKind('{"kind":"maybe"}')).toBe('unsure');
    expect(parseKind('garbage')).toBe('unsure');
  });
});

function fakeDeps(rems: Reminder[], kind: 'read_later' | 'task' | 'unsure' = 'read_later') {
  const calls = {
    classify: 0,
    saved: [] as string[],
    completed: [] as string[],
    notified: [] as string[],
    logs: [] as string[],
  };
  const deps: Deps = {
    reminders: async () => rems,
    classify: async () => {
      calls.classify += 1;
      return kind;
    },
    save: async (link) => {
      calls.saved.push(link);
      return `bm-${calls.saved.length}`;
    },
    annotateAndComplete: async (rem) => {
      calls.completed.push(rem.id);
    },
    notify: async (text) => {
      calls.notified.push(text);
    },
    log: (l) => calls.logs.push(l),
  };
  return { deps, calls };
}

const opts = { now: new Date('2026-12-01T20:00:00Z'), today: '2026-12-01', hour: 12, summaryHour: 18, maxPerRun: 20 };

describe('runOnce', () => {
  it('saves share captures without the model, and remembers decisions', async () => {
    const rems = [
      r({ id: 'S', title: '🔗 Reddit', notes: 'https://reddit.com/x' }),
      r({ id: 'T', title: 'Fix NAS', notes: 'https://docs.example/fix' }),
    ];
    const state: State = { decided: {}, pending: [] };
    const { deps, calls } = fakeDeps(rems, 'task');
    const out = await runOnce(deps, state, opts);
    expect(out).toEqual({ saved: 1, tasks: 1, unsure: 0, failed: 0 });
    expect(calls.classify).toBe(1);
    expect(calls.completed).toEqual(['S']);
    const again = fakeDeps(rems, 'task');
    await runOnce(again.deps, state, opts);
    expect(again.calls.classify).toBe(0);
    expect(again.calls.saved).toEqual([]);
  });

  it('changes nothing in a dry run', async () => {
    const state: State = { decided: {}, pending: [] };
    const { deps, calls } = fakeDeps([r({ title: '🔗 A', notes: 'https://a.example' })]);
    const out = await runOnce(deps, state, { ...opts, hour: 20, dryRun: true });
    expect(out.saved).toBe(1);
    expect(calls.saved).toEqual([]);
    expect(calls.notified).toEqual([]);
    expect(state).toEqual({ decided: {}, pending: [] });
  });

  it('sends one summary after the summary hour, with undo rows', async () => {
    const state: State = { decided: {}, pending: [] };
    const { deps, calls } = fakeDeps([r({ id: 'S', title: '🔗 A', notes: 'https://a.example' })]);
    await runOnce(deps, state, { ...opts, hour: 19 });
    expect(calls.notified).toHaveLength(1);
    expect(state.pending).toEqual([]);
    await runOnce(fakeDeps([]).deps, state, { ...opts, hour: 20 });
    expect(state.summarySentFor).toBe('2026-12-01');
    const m = summaryMessage([
      { id: 'S', title: '🔗 A', list: 'AI', link: 'https://a.example', bookmark: 'b', at: '' },
    ]);
    expect(m.items).toEqual([{ id: 'links:S', title: 'A', detail: 'Reminders · AI → Karakeep', actions: ['undo'] }]);
  });

  it('retries a failed save on the next run', async () => {
    const state: State = { decided: {}, pending: [] };
    const { deps } = fakeDeps([r({ id: 'S', title: '🔗 A', notes: 'https://a.example' })]);
    deps.save = async () => {
      throw new Error('down');
    };
    expect((await runOnce(deps, state, opts)).failed).toBe(1);
    const ok = fakeDeps([r({ id: 'S', title: '🔗 A', notes: 'https://a.example' })]);
    expect((await runOnce(ok.deps, state, opts)).saved).toBe(1);
  });
});
