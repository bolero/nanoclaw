import { describe, expect, it } from 'bun:test';

import { loadConfig as boConfig } from './bookorbit.ts';
import { loadPerson, lockFor } from './person.ts';
import { main as seerr } from './seerr.ts';
import { loadConfig as smConfig } from './shelfmark.ts';

const P = { name: 'Alex', bookorbit: { url: 'https://bo.test', userId: 3, libraryId: 7 }, shelfmark: { url: 'https://sm.test', userId: 9 } };

describe('person mode', () => {
  it('pins --for to the person and refuses others', () => {
    const o: Record<string, string> = {};
    lockFor(o, 'Alex');
    expect(o.for).toBe('alex');
    const o2: Record<string, string> = { for: 'alex smith' };
    lockFor(o2, 'Alex');
    expect(o2.for).toBe('alex');
    expect(() => lockFor({ for: 'Jordan' }, 'Alex')).toThrow(/works only for Alex/);
  });

  it('missing or bad person file means no person mode', () => {
    expect(loadPerson('/nonexistent/person.json')).toBeNull();
  });

  it('bookorbit and shelfmark configs hold only that person', () => {
    expect(boConfig(P)).toEqual({ url: 'https://bo.test', people: { alex: { userId: 3, libraryId: 7 } }, preferredFormats: undefined, only: 'Alex' });
    expect(smConfig(P)).toEqual({ url: 'https://sm.test', people: { alex: 9 }, only: 'Alex' });
  });

  it('seerr files as the acting user and filters recent to them', async () => {
    const calls: { method: string; url: string; body?: any }[] = [];
    const f = async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const path = url.replace(/^.*\/api\/v1/, '');
      calls.push({ method, url: path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      const key = `${method} ${path.split('?')[0]}`;
      const routes: Record<string, any> = {
        'GET /movie/5': { title: 'Robot', releaseDate: '2024-01-01', mediaInfo: { status: 1 } },
        'POST /request': { id: 11, status: 2 },
        'GET /request': { results: [] },
      };
      return new Response(JSON.stringify(routes[key] ?? {}), { status: key in routes ? 200 : 404 });
    };
    const self = { name: 'Alex', userId: 3 };
    const out: any = await seerr(['request', 'movie', '5'], f, 'https://s.test', self);
    expect(out.done).toBe(true);
    expect(out.for).toBe('Alex');
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.body).toEqual({ mediaType: 'movie', mediaId: 5 });
    expect(calls.some((c) => c.url.startsWith('/user'))).toBe(false);
    await expect(seerr(['request', 'movie', '5', '--for', 'Jordan'], f, 'https://s.test', self)).rejects.toThrow(/works only for Alex/);
    await seerr(['recent'], f, 'https://s.test', self);
    expect(calls.at(-1)!.url).toContain('requestedBy=3');
  });
});
