import { describe as group, expect, it } from 'bun:test';

import { describe, main } from './silo.ts';

const BASE = 'http://silo.test';

const fake = (routes: Record<string, any>, status = 200) => {
  const calls: string[] = [];
  const f = async (url: string) => {
    const path = url.replace(BASE, '');
    calls.push(path);
    const key = path.split('?')[0];
    if (status !== 200) return new Response('', { status });
    return new Response(JSON.stringify(routes[key] ?? {}), { status: key in routes ? 200 : 404 });
  };
  return { f, calls };
};

group('silo', () => {
  it('describes films, shows and episodes', () => {
    expect(describe({ Type: 'Movie', Name: 'Robot', ProductionYear: 2024, UserData: { Played: true, LastPlayedDate: '2026-12-01T10:00:00Z' } })).toMatchObject({ title: 'Robot', type: 'movie', year: 2024, watched: true, lastWatched: '2026-12-01' });
    expect(describe({ Type: 'Episode', SeriesName: 'Bluey', Name: 'Keepy', ParentIndexNumber: 1, IndexNumber: 4, UserData: { PlayedPercentage: 41.6 } })).toMatchObject({ title: 'Bluey', episode: 'S1E4 Keepy', type: 'episode', progress: '42%' });
    expect(describe({ Type: 'Series', Name: 'Bluey', UserData: { UnplayedItemCount: 3 } })).toMatchObject({ type: 'show', unwatchedEpisodes: 3 });
  });

  it('searches as the token owner with an explicit limit', async () => {
    const { f, calls } = fake({ '/Users/Me': { Id: 'u1' }, '/Items': { Items: [{ Type: 'Movie', Name: 'Dune', ProductionYear: 2021 }] } });
    const out: any = await main(['search', 'dune', '--type', 'movie'], f, BASE);
    expect(out.inLibrary).toBe(true);
    const q = calls.find((c) => c.startsWith('/Items?'))!;
    expect(q).toContain('userId=u1');
    expect(q).toContain('IncludeItemTypes=Movie&');
    expect(q).toContain('Limit=10');
  });

  it('says when nothing is there and when not connected', async () => {
    const { f } = fake({ '/Users/Me': { Id: 'u1' }, '/Items': { Items: [] } });
    expect(await main(['search', 'nope'], f, BASE)).toMatchObject({ inLibrary: false });
    await expect(main(['search', 'x', '--type', 'book'], f, BASE)).rejects.toThrow(/movie or show/);
    const { f: denied } = fake({}, 401);
    await expect(main(['continue'], denied, BASE)).rejects.toThrow(/Quick Connect/);
  });
});
