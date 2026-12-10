#!/usr/bin/env bun
/**
 * NextDNS: what was blocked or looked up, and small changes, on the profiles this agent's person may
 * use (their own and, for a parent, the kids'). The gateway adds the API key only for those
 * profiles' paths, so other profiles and account settings are out of reach.
 *
 *   bun nextdns.ts profiles                                   which profiles this person can use
 *   bun nextdns.ts blocked [--profile <name>] [--since 24h]   top blocked domains
 *   bun nextdns.ts top [--profile <name>] [--since 24h]       top looked-up domains
 *   bun nextdns.ts logs [--profile <name>] [--search <text>] [--blocked yes] [--take 20]
 *   bun nextdns.ts lists [--profile <name>]                   allow/deny lists and blocked apps/sites
 *   bun nextdns.ts block <domain> [--profile <name>]          add to the denylist   (after a yes)
 *   bun nextdns.ts allow <domain> [--profile <name>]          add to the allowlist  (after a yes)
 *   bun nextdns.ts unlist <domain> [--profile <name>]         remove from both lists (after a yes)
 *   bun nextdns.ts block-app <app> [--profile <name>]         parental control: block e.g. youtube, tiktok, fortnite
 *   bun nextdns.ts unblock-app <app> [--profile <name>]
 *
 * --profile is a first name or "me" (default). Config: `nextdns` in person.json:
 * {"own": "<profile id>", "others": {"<first name>": "<profile id>"}}. Output is JSON.
 */

import { loadPerson } from './person.ts';

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
export type Scope = { person: string; own: string; others: Record<string, string> };

const API = 'https://api.nextdns.io';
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

export function loadScope(person = loadPerson()): Scope {
  const n = person?.nextdns;
  if (!person || !n?.own) return fail('NextDNS is not set up for this assistant ("nextdns.own" in person.json)');
  return { person: person.name, own: n.own, others: n.others ?? {} };
}

export function pickProfile(scope: Scope, name?: string): { name: string; id: string } {
  const want = (name ?? 'me').trim().toLowerCase();
  if (want === 'me' || want === scope.person.toLowerCase()) return { name: scope.person, id: scope.own };
  const key = Object.keys(scope.others).find((k) => k.toLowerCase() === want);
  if (!key) fail(`no NextDNS profile "${name}" for ${scope.person} (can use: me, ${Object.keys(scope.others).join(', ') || 'none'})`);
  return { name: key!, id: scope.others[key!] };
}

const DOMAIN = /^(?=.{1,253}$)(\*\.)?([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
export function cleanDomain(raw: string): string {
  const d = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/[/?#].*$/, '')
    .replace(/\.$/, '');
  if (!DOMAIN.test(d)) fail(`"${raw}" is not a domain`);
  return d;
}
const APP = /^[a-z0-9][a-z0-9-]{1,40}$/;
const SINCE = /^\d{1,3}[hd]$/;

function client(f: Fetch, profile: string) {
  return async (method: string, path: string, body?: unknown) => {
    const res = await f(`${API}/profiles/${profile}${path}`, {
      method,
      headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401 || res.status === 403) fail('NextDNS refused the request (key missing or no access to this profile)');
    if (res.status === 404) fail('not found in NextDNS');
    if (!res.ok) fail(`NextDNS answered ${res.status}`);
    const text = await res.text();
    return text ? JSON.parse(text) : {};
  };
}

export async function main(argv: string[], fetchImpl: Fetch = fetch, scope: Scope = loadScope()) {
  const { pos, opts } = parseArgs(argv);
  const [cmd, arg] = pos;
  if (cmd === 'profiles') return { me: scope.person, profiles: ['me', ...Object.keys(scope.others)] };
  const p = pickProfile(scope, opts.profile);
  const call = client(fetchImpl, p.id);
  const since = opts.since ?? '24h';
  if (!SINCE.test(since)) fail('--since is like 24h or 7d');
  const base = { profile: p.name };

  switch (cmd) {
    case 'blocked':
    case 'top': {
      const q = new URLSearchParams({ from: `-${since}`, limit: '15' });
      if (cmd === 'blocked') q.set('status', 'blocked');
      const r = await call('GET', `/analytics/domains?${q}`);
      return { ...base, since, domains: ((r.data ?? []) as any[]).map((d) => ({ domain: d.domain ?? d.name, queries: d.queries })) };
    }
    case 'logs': {
      const q = new URLSearchParams({ limit: String(Math.min(Math.max(Number(opts.take ?? 20) || 20, 1), 100)) });
      if (opts.search) q.set('search', opts.search);
      if (opts.blocked === 'yes') q.set('status', 'blocked');
      const r = await call('GET', `/logs?${q}`);
      return {
        ...base,
        entries: ((r.data ?? []) as any[]).map((e) => ({
          time: e.timestamp,
          domain: e.domain,
          status: e.status,
          device: e.device?.name,
          reason: (e.reasons ?? []).map((x: any) => x.name).join(', ') || undefined,
        })),
      };
    }
    case 'lists': {
      const r = (await call('GET', '')).data ?? {};
      const on = (xs: any[] = []) => xs.filter((x) => x.active !== false).map((x) => x.id);
      return { ...base, denylist: on(r.denylist), allowlist: on(r.allowlist), blockedApps: on(r.parentalControl?.services), blockedCategories: on(r.parentalControl?.categories) };
    }
    case 'block':
    case 'allow': {
      const d = cleanDomain(arg);
      await call('POST', cmd === 'block' ? '/denylist' : '/allowlist', { id: d, active: true });
      return { ...base, done: true, [cmd === 'block' ? 'blocked' : 'allowed']: d };
    }
    case 'unlist': {
      const d = cleanDomain(arg);
      const r = (await call('GET', '')).data ?? {};
      const removed: string[] = [];
      for (const list of ['denylist', 'allowlist'] as const) {
        if ((r[list] ?? []).some((x: any) => x.id === d)) {
          await call('DELETE', `/${list}/${encodeURIComponent(d)}`);
          removed.push(list);
        }
      }
      return { ...base, done: removed.length > 0, domain: d, removedFrom: removed };
    }
    case 'block-app':
    case 'unblock-app': {
      const app = String(arg ?? '').trim().toLowerCase();
      if (!APP.test(app)) fail('usage: block-app <app id, e.g. youtube, tiktok, fortnite>');
      if (cmd === 'block-app') await call('POST', '/parentalControl/services', { id: app, active: true });
      else await call('DELETE', `/parentalControl/services/${app}`);
      return { ...base, done: true, app, blocked: cmd === 'block-app' };
    }
    default:
      return fail('commands: profiles, blocked, top, logs, lists, block, allow, unlist, block-app, unblock-app');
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
