#!/usr/bin/env bun
/**
 * Podcast Inbox: turn an article, pasted text or a YouTube video into an episode in this person's
 * private podcast feed (they listen in Overcast). Articles and text are read aloud by a local voice.
 *
 *   bun podcast.ts add <url> [--voice <id>] [--review]      article link (read aloud) or YouTube video
 *   bun podcast.ts text --title <title> [--file <path>] [--voice <id>] [--review]
 *                                                           text from --file, else stdin
 *   bun podcast.ts status <episode id>                      ready yet? duration, any error
 *   bun podcast.ts recent [--take 10]                       latest episodes in their feed
 *   bun podcast.ts voices                                   voice ids, and the default
 *   bun podcast.ts feed                                     their secret feed link (add once in Overcast)
 *
 * --review leaves an article or text as a draft to edit in the dashboard instead of reading it aloud
 * straight away. Config: `podcast.url` and `podcast.feedId` in person.json ($PODCAST_URL overrides).
 */

import { loadPerson } from './person.ts';

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
type Config = { url: string; feedId: string };

const fail = (msg: string): never => {
  throw new Error(msg);
};

export function parseArgs(argv: string[]): { pos: string[]; opts: Record<string, string> } {
  const pos: string[] = [];
  const opts: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--review') opts.review = '1';
    else if (a.startsWith('--')) {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) fail(`${a} needs a value`);
      opts[a.slice(2)] = v;
      i++;
    } else pos.push(a);
  }
  return { pos, opts };
}

export function loadConfig(person = loadPerson()): Config {
  const url = process.env.PODCAST_URL || person?.podcast?.url;
  const feedId = person?.podcast?.feedId;
  if (!url || !feedId) fail('Podcast Inbox is not set up for this person: add "podcast": {"url", "feedId"} to person.json');
  return { url: url!.replace(/\/+$/, ''), feedId: feedId! };
}

const YOUTUBE = /^https?:\/\/(www\.|m\.|music\.)?(youtube\.com|youtu\.be)\//i;
const STATUS: Record<string, string> = {
  queued: 'queued',
  processing: 'in progress',
  draft: 'draft: review it in the Podcast Inbox dashboard, then narrate',
  ready: 'ready in the feed',
  failed: 'failed',
};

function client(cfg: Config, f: Fetch) {
  return async (path: string, method = 'GET', body?: unknown) => {
    const res = await f(`${cfg.url}${path}`, {
      method,
      headers: { 'X-Inbox-Request': '1', 'Content-Type': 'application/json', Accept: 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) fail(typeof data.detail === 'string' ? data.detail : `Podcast Inbox answered ${res.status}`);
    return data;
  };
}

const minutes = (s?: number | null) => (s ? Math.max(1, Math.round(s / 60)) : undefined);

function describe(e: any, job?: any) {
  return {
    id: e.id,
    title: e.title,
    kind: e.kind,
    status: STATUS[e.status] ?? e.status,
    minutes: minutes(e.duration),
    voice: e.voice ?? undefined,
    progress: job && ['queued', 'running', 'retry'].includes(job.state) ? job.progress : undefined,
    error: job && ['failed', 'retry'].includes(job.state) ? String(job.error ?? '').slice(-300) : undefined,
  };
}

async function readText(opts: Record<string, string>): Promise<string> {
  if (opts.file) return require('node:fs').readFileSync(opts.file, 'utf8');
  if (process.stdin.isTTY) return '';
  return await new Response(Bun.stdin.stream()).text();
}

export async function main(argv: string[], f: Fetch = fetch, cfg: Config = loadConfig(), stdin?: string) {
  const { pos, opts } = parseArgs(argv);
  const api = client(cfg, f);
  const [cmd, ...rest] = pos;
  const voice = opts.voice || undefined;
  const narrate = !opts.review;

  switch (cmd) {
    case 'add': {
      const url = rest[0];
      if (!url || !/^https?:\/\//i.test(url)) fail('usage: add <article or YouTube URL> [--voice <id>] [--review]');
      const youtube = YOUTUBE.test(url);
      const r = await api('/api/episodes', 'POST', youtube ? { kind: 'youtube', url, feed: cfg.feedId } : { kind: 'article', url, feed: cfg.feedId, voice, narrate });
      return {
        id: r.id,
        added: youtube ? 'YouTube video: downloading the audio' : narrate ? 'article: extracting, then reading it aloud' : 'article: extracting into a draft to review',
        next: 'it shows up in their Podcast Inbox feed in Overcast when ready; check with `status <id>`',
      };
    }
    case 'text': {
      const text = (stdin ?? (await readText(opts))).trim();
      if (!opts.title || !text) fail('usage: text --title <title> [--file <path>] [--voice <id>] [--review]  (text from --file or stdin)');
      if (text.length > 150_000) fail('text is longer than 150,000 characters; send a shorter part');
      const r = await api('/api/episodes', 'POST', { kind: 'text', title: opts.title, text, feed: cfg.feedId, voice, narrate });
      return { id: r.id, added: narrate ? 'text: reading it aloud' : 'text: saved as a draft to review', words: text.split(/\s+/).length };
    }
    case 'status': {
      const id = rest[0] || fail('usage: status <episode id>');
      const state = await api('/api/state');
      const e = (state.episodes ?? []).find((x: any) => x.id === id && String(x.feed_ids ?? '').split(',').includes(cfg.feedId));
      if (!e) fail('no such episode in their feed');
      return describe(e, (state.jobs ?? []).find((j: any) => j.entity_id === e.id));
    }
    case 'recent': {
      const n = Math.min(Math.max(Number(opts.take ?? 10) || 10, 1), 50);
      const state = await api('/api/state');
      const mine = (state.episodes ?? []).filter((e: any) => String(e.feed_ids ?? '').split(',').includes(cfg.feedId));
      return {
        episodes: mine.slice(0, n).map((e: any) => describe(e, (state.jobs ?? []).find((j: any) => j.entity_id === e.id))),
      };
    }
    case 'voices': {
      const v = await api('/api/voices');
      return { default: v.default, voices: (v.voices ?? []).map((x: any) => `${x.id}: ${x.name} (${x.language}, ${x.gender})`) };
    }
    case 'feed': {
      const state = await api('/api/state');
      const feed = (state.feeds ?? []).find((x: any) => x.id === cfg.feedId) ?? fail('their feed no longer exists in Podcast Inbox');
      return { title: feed.title, url: feed.url, howTo: 'In Overcast: + → Add URL, paste this link. It is secret: share it only with them.' };
    }
    default:
      fail('commands: add, text, status, recent, voices, feed');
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
