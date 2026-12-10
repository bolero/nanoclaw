#!/usr/bin/env bun
/**
 * Paperless-ngx: find and read documents as the person this agent works for. The gateway adds that
 * person's own API token, so the tool sees exactly what they can see in Paperless. Read-only.
 *
 *   bun paperless.ts search <words...> [--tag <name>] [--type <document type>] [--from <correspondent>]
 *                           [--after YYYY-MM-DD] [--before YYYY-MM-DD] [--take 10]
 *   bun paperless.ts show <id> [--chars 4000]      details and the OCR text (first N characters)
 *   bun paperless.ts recent [--take 10]            latest added documents
 *   bun paperless.ts tags | types | correspondents  names to filter by
 *
 * Config: `paperless.url` in person.json ($PAPERLESS_URL overrides). Output is JSON; every document
 * has a `link` to open it in Paperless.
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
  const url = process.env.PAPERLESS_URL || person?.paperless?.url;
  return url ? url.replace(/\/+$/, '') : fail('no Paperless URL: set "paperless.url" in person.json');
}

function makeClient(base: string, f: Fetch) {
  return async (path: string) => {
    const res = await f(`${base}/api${path}`, { headers: { Accept: 'application/json; version=9' } });
    if (res.status === 401 || res.status === 403) fail('Paperless refused the request (no access for this person)');
    if (res.status === 404) fail('not found in Paperless');
    if (!res.ok) fail(`Paperless answered ${res.status}`);
    return res.json() as Promise<any>;
  };
}
type Get = ReturnType<typeof makeClient>;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const take = (v: string | undefined, def: number, max: number) => Math.min(Math.max(Number(v ?? def) || def, 1), max);
const norm = (s: string) => s.trim().toLowerCase();

async function names(get: Get, kind: 'tags' | 'document_types' | 'correspondents'): Promise<Map<number, string>> {
  const res = await get(`/${kind}/?page_size=1000&fields=id,name`);
  return new Map(((res.results ?? []) as any[]).map((r) => [r.id, r.name]));
}

function idByName(map: Map<number, string>, name: string, what: string): number {
  const want = norm(name);
  const exact = [...map].filter(([, n]) => norm(n) === want);
  const hits = exact.length ? exact : [...map].filter(([, n]) => norm(n).includes(want));
  if (hits.length !== 1) {
    fail(hits.length ? `"${name}" matches several: ${hits.map(([, n]) => n).join(', ')}` : `no ${what} called "${name}"`);
  }
  return hits[0][0];
}

const strip = (s?: string) => (s ?? '').replace(/<\/?(span|b|em)\b[^>]*>/g, '').replace(/\s+/g, ' ').trim();

export async function main(argv: string[], fetchImpl: Fetch = fetch, base = baseUrl()) {
  const { pos, opts } = parseArgs(argv);
  const get = makeClient(base, fetchImpl);
  const [cmd, ...rest] = pos;
  const link = (id: number) => `${base}/documents/${id}/details`;
  const lookups = async () => {
    const [tags, types, corr] = await Promise.all([names(get, 'tags'), names(get, 'document_types'), names(get, 'correspondents')]);
    return { tags, types, corr };
  };
  const describe = (d: any, l: Awaited<ReturnType<typeof lookups>>) => ({
    id: d.id,
    title: d.title,
    created: d.created_date ?? d.created?.slice(0, 10),
    added: d.added?.slice(0, 10),
    from: l.corr.get(d.correspondent) ?? undefined,
    type: l.types.get(d.document_type) ?? undefined,
    tags: (d.tags ?? []).map((t: number) => l.tags.get(t)).filter(Boolean),
    match: strip(d.__search_hit__?.highlights) || undefined,
    link: link(d.id),
  });

  switch (cmd) {
    case 'search': {
      const q = rest.join(' ').trim();
      const filters = ['tag', 'type', 'from', 'after', 'before'].filter((k) => opts[k]);
      if (!q && !filters.length) fail('usage: search <words> [--tag <name>] [--type <name>] [--from <correspondent>] [--after YYYY-MM-DD] [--before YYYY-MM-DD]');
      for (const k of ['after', 'before']) if (opts[k] && !DATE.test(opts[k])) fail(`--${k} must be YYYY-MM-DD`);
      const l = await lookups();
      const p = new URLSearchParams({ page_size: String(take(opts.take, 10, 25)), ordering: q ? '-score' : '-created' });
      if (q) p.set('query', q);
      if (opts.tag) p.set('tags__id__all', String(idByName(l.tags, opts.tag, 'tag')));
      if (opts.type) p.set('document_type__id', String(idByName(l.types, opts.type, 'document type')));
      if (opts.from) p.set('correspondent__id', String(idByName(l.corr, opts.from, 'correspondent')));
      if (opts.after) p.set('created__date__gt', opts.after);
      if (opts.before) p.set('created__date__lt', opts.before);
      const res = await get(`/documents/?${p}`);
      return { query: q || undefined, count: res.count ?? 0, documents: ((res.results ?? []) as any[]).map((d) => describe(d, l)) };
    }
    case 'show': {
      const id = Number(rest[0]);
      if (!Number.isInteger(id) || id <= 0) fail('usage: show <id> [--chars 4000]');
      const [d, l] = await Promise.all([get(`/documents/${id}/`), lookups()]);
      const chars = take(opts.chars, 4000, 20000);
      const text = String(d.content ?? '');
      return { ...describe(d, l), pages: d.page_count ?? undefined, text: text.slice(0, chars), truncated: text.length > chars || undefined };
    }
    case 'recent': {
      const l = await lookups();
      const res = await get(`/documents/?page_size=${take(opts.take, 10, 25)}&ordering=-added`);
      return { documents: ((res.results ?? []) as any[]).map((d) => describe(d, l)) };
    }
    case 'tags':
    case 'types':
    case 'correspondents': {
      const kind = cmd === 'types' ? 'document_types' : cmd;
      return { [cmd]: [...(await names(get, kind as any)).values()].sort((a, b) => a.localeCompare(b)) };
    }
    default:
      return fail('commands: search, show, recent, tags, types, correspondents');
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
