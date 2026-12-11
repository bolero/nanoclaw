import { describe as group, expect, it } from 'bun:test';

import { loadConfig, main, parseArgs } from './podcast.ts';

const CFG = { url: 'https://podcasts.example', feedId: 'feed-pat' };
type Call = { method: string; url: string; body?: any; headers?: any };

const fake = (routes: Record<string, any>) => {
  const calls: Call[] = [];
  const f = async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const path = url.replace(CFG.url, '').split('?')[0];
    calls.push({ method, url: path, body: init?.body ? JSON.parse(String(init.body)) : undefined, headers: init?.headers });
    const hit = routes[`${method} ${path}`];
    if (hit === undefined) return new Response(JSON.stringify({ detail: 'nope' }), { status: 404 });
    return hit instanceof Response ? hit : new Response(JSON.stringify(hit), { status: 200 });
  };
  return { f, calls };
};

const STATE = {
  feeds: [
    { id: 'listen-later', title: 'Listen Later', url: 'https://podcasts.example/f/a.xml' },
    { id: 'feed-pat', title: 'Pat Listen Later', url: 'https://podcasts.example/f/b.xml' },
  ],
  episodes: [
    { id: 'e1', title: 'Theirs', kind: 'article', status: 'ready', duration: 600, feed_ids: 'listen-later' },
    { id: 'e2', title: 'Mine', kind: 'article', status: 'processing', duration: null, feed_ids: 'feed-pat', voice: 'bf_emma' },
  ],
  jobs: [{ entity_id: 'e2', state: 'running', progress: 'Narrating section 2 of 9' }],
};

group('podcast.ts', () => {
  it('parses --review as a flag', () => {
    expect(parseArgs(['add', 'https://x.org/a', '--review', '--voice', 'bf_emma'])).toEqual({ pos: ['add', 'https://x.org/a'], opts: { review: '1', voice: 'bf_emma' } });
  });

  it('needs the person config', () => {
    expect(() => loadConfig({ name: 'Pat' } as any)).toThrow(/not set up/);
    expect(loadConfig({ name: 'Pat', podcast: { url: 'https://p.example/', feedId: 'f' } } as any)).toEqual({ url: 'https://p.example', feedId: 'f' });
  });

  it('adds an article to their own feed, read aloud straight away', async () => {
    const { f, calls } = fake({ 'POST /api/episodes': { id: 'new' } });
    const out: any = await main(['add', 'https://example.org/story', '--voice', 'am_michael'], f, CFG);
    expect(calls[0].body).toEqual({ kind: 'article', url: 'https://example.org/story', feed: 'feed-pat', voice: 'am_michael', narrate: true });
    expect(calls[0].headers['X-Inbox-Request']).toBe('1');
    expect(out.id).toBe('new');
  });

  it('sends YouTube links as videos and --review keeps a draft', async () => {
    const { f, calls } = fake({ 'POST /api/episodes': { id: 'v' } });
    await main(['add', 'https://youtu.be/abcdefghijk'], f, CFG);
    await main(['add', 'https://example.org/story', '--review'], f, CFG);
    expect(calls[0].body).toEqual({ kind: 'youtube', url: 'https://youtu.be/abcdefghijk', feed: 'feed-pat' });
    expect(calls[1].body.narrate).toBe(false);
  });

  it('narrates text from stdin and requires a title', async () => {
    const { f, calls } = fake({ 'POST /api/episodes': { id: 't' } });
    const out: any = await main(['text', '--title', 'Notes'], f, CFG, 'Some words to hear.');
    expect(calls[0].body).toMatchObject({ kind: 'text', title: 'Notes', text: 'Some words to hear.', feed: 'feed-pat', narrate: true });
    expect(out.words).toBe(4);
    await expect(main(['text'], f, CFG, 'x')).rejects.toThrow(/usage/);
  });

  it('shows only their own episodes', async () => {
    const { f } = fake({ 'GET /api/state': STATE });
    const recent: any = await main(['recent'], f, CFG);
    expect(recent.episodes.map((e: any) => e.title)).toEqual(['Mine']);
    expect(recent.episodes[0]).toMatchObject({ status: 'in progress', progress: 'Narrating section 2 of 9', voice: 'bf_emma' });
    await expect(main(['status', 'e1'], f, CFG)).rejects.toThrow(/no such episode/);
    const feed: any = await main(['feed'], f, CFG);
    expect(feed.url).toBe('https://podcasts.example/f/b.xml');
  });

  it('passes the server error through', async () => {
    const { f } = fake({ 'POST /api/episodes': new Response(JSON.stringify({ detail: 'Unknown voice “x”.' }), { status: 422 }) });
    await expect(main(['add', 'https://example.org/a', '--voice', 'x'], f, CFG)).rejects.toThrow(/Unknown voice/);
  });
});
