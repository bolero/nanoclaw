#!/usr/bin/env bun
/**
 * Silo (Jellyfin-compatible API): what is in the library and what this agent's person is watching.
 * The gateway adds that person's own Silo token (from Quick Connect), so results follow their
 * profile, ratings limits and watch state. Read-only.
 *
 *   bun silo.ts search <title...> [--type movie|show]   in the library? year, watched or in progress
 *   bun silo.ts continue                                 in progress
 *   bun silo.ts next                                     next episodes of shows they watch
 *   bun silo.ts recent [--take 10]                       newly added that they can see
 *   bun silo.ts history [--take 15]                      what they watched last
 *
 * Config: `silo.url` in person.json ($SILO_URL overrides): the Jellyfin-compatible API base.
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
  return url ? url.replace(/\/+$/, '') : fail('Silo is not set up for this assistant ("silo.url" in person.json)');
}

const take = (v: string | undefined, def: number, max: number) => Math.min(Math.max(Number(v ?? def) || def, 1), max);

export function describe(i: any) {
  const ud = i.UserData ?? {};
  const isEp = i.Type === 'Episode';
  return {
    title: isEp ? i.SeriesName : i.Name,
    episode: isEp ? `S${i.ParentIndexNumber ?? '?'}E${i.IndexNumberEnd ? `${i.IndexNumber}-${i.IndexNumberEnd}` : (i.IndexNumber ?? '?')} ${i.Name}` : undefined,
    type: i.Type === 'Series' ? 'show' : isEp ? 'episode' : i.Type === 'Movie' ? 'movie' : i.Type,
    year: i.ProductionYear ?? undefined,
    watched: ud.Played === true || undefined,
    progress: ud.PlayedPercentage ? `${Math.round(ud.PlayedPercentage)}%` : undefined,
    unwatchedEpisodes: i.Type === 'Series' ? (ud.UnplayedItemCount ?? undefined) : undefined,
    lastWatched: ud.LastPlayedDate?.slice(0, 10),
  };
}

export async function main(argv: string[], fetchImpl: Fetch = fetch, base = baseUrl()) {
  const { pos, opts } = parseArgs(argv);
  const [cmd, ...rest] = pos;
  const get = async (path: string) => {
    const res = await fetchImpl(`${base}${path}`, { headers: { Accept: 'application/json' } });
    if (res.status === 401 || res.status === 403) fail('Silo refused the request (not connected for this person; Quick Connect needed)');
    if (!res.ok) fail(`Silo answered ${res.status}`);
    return res.json() as Promise<any>;
  };
  const me = await get('/Users/Me');
  const uid = me.Id ?? fail('Silo did not say who this is');
  const fields = 'Fields=ProductionYear,UserData&EnableUserData=true&EnableImages=false';

  switch (cmd) {
    case 'search': {
      const q = rest.join(' ').trim();
      if (!q) fail('usage: search <title> [--type movie|show]');
      const types = opts.type === 'movie' ? 'Movie' : opts.type === 'show' ? 'Series' : opts.type ? fail('--type must be movie or show') : 'Movie,Series';
      const r = await get(`/Items?userId=${uid}&searchTerm=${encodeURIComponent(q)}&IncludeItemTypes=${types}&Recursive=true&Limit=10&${fields}`);
      const items = ((r.Items ?? []) as any[]).map(describe);
      return { query: q, inLibrary: items.length > 0, items, note: items.length ? undefined : 'not in Silo for this profile; seerr.ts search to request it' };
    }
    case 'continue': {
      const r = await get(`/UserItems/Resume?userId=${uid}&Limit=12&MediaTypes=Video&${fields}`);
      return { inProgress: ((r.Items ?? []) as any[]).map(describe) };
    }
    case 'next': {
      const r = await get(`/Shows/NextUp?userId=${uid}&Limit=12&${fields}`);
      return { nextUp: ((r.Items ?? []) as any[]).map(describe) };
    }
    case 'recent': {
      const r = await get(`/Items/Latest?userId=${uid}&Limit=${take(opts.take, 10, 30)}&IncludeItemTypes=Movie,Series,Episode&${fields}`);
      return { recentlyAdded: ((Array.isArray(r) ? r : (r.Items ?? [])) as any[]).map(describe) };
    }
    case 'history': {
      const r = await get(`/Items?userId=${uid}&IsPlayed=true&SortBy=DatePlayed&SortOrder=Descending&Recursive=true&IncludeItemTypes=Movie,Episode&Limit=${take(opts.take, 15, 50)}&${fields}`);
      return { watched: ((r.Items ?? []) as any[]).map(describe) };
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
