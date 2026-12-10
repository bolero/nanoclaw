import { describe, expect, it } from 'bun:test';

import { cleanDomain, main, pickProfile } from './nextdns.ts';

const SCOPE = { person: 'Alex', own: 'aaa111', others: { Kid: 'kkk222' } };

const fake = (routes: Record<string, any> = {}) => {
  const calls: { method: string; url: string; body?: any }[] = [];
  const f = async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const path = url.replace('https://api.nextdns.io', '');
    calls.push({ method, url: path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const key = `${method} ${path.split('?')[0]}`;
    return new Response(key in routes ? JSON.stringify(routes[key]) : '', { status: 200 });
  };
  return { f, calls };
};

describe('nextdns', () => {
  it('only uses the person and their allowed profiles', () => {
    expect(pickProfile(SCOPE)).toEqual({ name: 'Alex', id: 'aaa111' });
    expect(pickProfile(SCOPE, 'kid')).toEqual({ name: 'Kid', id: 'kkk222' });
    expect(() => pickProfile(SCOPE, 'Jordan')).toThrow(/can use: me, Kid/);
  });

  it('cleans domains and refuses junk', () => {
    expect(cleanDomain('https://www.Example.com/path?x')).toBe('www.example.com');
    expect(cleanDomain('*.tiktok.com')).toBe('*.tiktok.com');
    expect(() => cleanDomain('not a domain')).toThrow(/not a domain/);
    expect(() => cleanDomain('../x')).toThrow(/not a domain/);
  });

  it('reads blocked domains for the chosen profile', async () => {
    const { f, calls } = fake({ 'GET /profiles/kkk222/analytics/domains': { data: [{ domain: 'ads.test', queries: 5 }] } });
    const out: any = await main(['blocked', '--profile', 'Kid', '--since', '7d'], f, SCOPE);
    expect(out).toEqual({ profile: 'Kid', since: '7d', domains: [{ domain: 'ads.test', queries: 5 }] });
    expect(calls[0].url).toContain('status=blocked');
    expect(calls[0].url).toContain('from=-7d');
  });

  it('blocks, unlists and blocks apps on the right profile', async () => {
    const { f, calls } = fake({ 'GET /profiles/aaa111': { data: { denylist: [{ id: 'bad.test', active: true }], allowlist: [] } } });
    expect(await main(['block', 'https://Bad.test/'], f, SCOPE)).toMatchObject({ done: true, blocked: 'bad.test' });
    expect(calls.at(-1)).toEqual({ method: 'POST', url: '/profiles/aaa111/denylist', body: { id: 'bad.test', active: true } });
    expect(await main(['unlist', 'bad.test'], f, SCOPE)).toMatchObject({ done: true, removedFrom: ['denylist'] });
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', url: '/profiles/aaa111/denylist/bad.test' });
    await main(['block-app', 'youtube', '--profile', 'kid'], f, SCOPE);
    expect(calls.at(-1)).toEqual({ method: 'POST', url: '/profiles/kkk222/parentalControl/services', body: { id: 'youtube', active: true } });
    await expect(main(['block-app', 'You Tube'], f, SCOPE)).rejects.toThrow(/usage/);
    await expect(main(['blocked', '--since', 'forever'], f, SCOPE)).rejects.toThrow(/--since/);
  });
});
