#!/usr/bin/env bun
/**
 * Silo: what is in the library and what this agent's person is watching. The gateway adds that
 * person's own Silo API key, bound to their profile, so results follow their profile, its limits
 * and watch state. Read-only.
 *
 *   bun silo.ts search <title...> [--type movie|show]   in the library? year, watched or in progress
 *   bun silo.ts continue                                 in progress
 *   bun silo.ts next                                     next episodes of shows they watch
 *   bun silo.ts recent                                   newly added that they can see
 *   bun silo.ts history [--take 15]                      what they watched last
 *
 * Config: `silo.url` in person.json ($SILO_URL overrides), the server's base URL (API v2).
 * Film and show requests go through seerr.ts. Output is JSON.
 */

import { loadPerson } from './person.ts';

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

const fail = (msg: string): never => {
  throw new Error(msg);
};

export function parseArgs(argv: string[]): { pos: string[]; opts: Record<string, string> } {
  const pos: string[] = [];
  const opts: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) fail(`${a} needs a value`);
      opts[a.slice(2)] = v;
      i++;
    } else pos.push(a);
  }
  return { pos, opts };
}

export function baseUrl(person = loadPerson()): string {
  const url = process.env.SILO_URL || person?.silo?.url;
  return url ? url.replace(/\/+$/, '') : fail('Silo is not connected for this assistant yet');
}

const take = (v: string | undefined, def: number, max: number) => Math.min(Math.max(Number(v ?? def) || def, 1), max);

/** One catalog or history card in a few fields. */
export function describe(i: any) {
  const us = i.user_state ?? {};
  const isEp = i.type === 'episode';
  const pct = i.position_seconds && i.duration_seconds ? Math.round((100 * i.position_seconds) / i.duration_seconds) : 0;
  return {
    title: isEp ? (i.series_title ?? i.title) : i.title,
    episode: isEp ? `S${i.season_number ?? '?'}E${i.episode_number ?? '?'} ${i.title}` : undefined,
    type: i.type === 'series' ? 'show' : i.type,
    year: i.year ?? undefined,
    watched: us.played === true || i.watch?.completed === true || undefined,
    progress: pct > 0 && pct < 100 ? `${pct}%` : undefined,
    unwatchedEpisodes: i.type === 'series' ? (us.unplayed_count ?? undefined) : undefined,
    watchedOn: i.watch?.watched_at?.slice(0, 10),
  };
}

export async function main(argv: string[], fetchImpl: Fetch = fetch, base = baseUrl(), profile: string | undefined = loadPerson()?.silo?.profileId) {
  const { pos, opts } = parseArgs(argv);
  const [cmd, ...rest] = pos;
  let profileId: string | undefined;
  const get = async (path: string, withProfile = true) => {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (withProfile) headers['X-Profile-Id'] = profileId ??= await pickProfile();
    const res = await fetchImpl(`${base}/api/v2${path}`, { headers });
    if (res.status === 401 || res.status === 403) fail('Silo refused the request (not connected for this person yet)');
    if (!res.ok) fail(`Silo answered ${res.status}`);
    return res.json() as Promise<any>;
  };
  // An account key must name a profile; a profile-bound key acts as its own profile anyway.
  // person.json silo.profileId wins; otherwise the account's primary profile.
  const pickProfile = async (): Promise<string> => {
    if (profile) return profile;
    const r = await get('/profiles', false);
    const list = ((r.items ?? r.profiles ?? (Array.isArray(r) ? r : [])) as any[]);
    const p = list.find((x) => x.is_primary) ?? (list.length === 1 ? list[0] : undefined);
    return p?.id ?? fail('Silo: this account has several profiles; set "silo.profileId" in person.json');
  };
  const section = async (kind: string) => {
    const r = await get('/home/sections?item_limit=12');
    const s = ((r.sections ?? []) as any[]).find((x) => x.section_type === kind);
    return ((s?.items ?? []) as any[]).map(describe);
  };

  switch (cmd) {
    case 'search': {
      const q = rest.join(' ').trim();
      if (!q) fail('usage: search <title> [--type movie|show]');
      const type = opts.type === 'movie' ? 'movie' : opts.type === 'show' ? 'series' : opts.type ? fail('--type must be movie or show') : 'video';
      const r = await get(`/catalog?${new URLSearchParams({ q, type, limit: '10', skip_total: 'true' })}`);
      const items = ((r.items ?? []) as any[]).map(describe);
      return { query: q, inLibrary: items.length > 0, items, note: items.length ? undefined : 'not in Silo for this profile; seerr.ts search to request it' };
    }
    case 'continue':
      return { inProgress: await section('continue_watching') };
    case 'next':
      return { nextUp: await section('next_up') };
    case 'recent':
      return { recentlyAdded: await section('recently_added') };
    case 'history': {
      const r = await get(`/history?limit=${take(opts.take, 15, 50)}`);
      return { watched: ((r.items ?? []) as any[]).map(describe) };
    }
    default:
      return fail('commands: search, continue, next, recent, history');
  }
}

if (import.meta.main) {
  main(process.argv.slice(2))
    .then((out) => console.log(JSON.stringify(out, null, 2)))
    .catch((e) => {
      console.error(`error: ${e.message}`);
      process.exit(1);
    });
}
