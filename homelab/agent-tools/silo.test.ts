import { describe as group, expect, it } from 'bun:test';

import { describe, main } from './silo.ts';

const BASE = 'http://silo.test';

const fake = (routes: Record<string, any>, status = 200) => {
  const calls: string[] = [];
  const profiles: (string | undefined)[] = [];
  routes['/profiles'] ??= { items: [{ id: 'p-main', is_primary: true }, { id: 'p-other' }] };
  const f = async (url: string, init?: RequestInit) => {
    const path = url.replace(`${BASE}/api/v2`, '');
    calls.push(path);
    profiles.push((init?.headers as any)?.['X-Profile-Id']);
    if (status !== 200) return new Response('', { status });
    const key = path.split('?')[0];
    return new Response(JSON.stringify(routes[key] ?? {}), { status: key in routes ? 200 : 404 });
  };
  return { f, calls, profiles };
};

group('silo', () => {
  it('describes films, shows and episodes', () => {
    expect(describe({ type: 'movie', title: 'Robot', year: 2024, user_state: { played: true } })).toMatchObject({ title: 'Robot', type: 'movie', year: 2024, watched: true });
    expect(describe({ type: 'episode', series_title: 'Bluey', title: 'Keepy', season_number: 1, episode_number: 4, position_seconds: 250, duration_seconds: 600 })).toMatchObject({ title: 'Bluey', episode: 'S1E4 Keepy', progress: '42%' });
    expect(describe({ type: 'series', title: 'Bluey', user_state: { unplayed_count: 3 } })).toMatchObject({ type: 'show', unwatchedEpisodes: 3 });
    expect(describe({ type: 'movie', title: 'Up', watch: { completed: true, watched_at: '2026-12-01T10:00:00Z' } })).toMatchObject({ watched: true, watchedOn: '2026-12-01' });
  });

  it('searches the catalog with a type and limit', async () => {
    const { f, calls } = fake({ '/catalog': { items: [{ type: 'movie', title: 'Dune', year: 2021 }] } });
    const out: any = await main(['search', 'dune', '--type', 'movie'], f, BASE);
    expect(out.inLibrary).toBe(true);
    const q = calls.find((c) => c.startsWith('/catalog'))!;
    expect(q).toContain('q=dune');
    expect(q).toContain('type=movie');
    expect(q).toContain('limit=10');
  });

  it('sends the primary profile, or the configured one', async () => {
    const a = fake({ '/history': { items: [] } });
    await main(['history'], a.f, BASE);
    expect(a.profiles).toEqual([undefined, 'p-main']);
    const b = fake({ '/history': { items: [] } });
    await main(['history'], b.f, BASE, 'p-other');
    expect(b.calls).toEqual(['/history?limit=15']);
    expect(b.profiles).toEqual(['p-other']);
  });

  it('reads home sections and history; says when not connected', async () => {
    const { f } = fake({
      '/home/sections': { sections: [{ section_type: 'continue_watching', items: [{ type: 'movie', title: 'Up', position_seconds: 60, duration_seconds: 120 }] }, { section_type: 'next_up', items: [] }] },
      '/history': { items: [{ type: 'movie', title: 'Up', watch: { watched_at: '2026-12-02T00:00:00Z' } }] },
      '/catalog': { items: [] },
    });
    expect(await main(['continue'], f, BASE)).toEqual({ inProgress: [expect.objectContaining({ title: 'Up', progress: '50%' })] });
    expect(await main(['next'], f, BASE)).toEqual({ nextUp: [] });
    expect(((await main(['history'], f, BASE)) as any).watched[0].watchedOn).toBe('2026-12-02');
    expect(await main(['search', 'nope'], f, BASE)).toMatchObject({ inLibrary: false });
    await expect(main(['search', 'x', '--type', 'book'], f, BASE)).rejects.toThrow(/movie or show/);
    const { f: denied } = fake({}, 401);
    await expect(main(['continue'], denied, BASE)).rejects.toThrow(/not connected/);
  });
});
