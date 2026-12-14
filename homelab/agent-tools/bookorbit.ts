#!/usr/bin/env bun
/**
 * BookOrbit: ebook and audiobook requests for the family, made by a parent. The OneCLI proxy adds
 * the API key (owner's account, scoped to requesting, auto-approve and managing requests), so this
 * tool holds no secret. A request is filed in the named person's name and lands in that person's own
 * library. Parents' requests are approved by BookOrbit itself; one for a child is approved by this
 * tool right after filing, because a parent asked for it.
 *
 *   bun bookorbit.ts search <title...> [--author <name>] [--kind audiobook|ebook] [--for <first name>]
 *   bun bookorbit.ts has <title...> [--author <name>] [--for <first name>]   what the family libraries
 *                                                already hold (all libraries, or that person's)
 *   bun bookorbit.ts request <provider> <providerId> --for <first name> --kind audiobook|ebook|both
 *   bun bookorbit.ts reading [--search <words>] [--take 15]   this person's own reading history
 *                                                (personal assistants only: needs their own key)
 *   bun bookorbit.ts pending                     requests waiting for a parent
 *   bun bookorbit.ts recent [--take 10]          latest requests and where they are
 *   bun bookorbit.ts approve <requestId>         only when a parent asks
 *   bun bookorbit.ts decline <requestId>         only when a parent asks (pending requests)
 *   bun bookorbit.ts cancel <requestId>          only when a parent asks (approved, not yet in the library)
 *   bun bookorbit.ts releases <requestId> [--refresh yes]       ranked downloads for a request
 *   bun bookorbit.ts grab <requestId> <indexerId> <guid>        download the release a parent chose
 *   bun bookorbit.ts link <requestId>            after a Shelfmark download, close the request with
 *                                                the file in the person's Library Dock
 *   bun bookorbit.ts check <requestId>           one line {"state": "done"|"failed"|"pending", "detail"} (for
 *       followups.ts --check). An approved request whose Shelfmark file is in the Library Dock is linked first.
 *       A failed download is retried with the next good release (see retryFailed): then the state stays
 *       "pending" with `retried`. When nothing is left to try it is "failed" with `tryShelfmark`
 *       (plus `readOnly` when this key cannot start BookOrbit downloads, so no retry was possible).
 *   bun bookorbit.ts watch [--state <file>]      pre-task gate: wakes the agent only when a request reached
 *       the library, needs a check or failed since the last check. Prints one line {"wakeAgent": bool,
 *       "data": {...}}. State: --state, $BOOKORBIT_WATCH_STATE or /workspace/agent/state/bookorbit-watch.json.
 *       The first run only records what is there. `link` marks its request as seen, so a Shelfmark
 *       download that was already announced is not announced twice.
 *
 * After a request is approved the tool looks for releases: one scoring AUTO_GRAB_SCORE or more is
 * grabbed straight away, otherwise the top three come back as `choices` (or `tryShelfmark`).
 *
 * Before filing, the tool checks the person's own library: a format they already have is not
 * requested again (for "both", only the missing half is filed).
 *
 * Store listings whose title or author uses lookalike letters (knock-offs) are hidden from search
 * and refused for a request; nothing can be downloaded for them.
 *
 * Config: bookorbit.json next to this file: {"url": "...", "people": {"<first name>": {"userId": N,
 * "libraryId": N}}, "preferredFormats"?: {"ebook": [...], "audiobook": [...]}} (default epub; m4b, m4a). $BOOKORBIT_URL overrides the url. Output is JSON.
 */

import { loadPerson, lockFor } from './person.ts';

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
type Kind = 'audiobook' | 'ebook';
export type Person = { userId: number; libraryId: number };
export type Config = { url: string; people: Record<string, Person>; preferredFormats?: Partial<Record<Kind, string[]>>; only?: string };

/** BookOrbit scores a preferred format 12 points (another usable format 6), so these lift releases
 * toward the auto-grab score; other formats are still allowed. Override in bookorbit.json. */
export const PREFERRED_FORMATS: Record<Kind, string[]> = { ebook: ['epub'], audiobook: ['m4b', 'm4a'] };
const prefs = (cfg: Config, kind: Kind) => cfg.preferredFormats?.[kind] ?? PREFERRED_FORMATS[kind];

export const STATUS: Record<string, string> = {
  pending: 'waiting for a parent',
  approved: 'approved, looking for a download',
  searching: 'looking for a download',
  grabbed: 'download found',
  downloading: 'downloading',
  importing: 'adding to the library',
  needs_review: 'downloaded, needs a check in BookOrbit',
  available: 'in the library',
  failed: 'failed',
  rejected: 'declined',
  cancelled: 'cancelled',
};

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

const norm = (s?: string) =>
  (s ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
const short = (s?: string, n = 160) => {
  const t = (s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
/**
 * Knock-off store listings spell a real title or author with lookalike letters (Cyrillic "е" in a
 * Latin word, a combining overlay such as "r̴"). Indexers then search for gibberish and nothing is
 * ever found, so such a listing is hidden from search and refused for a request.
 */
export function lookalike(...texts: (string | undefined)[]): boolean {
  return texts.some((t) => {
    if (!t) return false;
    if (/[\u0334-\u0338]/.test(t)) return true;
    return t.split(/\s+/).some((w) => /[A-Za-z]/.test(w) && /[\u0370-\u03ff\u0400-\u04ff]/.test(w));
  });
}
const candLookalike = (c: any) => lookalike(c?.title ?? c?.displayTitle, ...(c?.authors ?? []));

const intOrNull = (v: unknown) => {
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 ? n : null;
};

export function makeClient(base: string, fetchImpl: Fetch) {
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetchImpl(`${base}/api/v1${path}`, {
      method,
      headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { message: text.slice(0, 300) };
    }
    if (!res.ok) {
      const msg = Array.isArray(data?.message) ? data.message.join('; ') : (data?.message ?? data?.error ?? 'error');
      fail(`BookOrbit ${method} ${path.split('?')[0]} -> ${res.status}: ${msg}`);
    }
    return data;
  };
  /** The search answers as a server-sent event stream; read it to the end (or the time limit). */
  const stream = async (path: string, timeoutMs: number): Promise<any[]> => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    const out: any[] = [];
    try {
      const res = await fetchImpl(`${base}/api/v1${path}`, { headers: { Accept: 'text/event-stream' }, signal: ctl.signal });
      if (!res.ok) fail(`BookOrbit GET ${path.split('?')[0]} -> ${res.status}`);
      const text = await readAll(res, ctl.signal);
      for (const event of text.split('\n\n')) {
        const lines = event.split('\n');
        const name = lines.find((l) => l.startsWith('event:'))?.slice(6).trim();
        const data = lines.find((l) => l.startsWith('data:'));
        if (!data || (name && name !== 'message')) continue;
        try {
          const c = JSON.parse(data.slice(5).trim());
          if (c?.provider && c?.providerId) out.push(c);
        } catch {}
      }
    } finally {
      clearTimeout(timer);
    }
    return out;
  };
  return {
    get: (p: string) => call('GET', p),
    post: (p: string, b?: unknown) => call('POST', p, b ?? {}),
    stream,
  };
}
type Client = ReturnType<typeof makeClient>;

/** Everything the stream sent before it closed or the time ran out. */
async function readAll(res: Response, signal: AbortSignal): Promise<string> {
  if (!res.body) return await res.text();
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let text = '';
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      text += dec.decode(value, { stream: true });
    }
  } catch (e) {
    if (!signal.aborted) throw e;
  }
  return text;
}

export function loadConfig(person = loadPerson()): Config {
  if (person?.bookorbit) {
    const b = person.bookorbit;
    const url = process.env.BOOKORBIT_URL || b.url;
    if (!url) fail('no BookOrbit URL: set "bookorbit.url" in person.json');
    const name = person.name.trim().toLowerCase().split(/\s+/)[0];
    return { url, people: { [name]: { userId: b.userId, libraryId: b.libraryId } }, preferredFormats: b.preferredFormats, only: person.name };
  }
  const fs = require('node:fs');
  let cfg: Partial<Config> = {};
  try {
    cfg = JSON.parse(fs.readFileSync(new URL('./bookorbit.json', import.meta.url), 'utf8'));
  } catch {}
  const url = process.env.BOOKORBIT_URL || cfg.url;
  if (!url) fail('no BookOrbit URL: set BOOKORBIT_URL or "url" in bookorbit.json');
  return { url: url!, people: cfg.people ?? {}, preferredFormats: cfg.preferredFormats };
}

export function findPerson(cfg: Config, name: string): Person & { name: string } {
  const want = norm(name).split(' ')[0];
  const key = Object.keys(cfg.people).find((k) => norm(k) === want);
  if (!key) fail(`no family member "${name}" in bookorbit.json (known: ${Object.keys(cfg.people).join(', ')})`);
  return { name: key!, ...cfg.people[key!] };
}

export function describe(r: any) {
  return {
    requestId: r.id,
    title: r.title,
    authors: (r.authors ?? []).join(', '),
    kind: r.mediaKind,
    for: r.requesterName ?? r.requesterUsername,
    library: r.targetLibraryName ?? undefined,
    requested: r.createdAt?.slice(0, 10),
    status: STATUS[r.status] ?? r.status,
    reason: r.status === 'failed' || r.status === 'rejected' ? (r.statusReason ?? r.decisionNote ?? undefined) : undefined,
    pairedWith: r.companionRequestId ?? undefined,
  };
}

/** Title without store padding or a trailing series tag: "Walk the Wire (Amos Decker Book 6)" becomes "Walk the Wire". */
export function baseTitle(t: string) {
  return cleanTitle(t).replace(/\s*[([][^)\]]*[)\]]\s*$/, '').trim() || cleanTitle(t);
}

/** Store padding that indexers never use: "Title: A Novel (Unabridged)" becomes "Title". */
export function cleanTitle(t?: string) {
  return (t ?? '')
    .replace(/\s*[([](un)?abridged( edition)?[)\]]\s*$/i, '')
    .replace(/\s*:\s*a novel\s*$/i, '')
    .trim();
}

export function workPayload(c: any) {
  return {
    title: cleanTitle(c.title ?? c.displayTitle),
    subtitle: c.subtitle ?? null,
    authors: c.authors ?? [],
    seriesName: c.seriesName ?? null,
    seriesIndex: intOrNull(c.seriesIndex),
    isbn10: c.isbn10 ?? null,
    isbn13: c.isbn13 ?? null,
    publishedYear: c.publishedYear ?? null,
    coverUrl: typeof c.coverUrl === 'string' && /^https?:\/\//.test(c.coverUrl) ? c.coverUrl : null,
    providerKey: c.provider,
    providerId: String(c.providerId),
    metadataSources: [],
  };
}

const AUDIO_FORMATS = new Set(['m4b', 'mp3', 'm4a', 'opus', 'ogg', 'flac']);

/**
 * Which formats the person already has of this book in their own library: 'ebook', 'audiobook'.
 * BookOrbit only checks this itself for accounts with "see own requested books" on, so the tool
 * looks first and never downloads a copy the person already has.
 */
export async function ownedKinds(c: Client, libraryId: number, title: string, author?: string): Promise<Set<Kind>> {
  const want = norm(cleanTitle(title));
  const surname = norm(author).split(' ').pop() ?? '';
  const hits = (await c.get(`/books/search?${new URLSearchParams({ q: cleanTitle(title) })}`)) ?? [];
  const kinds = new Set<Kind>();
  for (const b of Array.isArray(hits) ? hits : (hits.items ?? [])) {
    if (b.libraryId !== libraryId || norm(cleanTitle(b.title)) !== want) continue;
    if (surname && !norm((b.authors ?? []).join(' ')).split(' ').includes(surname)) continue;
    for (const f of b.formats ?? []) kinds.add(AUDIO_FORMATS.has(String(f).toLowerCase()) ? 'audiobook' : 'ebook');
  }
  return kinds;
}

/** BookOrbit's own auto-grab threshold; a release at or above it is grabbed without asking. */
export const AUTO_GRAB_SCORE = 80;
const GRABBABLE = new Set(['approved', 'searching', 'failed']);

const idArg = (v: string | undefined, usage: string) => {
  const id = Number(v);
  if (!Number.isInteger(id) || id <= 0) fail(`usage: ${usage}`);
  return id;
};

export function rankReleases(list: any[]) {
  return list.filter((r) => !r.alreadyGrabbed).sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
}

export function describeRelease(r: any) {
  return {
    indexerId: r.indexerId,
    guid: r.guid,
    title: short(r.title, 120),
    indexer: r.indexerName,
    format: r.format || (r.formats ?? []).join('/') || undefined,
    sizeMB: r.sizeBytes ? Math.round(r.sizeBytes / 1e6) : undefined,
    seeders: r.seeders ?? undefined,
    language: r.language ?? undefined,
    score: r.score,
    profileMismatch: r.profileMismatch ? true : undefined,
  };
}

/**
 * After approval: look for releases, grab the best one if it scores at least AUTO_GRAB_SCORE,
 * otherwise hand back the top three for a parent to choose (or none, so Shelfmark can be tried).
 * A search failure is reported, never thrown, so the request itself still counts as filed.
 */
export async function fetchFor(c: Client, req: any): Promise<Record<string, unknown>> {
  if (!GRABBABLE.has(req.status)) return {};
  try {
    const res = await c.get(`/admin/book-requests/${req.id}/releases`);
    const ranked = rankReleases(res.releases ?? []);
    const best = ranked[0];
    if (best && (best.score ?? 0) >= AUTO_GRAB_SCORE) {
      const g = await c.post(`/admin/book-requests/${req.id}/grab`, { indexerId: best.indexerId, releaseGuid: best.guid });
      const after = g.request ?? g;
      return { grabbed: describeRelease(best), status: STATUS[after.status] ?? after.status };
    }
    if (!ranked.length) {
      if (candLookalike(req))
        return { download: 'no releases found', fakeListing: 'the title or author uses lookalike letters; decline this request and request again from a clean search result' };
      return { download: 'no releases found', tryShelfmark: true };
    }
    return { download: 'choose a release', choices: ranked.slice(0, 3).map(describeRelease) };
  } catch (e: any) {
    return { download: `release search failed: ${e.message}` };
  }
}

/** A failed download is retried with another release scoring at least this, whose title names the book. */
export const RETRY_MIN_SCORE = 50;
/** Releases tried per request (the first download included) before giving up on BookOrbit. */
export const RETRY_MAX_GRABS = 3;

/**
 * After a failed download (a bad or incomplete file): grab the best release not tried yet, if its
 * title names the book and it scores at least RETRY_MIN_SCORE, up to RETRY_MAX_GRABS in all.
 * Returns what was grabbed, or why nothing was (then Shelfmark is next).
 */
export async function retryFailed(c: Client, req: any): Promise<{ grabbed?: any; why?: string; readOnly?: boolean }> {
  try {
    const res = await c.get(`/admin/book-requests/${req.id}/releases?refresh=true`);
    const all = res.releases ?? [];
    if (all.filter((r: any) => r.alreadyGrabbed).length >= RETRY_MAX_GRABS) return { why: `${RETRY_MAX_GRABS} downloads already tried` };
    const want = norm(baseTitle(req.title));
    const best = rankReleases(all).find((r) => (r.score ?? 0) >= RETRY_MIN_SCORE && norm(r.title).includes(want));
    if (!best) return { why: 'no other good release' };
    await c.post(`/admin/book-requests/${req.id}/grab`, { indexerId: best.indexerId, releaseGuid: best.guid });
    return { grabbed: describeRelease(best) };
  } catch (e: any) {
    const readOnly = /read-only|-> 403/.test(e.message);
    return { why: readOnly ? 'this BookOrbit key cannot start downloads (read-only)' : `retry failed: ${e.message}`, readOnly: readOnly || undefined };
  }
}

/**
 * The ISBN in a query, if the query is only an ISBN: a barcode read off a book ("978-0-316-...",
 * "ISBN 0316381993"). Checks the check digit so a phone number or a year is not taken for one.
 */
export function isbnOf(q: string): string | null {
  const d = q.replace(/^\s*isbn(-1[03])?:?/i, '').replace(/[\s-]/g, '').toUpperCase();
  if (/^97[89]\d{10}$/.test(d)) {
    const sum = [...d].reduce((a, ch, i) => a + Number(ch) * (i % 2 ? 3 : 1), 0);
    return sum % 10 === 0 ? d : null;
  }
  if (/^\d{9}[\dX]$/.test(d)) {
    const sum = [...d].reduce((a, ch, i) => a + (ch === 'X' ? 10 : Number(ch)) * (10 - i), 0);
    return sum % 11 === 0 ? d : null;
  }
  return null;
}

async function search(c: Client, cfg: Config, q: string, opts: Record<string, string>) {
  const kind = (opts.kind ?? 'audiobook') as Kind;
  if (kind !== 'audiobook' && kind !== 'ebook') fail('--kind must be audiobook or ebook');
  const isbn = isbnOf(q);
  const qs = new URLSearchParams(isbn ? { isbn, mediaKind: kind, resultsPerProvider: '5' } : { title: q, mediaKind: kind, resultsPerProvider: '5' });
  if (opts.author) qs.set('author', opts.author);
  const raw = await c.stream(`/metadata-fetch/stream?${qs}`, 25_000);
  const seen = new Set<string>();
  const picks: any[] = [];
  let hidden = 0;
  for (const r of raw) {
    if (r.mediaKind && r.mediaKind !== kind) continue;
    if (candLookalike(r)) {
      hidden++;
      continue;
    }
    const key = `${norm(r.title ?? r.displayTitle)}|${norm(r.authors?.[0])}`;
    if (seen.has(key)) continue;
    seen.add(key);
    picks.push(r);
    if (picks.length >= 6) break;
  }
  let avail: any[] = [];
  if (picks.length) {
    try {
      avail = await c.post('/book-requests/availability', {
        items: picks.map((p) => ({
          title: p.title ?? p.displayTitle,
          mediaKind: kind,
          author: p.authors?.[0],
          isbn13: p.isbn13,
          providerKey: p.provider,
          providerId: String(p.providerId),
        })),
      });
    } catch {}
  }
  const person = opts.for ? findPerson(cfg, opts.for) : null;
  const owned: Set<Kind>[] = person
    ? await Promise.all(picks.map((p) => ownedKinds(c, person.libraryId, p.title ?? p.displayTitle, p.authors?.[0]).catch(() => new Set<Kind>())))
    : [];
  return {
    query: q,
    isbn: isbn ?? undefined,
    kind,
    for: person?.name,
    hiddenLookalikes: hidden || undefined,
    results: picks.map((p, i) => ({
      provider: p.provider,
      providerId: String(p.providerId),
      title: p.title ?? p.displayTitle,
      authors: (p.authors ?? []).join(', '),
      year: p.publishedYear ?? null,
      series: p.seriesName ? `${p.seriesName}${p.seriesIndex != null ? ` #${p.seriesIndex}` : ''}` : undefined,
      narrators: kind === 'audiobook' && p.narrators?.length ? p.narrators.join(', ') : undefined,
      hours: p.durationSeconds ? Math.round(p.durationSeconds / 360) / 10 : undefined,
      inAFamilyLibrary: avail[i]?.ownedBookId ? true : undefined,
      inTheirLibrary: owned[i]?.size ? [...owned[i]] : undefined,
      alreadyRequested: avail[i]?.existingRequestId ? (STATUS[avail[i].existingRequestStatus] ?? avail[i].existingRequestStatus) : undefined,
      about: short(p.description),
    })),
  };
}

const WATCH_FINAL = new Set(['available', 'needs_review', 'failed']);
const watchFile = (opts: Record<string, string>) =>
  opts.state ?? process.env.BOOKORBIT_WATCH_STATE ?? '/workspace/agent/state/bookorbit-watch.json';

async function readWatch(file: string): Promise<Record<string, string> | undefined> {
  const fs = await import('node:fs');
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')).seen;
  } catch {
    return undefined;
  }
}

async function writeWatch(file: string, seen: Record<string, string>) {
  const fs = await import('node:fs');
  const path = await import('node:path');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ checked: new Date().toISOString(), seen }));
}

export async function main(argv: string[], fetchImpl: Fetch = fetch, cfg: Config = loadConfig()) {
  const { pos, opts } = parseArgs(argv);
  if (cfg.only) lockFor(opts, cfg.only);
  const c = makeClient(cfg.url.replace(/\/+$/, ''), fetchImpl);
  const [cmd, ...rest] = pos;
  // A personal assistant lists only its own person's requests (their account can manage everyone's).
  const mine = cfg.only ? `&requesterUserId=${findPerson(cfg, cfg.only).userId}` : '';

  switch (cmd) {
    case 'search': {
      const q = rest.join(' ').trim();
      if (!q) fail('usage: search <title or ISBN> [--author <name>] [--kind audiobook|ebook] [--for <first name>]');
      return search(c, cfg, q, opts);
    }
    case 'has': {
      const q = rest.join(' ').trim();
      if (!q) fail('usage: has <title> [--author <name>] [--for <first name>]');
      const person = opts.for ? findPerson(cfg, opts.for) : null;
      const hits = (await c.get(`/books/search?${new URLSearchParams({ q })}`)) ?? [];
      const surname = norm(opts.author).split(' ').pop() ?? '';
      const books = (Array.isArray(hits) ? hits : (hits.items ?? []))
        .filter((b: any) => !person || b.libraryId === person.libraryId)
        .filter((b: any) => !surname || norm((b.authors ?? []).join(' ')).split(' ').includes(surname))
        .slice(0, 10)
        .map((b: any) => {
          const formats: string[] = (b.formats ?? []).map((f: string) => String(f).toLowerCase());
          return {
            title: b.title,
            authors: (b.authors ?? []).join(', '),
            library: b.libraryName ?? b.libraryId,
            ebook: formats.some((f) => !AUDIO_FORMATS.has(f)) || undefined,
            audiobook: formats.some((f) => AUDIO_FORMATS.has(f)) || undefined,
            formats: formats.join(', '),
            series: b.seriesName ?? undefined,
          };
        });
      return { query: q, for: person?.name, found: books.length > 0, books };
    }
    case 'request': {
      const [provider, providerId] = rest;
      if (!provider || !providerId) fail('usage: request <provider> <providerId> --for <name> --kind audiobook|ebook|both');
      const kind = opts.kind;
      if (kind !== 'audiobook' && kind !== 'ebook' && kind !== 'both') fail('--kind audiobook|ebook|both is required');
      if (!opts.for) fail('--for <first name> is required (who the book is for)');
      const person = findPerson(cfg, opts.for);
      const cand = await c.get(`/metadata-fetch/lookup?${new URLSearchParams({ provider, id: providerId })}`);
      if (!cand) fail(`no book ${provider}:${providerId} (search again)`);
      if (candLookalike(cand)) fail('that listing spells the title or author with lookalike letters (a knock-off); pick another search result');
      const work = { ...workPayload(cand), userId: person.userId };
      let libraryCheck: string | undefined;
      const owned = await ownedKinds(c, person.libraryId, work.title, work.authors[0]).catch((e) => {
        libraryCheck = `could not check ${person.name}'s library first: ${e.message}`;
        return new Set<Kind>();
      });
      const wanted: Kind[] = kind === 'both' ? ['ebook', 'audiobook'] : [kind];
      const missing = wanted.filter((k) => !owned.has(k));
      const have = wanted.filter((k) => owned.has(k));
      const alreadyHas = have.length ? `${person.name} already has the ${have.join(' and ')} in their library` : undefined;
      if (!missing.length) return { done: false, for: person.name, title: work.title, alreadyInLibrary: have, reason: alreadyHas };
      // A parent asked, so a request that BookOrbit parks for approval (a child has no
      // auto-approve) is approved straight away. The approval keeps the child's own library.
      const settle = async (res: any) => {
        let req = res.request;
        if (req.status === 'pending' && !res.subscribed) {
          const a = await c.post(`/admin/book-requests/${req.id}/approve`, {});
          req = a.request ?? a;
        }
        return { ...describe(req), joinedExisting: res.subscribed || undefined, ...(await fetchFor(c, req)) };
      };
      if (missing.length === 2) {
        const half = (k: Kind) => ({ targetLibraryId: person.libraryId, preferredFormats: prefs(cfg, k) });
        const r = await c.post('/book-requests/pairs', { ...work, ebook: half('ebook'), audiobook: half('audiobook') });
        return { done: true, for: person.name, libraryCheck, ebook: await settle(r.ebook), audiobook: await settle(r.audiobook) };
      }
      const only = missing[0];
      const r = await c.post('/book-requests', { ...work, mediaKind: only, targetLibraryId: person.libraryId, preferredFormats: prefs(cfg, only) });
      return { done: true, ...(await settle(r)), alreadyInLibrary: have.length ? have : undefined, note: alreadyHas, libraryCheck };
    }
    case 'reading': {
      if (!cfg.only) fail('reading works only in a personal assistant (its own BookOrbit key)');
      const me = await c.get('/auth/me');
      const own = findPerson(cfg, cfg.only);
      if (me?.id !== own.userId) fail(`BookOrbit is not connected with ${cfg.only}'s own key yet, so their reading history is not available`);
      const take = Math.min(Math.max(Number(opts.take ?? 15) || 15, 1), 50);
      const qs = new URLSearchParams({ limit: String(take), offset: '0' });
      if (opts.search) qs.set('search', opts.search);
      const res = await c.get(`/reading-history?${qs}`);
      const reads = ((res.items ?? []) as any[]).map((r) => ({
        title: r.title,
        authors: (r.authors ?? []).join(', ') || undefined,
        series: r.seriesName ? `${r.seriesName}${r.seriesIndex ? ` #${r.seriesIndex}` : ''}` : undefined,
        format: r.format ?? undefined,
        outcome: r.outcome,
        started: r.startedOn ?? undefined,
        finished: r.endedOn ?? undefined,
        progress: r.progressPercent != null ? `${Math.round(r.progressPercent)}%` : undefined,
        rating: r.rating ?? undefined,
      }));
      return { total: res.total ?? reads.length, reads, note: 'only what BookOrbit tracked (its reader, Kobo, KOReader); books read elsewhere are missing' };
    }
    case 'pending': {
      const res = await c.get(`/admin/book-requests?status=pending&limit=20&sortBy=createdAt&sortDir=desc${mine}`);
      return { pending: (res.items ?? []).map(describe) };
    }
    case 'recent': {
      const take = Math.min(Math.max(Number(opts.take ?? 10) || 10, 1), 30);
      const res = await c.get(`/admin/book-requests?limit=${take}&sortBy=createdAt&sortDir=desc${mine}`);
      return { recent: (res.items ?? []).map(describe) };
    }
    case 'approve':
    case 'decline': {
      const id = Number(rest[0]);
      if (!Number.isInteger(id) || id <= 0) fail(`usage: ${cmd} <requestId>`);
      const r = await c.post(`/admin/book-requests/${id}/${cmd === 'approve' ? 'approve' : 'reject'}`, {});
      const req = r.request ?? r;
      return { done: true, ...describe(req), ...(cmd === 'approve' ? await fetchFor(c, req) : {}) };
    }
    case 'cancel': {
      const id = idArg(rest[0], 'cancel <requestId>');
      const r = await c.post(`/book-requests/${id}/cancel`, { deleteFiles: false });
      return { done: true, ...describe(r.request ?? r) };
    }
    case 'releases': {
      const id = idArg(rest[0], 'releases <requestId>');
      const res = await c.get(`/admin/book-requests/${id}/releases${opts.refresh === 'yes' ? '?refresh=true' : ''}`);
      return { requestId: id, releases: rankReleases(res.releases ?? []).slice(0, 5).map(describeRelease) };
    }
    case 'grab': {
      const id = idArg(rest[0], 'grab <requestId> <indexerId> <guid>');
      const indexerId = Number(rest[1]);
      const guid = rest.slice(2).join(' ');
      if (!Number.isInteger(indexerId) || !guid) fail('usage: grab <requestId> <indexerId> <guid> (from releases)');
      const r = await c.post(`/admin/book-requests/${id}/grab`, { indexerId, releaseGuid: guid });
      return { done: true, ...describe(r.request ?? r) };
    }
    case 'link': {
      // After a Shelfmark download: close the request with the downloaded book. BookOrbit's
      // auto-file moves dock files into the library within moments, so look in the Library Dock
      // first and then in the person's library.
      const id = idArg(rest[0], 'link <requestId>');
      const req = await c.get(`/book-requests/${id}`);
      if (req.status === 'available') return { done: true, already: true, ...describe(req) };
      const short = baseTitle(req.title);
      const want = norm(short);
      const same = (t?: string) => {
        const n = norm(baseTitle(t ?? ''));
        return n === want || n.startsWith(`${want} `) || norm(t ?? '').includes(want);
      };
      const qs = new URLSearchParams({ search: short, limit: '20', sort: 'createdAt', order: 'desc' });
      const files = (await c.get(`/book-dock/files?${qs}`)).items ?? [];
      const since = Date.parse(req.createdAt);
      const fresh = (f: any) =>
        Date.parse(f.createdAt) >= since - 60_000 &&
        [f.selectedMetadata?.title, f.fetchedMetadata?.title, f.embeddedMetadata?.title, f.fileName].some(same);
      let hit = files.find((f: any) => (req.targetLibraryId == null || f.targetLibraryId === req.targetLibraryId) && fresh(f));
      if (!hit && req.targetLibraryId != null) {
        // Shelfmark saves into a person's dock (e.g. a Family request downloaded as the owner), so the
        // file targets that person's library: point it at the request's library before filing.
        // Only a file still waiting in the Dock: one already filed belongs to someone else's library.
        hit = files.find((f: any) => f.status !== 'filed' && fresh(f));
        if (hit) await c.post('/book-dock/files/set-target', { fileIds: [hit.id], targetLibraryId: req.targetLibraryId });
      }
      const note = opts.note ?? 'Downloaded with Shelfmark';
      let r: any;
      let found: Record<string, unknown>;
      if (hit) {
        r = await c.post(`/admin/book-requests/${id}/fulfill`, { bookDockFileId: hit.id, note });
        found = { dockFile: hit.fileName, dockStatus: hit.status };
      } else {
        const hits = (await c.get(`/books/search?${new URLSearchParams({ q: short })}`)) ?? [];
        const audio = req.mediaKind === 'audiobook';
        const book = (Array.isArray(hits) ? hits : (hits.items ?? [])).find(
          (b: any) =>
            (req.targetLibraryId == null || b.libraryId === req.targetLibraryId) &&
            same(b.title) &&
            (b.formats ?? []).some((f: string) => AUDIO_FORMATS.has(String(f).toLowerCase()) === audio),
        );
        if (!book) return { done: false, ...describe(req), reason: 'not in the Library Dock or the library yet' };
        r = await c.post(`/admin/book-requests/${id}/fulfill`, { matchedBookId: book.id, note });
        found = { libraryBook: book.id };
      }
      const seen = await readWatch(watchFile(opts));
      if (seen) await writeWatch(watchFile(opts), { ...seen, [String(id)]: (r.request ?? r).status ?? 'available' });
      return { done: true, ...found, ...describe(r.request ?? r) };
    }
    case 'check': {
      const id = idArg(rest[0], 'check <requestId>');
      let req = await c.get(`/book-requests/${id}`);
      if (!WATCH_FINAL.has(req.status) && !['rejected', 'cancelled', 'pending'].includes(req.status)) {
        const linked: any = await main(['link', String(id), ...(opts.state ? ['--state', opts.state] : [])], fetchImpl, cfg).catch(() => undefined);
        if (linked?.done) req = { ...req, status: 'available' };
      }
      const d = describe(req);
      const name = `${d.title} (${d.kind}, for ${d.for})`;
      if (req.status === 'available' || req.status === 'needs_review') return { state: 'done', detail: `${name}: ${d.status}` };
      if (req.status === 'failed') {
        const why = d.reason ? ` (${d.reason})` : '';
        const r = await retryFailed(c, req);
        if (r.grabbed) return { state: 'pending', detail: `${name}: download failed${why}, retrying with ${r.grabbed.title}`, retried: r.grabbed };
        return { state: 'failed', detail: `${name}: failed${why}; ${r.why}`, tryShelfmark: true, readOnly: r.readOnly };
      }
      if (['rejected', 'cancelled'].includes(req.status)) return { state: 'failed', detail: `${name}: ${d.status}${d.reason ? ` (${d.reason})` : ''}` };
      return { state: 'pending', detail: `${name}: ${d.status}` };
    }
    case 'watch': {
      const file = watchFile(opts);
      const prev = await readWatch(file);
      const res = await c.get(`/admin/book-requests?limit=30&sortBy=createdAt&sortDir=desc${mine}`);
      const seen: Record<string, string> = { ...(prev ?? {}) };
      const finished: any[] = [];
      for (const r of res.items ?? []) {
        const id = String(r.id);
        const was = prev?.[id];
        if (prev && WATCH_FINAL.has(r.status) && was !== r.status && !(was && WATCH_FINAL.has(was) && r.status !== 'failed')) {
          finished.push(describe(r));
        }
        seen[id] = r.status;
      }
      await writeWatch(file, seen);
      return { wakeAgent: finished.length > 0, data: { finished } };
    }
    default:
      return fail('usage: search | has | request | reading | pending | recent | approve | decline | cancel | releases | grab | link | watch (see the header of bookorbit.ts)');
  }
}

if (import.meta.main) {
  main(process.argv.slice(2))
    .then((out) => console.log(['watch', 'check'].includes(process.argv[2]) ? JSON.stringify(out) : JSON.stringify(out, null, 2)))
    .catch((e) => {
      console.error(`error: ${e.message}`);
      process.exit(1);
    });
}
