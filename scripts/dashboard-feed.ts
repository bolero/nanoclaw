/**
 * Dashboard feed for the app's Today and Ops boards.
 *
 * Host-side collector, run every few minutes (systemd timer / launchd). It reads
 * sources through the same private config as the brokers (home.yaml `dashboard`)
 * and writes one JSON file the app channel serves to the people allowed to see
 * each board (GET /v1/dashboard). Agents are not involved and never see this file.
 *
 *   Today: weather (Open-Meteo, no key), today's and this week's events from the
 *          configured calendars (Google grants held by the broker, read scope).
 *   Ops:   service health (Gatus API), alerts from the last 24 h (alerts.db),
 *          pending approvals and scheduled tasks (via `ncl`, never the DB).
 *
 * Every section is collected independently; a failing source becomes a section
 * with `error` so the rest of the board still shows.
 *
 *   pnpm exec tsx scripts/dashboard-feed.ts [--out data/app-channel/dashboard.json] [--print]
 */
import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';

import Database from 'better-sqlite3';

import { GoogleTokens } from './google-broker.js';
import { type HomeConfig, loadHomeConfig } from './home-config.js';
import { collectExtraOpsSections, loadOpsSources } from './ops-collectors.js';

const execFileAsync = promisify(execFile);
const CAL = 'https://www.googleapis.com/calendar/v3';

/** relay-server's name for the bridge at `task_bridges.reminders_url` (the only one this feed reads). */
const REMINDERS_BRIDGE = 'm4_remctl';

export type RowStatus = 'ok' | 'warn' | 'bad' | 'info';

export interface Row {
  /** Stable key the app acts on (a shopping row's id is its Reminders list name, a due reminder's its UUID). */
  id?: string;
  /** The Reminders bridge that holds the row's reminder; sent back with Complete. */
  bridge?: typeof REMINDERS_BRIDGE;
  title: string;
  detail?: string;
  status?: RowStatus;
  time?: string;
  /** Opens the item in its own app (iPhone): https, omnifocus: or x-apple-reminderkit: only. */
  url?: string;
}

export interface DashEvent {
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  calendar: string;
  /** Short calendar name for display (dashboard.calendar_labels), else the calendar id. */
  label?: string;
  location?: string;
  /** Google Calendar link for the event. */
  url?: string;
  /** Multi-day all-day event shown once: the last day, e.g. "until Fri 27 Nov". */
  until?: string;
  /** The entries behind an event found more than once (other calendars, a changed stay); absent when there is one. */
  sources?: EventSource[];
  /** The merged entries end at different times; the latest end is the one shown. */
  endsDiffer?: boolean;
}

export interface EventSource {
  title: string;
  start: string;
  end: string;
  /** Calendar name for display. */
  label: string;
  until?: string;
}

export interface DashDay {
  date: string;
  label: string;
  events: DashEvent[];
  /** One line of work blocks for the day, e.g. "Alex busy 7:30–8:30, 4:00–5:30". */
  busy?: string;
}

const LINK_SCHEMES = /^(https:\/\/|omnifocus:\/\/\/task\/|x-apple-reminderkit:\/\/)/;
/** A link the app may open, or undefined. */
export function safeUrl(u: unknown): string | undefined {
  return typeof u === 'string' && u.length <= 500 && LINK_SCHEMES.test(u) && !/\s/.test(u) ? u : undefined;
}

/** Carrier tracking page for a tracking number, when the carrier is known. */
export function trackingUrl(carrier: string | undefined, tracking: string | undefined): string | undefined {
  if (!tracking || !/^[A-Za-z0-9]{8,40}$/.test(tracking)) return undefined;
  const c = (carrier ?? '').toLowerCase();
  const t = encodeURIComponent(tracking);
  if (c.includes('ups') || /^1Z/i.test(tracking)) return `https://www.ups.com/track?tracknum=${t}`;
  if (c.includes('usps')) return `https://tools.usps.com/go/TrackConfirmAction?tLabels=${t}`;
  if (c.includes('fedex')) return `https://www.fedex.com/fedextrack/?trknbr=${t}`;
  if (c.includes('dhl')) return `https://www.dhl.com/us-en/home/tracking.html?tracking-id=${t}`;
  return undefined;
}

export type Section =
  | { id: string; kind: 'weather'; title: string; error?: string; weather?: Weather }
  | {
      id: string;
      kind: 'events';
      title: string;
      error?: string;
      days?: DashDay[];
    }
  | { id: string; kind: 'rows'; title: string; error?: string; summary?: string; rows?: Row[] };

export interface Weather {
  label: string;
  temperature: number;
  code: number;
  text: string;
  high: number;
  low: number;
  unit: string;
}

export interface Board {
  id: 'today' | 'ops';
  title: string;
  audience: string[];
  sections: Section[];
}

export interface DashboardFile {
  version: 1;
  generatedAt: string;
  timezone: string;
  boards: Board[];
}

// ---- time helpers (install timezone) ------------------------------------------------------

/** YYYY-MM-DD of `d` in `tz`. */
export function localDate(d: Date, tz: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(
    d,
  );
}

/** UTC instant of local midnight for a YYYY-MM-DD date in `tz`. */
export function localMidnight(date: string, tz: string): Date {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  let guess = Date.UTC(y, m - 1, d);
  // Two passes settle DST: shift by the zone offset observed at the guess.
  for (let i = 0; i < 2; i++) {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      })
        .formatToParts(new Date(guess))
        .map((p) => [p.type, p.value]),
    );
    const asLocal = Date.UTC(+parts.year!, +parts.month! - 1, +parts.day!, +parts.hour!, +parts.minute!);
    guess -= asLocal - Date.UTC(y, m - 1, d);
  }
  return new Date(guess);
}

export function addDays(date: string, n: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

// ---- Today ---------------------------------------------------------------------------------

const WEATHER_TEXT: Record<number, string> = {
  0: 'Clear',
  1: 'Mostly clear',
  2: 'Partly cloudy',
  3: 'Overcast',
  45: 'Fog',
  48: 'Fog',
  51: 'Light drizzle',
  53: 'Drizzle',
  55: 'Heavy drizzle',
  61: 'Light rain',
  63: 'Rain',
  65: 'Heavy rain',
  71: 'Light snow',
  73: 'Snow',
  75: 'Heavy snow',
  80: 'Showers',
  81: 'Showers',
  82: 'Heavy showers',
  95: 'Thunderstorm',
  96: 'Thunderstorm',
  99: 'Thunderstorm',
};

export async function collectWeather(
  cfg: NonNullable<HomeConfig['dashboard']>['weather'],
  fetchFn = fetch,
): Promise<Section> {
  const section: Section = { id: 'weather', kind: 'weather', title: 'Weather' };
  if (!cfg) return { ...section, error: 'no location configured' };
  if (cfg.provider === 'nws') return { ...section, weather: await nwsWeather(cfg, fetchFn) };
  const url =
    `https://api.open-meteo.com/v1/forecast?latitude=${cfg.latitude}&longitude=${cfg.longitude}` +
    '&current=temperature_2m,weather_code&daily=temperature_2m_max,temperature_2m_min&forecast_days=1&timezone=auto' +
    (cfg.unit === 'fahrenheit' ? '&temperature_unit=fahrenheit' : '');
  const res = await fetchFn(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) return { ...section, error: `weather service ${res.status}` };
  const j = (await res.json()) as {
    current?: { temperature_2m?: number; weather_code?: number };
    current_units?: { temperature_2m?: string };
    daily?: { temperature_2m_max?: number[]; temperature_2m_min?: number[] };
  };
  const code = j.current?.weather_code ?? -1;
  return {
    ...section,
    weather: {
      label: cfg.label,
      temperature: Math.round(j.current?.temperature_2m ?? NaN),
      code,
      text: WEATHER_TEXT[code] ?? '—',
      high: Math.round(j.daily?.temperature_2m_max?.[0] ?? NaN),
      low: Math.round(j.daily?.temperature_2m_min?.[0] ?? NaN),
      unit: j.current_units?.temperature_2m ?? '°C',
    },
  };
}

/** Map a National Weather Service short forecast to the WMO-style code the app draws icons from. */
export function nwsCode(text: string): number {
  const t = text.toLowerCase();
  if (t.includes('thunder')) return 95;
  if (t.includes('snow') || t.includes('flurr') || t.includes('sleet')) return 73;
  if (t.includes('drizzle')) return 53;
  if (t.includes('rain') || t.includes('shower')) return 63;
  if (t.includes('fog') || t.includes('haze') || t.includes('smoke')) return 45;
  if (t.includes('partly') || t.includes('mostly sunny') || t.includes('mostly clear')) return 2;
  if (t.includes('cloudy') || t.includes('overcast')) return 3;
  if (t.includes('sunny') || t.includes('clear')) return 0;
  return -1;
}

/** US National Weather Service (api.weather.gov): free, no key, US locations only. */
async function nwsWeather(
  cfg: NonNullable<NonNullable<HomeConfig['dashboard']>['weather']>,
  fetchFn: typeof fetch,
): Promise<Weather> {
  const headers = { 'user-agent': 'nanoclaw-dashboard', accept: 'application/geo+json' };
  const get = async <T>(url: string): Promise<T> => {
    const res = await fetchFn(url, { headers, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`weather service ${res.status}`);
    return (await res.json()) as T;
  };
  const points = await get<{ properties?: { forecast?: string; forecastHourly?: string } }>(
    `https://api.weather.gov/points/${cfg.latitude.toFixed(4)},${cfg.longitude.toFixed(4)}`,
  );
  const units = cfg.unit === 'celsius' ? '?units=si' : '';
  if (!points.properties?.forecast || !points.properties.forecastHourly) throw new Error('location not covered by NWS');
  type Period = { temperature: number; temperatureUnit: string; shortForecast: string; isDaytime: boolean };
  const [hourly, daily] = await Promise.all([
    get<{ properties?: { periods?: Period[] } }>(points.properties.forecastHourly + units),
    get<{ properties?: { periods?: Period[] } }>(points.properties.forecast + units),
  ]);
  const now = hourly.properties?.periods?.[0];
  const periods = daily.properties?.periods ?? [];
  const day = periods.find((p) => p.isDaytime);
  const night = periods.find((p) => !p.isDaytime);
  const text = now?.shortForecast ?? '—';
  return {
    label: cfg.label,
    temperature: now?.temperature ?? NaN,
    code: nwsCode(text),
    text,
    high: day?.temperature ?? NaN,
    low: night?.temperature ?? NaN,
    unit: `°${now?.temperatureUnit ?? (cfg.unit === 'celsius' ? 'C' : 'F')}`,
  };
}

interface GEvent {
  summary?: string;
  htmlLink?: string;
  status?: string;
  location?: string;
  start?: { date?: string; dateTime?: string };
  end?: { date?: string; dateTime?: string };
}

/** Reads one configured calendar's events between two instants with the account's read scope. */
export class CalendarReader {
  private ids = new Map<string, string>();
  constructor(
    private cfg: HomeConfig,
    private tokens: { token(account: string, scope: string): Promise<string> },
    private fetchFn: typeof fetch = fetch,
  ) {}

  private async get<T>(account: string, scope: string, url: string): Promise<T> {
    const token = await this.tokens.token(account, scope);
    const res = await this.fetchFn(url, { headers: { authorization: `Bearer ${token}` }, redirect: 'error' });
    if (!res.ok) throw new Error(`Google API error ${res.status}`);
    return (await res.json()) as T;
  }

  async events(calendarId: string, from: Date, to: Date): Promise<DashEvent[]> {
    const cal = this.cfg.calendars.find((c) => c.id === calendarId);
    if (!cal) throw new Error(`unknown calendar ${calendarId}`);
    const scopes = this.cfg.google_accounts.find((a) => a.id === cal.account)?.scopes ?? [];
    const scope = scopes.includes('calendar.readonly') ? 'calendar.readonly' : 'calendar.events.owned';
    let gid = cal.calendar;
    if (gid !== 'primary' && !gid.includes('@')) {
      const key = `${cal.account}/${gid}`;
      if (!this.ids.has(key)) {
        const list = await this.get<{ items?: Array<{ id: string; summary?: string; summaryOverride?: string }> }>(
          cal.account,
          'calendar.calendarlist.readonly',
          `${CAL}/users/me/calendarList?maxResults=250`,
        );
        const hit = (list.items ?? []).filter((c) => c.summaryOverride === gid || c.summary === gid);
        if (hit.length !== 1) throw new Error(`calendar "${gid}" not found`);
        this.ids.set(key, hit[0]!.id);
      }
      gid = this.ids.get(key)!;
    }
    const params = new URLSearchParams({
      singleEvents: 'true',
      orderBy: 'startTime',
      maxResults: '100',
      timeMin: from.toISOString(),
      timeMax: to.toISOString(),
    });
    const res = await this.get<{ items?: GEvent[] }>(
      cal.account,
      scope,
      `${CAL}/calendars/${encodeURIComponent(gid)}/events?${params}`,
    );
    return (res.items ?? [])
      .filter((e) => e.status !== 'cancelled')
      .map((e) => ({
        title: (e.summary ?? '(no title)').slice(0, 200),
        start: e.start?.dateTime ?? e.start?.date ?? '',
        end: e.end?.dateTime ?? e.end?.date ?? '',
        allDay: !e.start?.dateTime,
        calendar: calendarId,
        ...(e.location ? { location: e.location.slice(0, 200) } : {}),
        ...(safeUrl(e.htmlLink) ? { url: e.htmlLink } : {}),
      }));
  }
}

export interface BusyOptions {
  /** Original event titles that mark work blocks, lower-case (e.g. "blocked time"). */
  titles: string[];
  /** Line prefix, e.g. "Alex busy". */
  label: string;
  /** Only blocks that start before `before` or end after `after` (HH:MM, local); both unset = all. */
  before?: string;
  after?: string;
}

const dayLabel = (date: string) =>
  new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' }).format(
    new Date(`${date}T12:00:00Z`),
  );

/** "[Merryhill]: Thanksgiving Holiday | No School" -> "Thanksgiving Holiday · No School". */
export function cleanTitle(title: string): string {
  return title
    .replace(/^\s*\[[^\]]{1,40}\]\s*:?\s*/, '')
    .replace(/\s+\|\s+/g, ' · ')
    .trim();
}

/** Local HH:MM of an instant, and a short "4:05" / "16:05" style label. */
function hhmm(iso: string, tz: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(iso));
}
function timeParts(iso: string, tz: string): { t: string; ampm: string } {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).formatToParts(
    new Date(iso),
  );
  const get = (k: string) => parts.find((p) => p.type === k)?.value ?? '';
  return { t: `${get('hour')}:${get('minute')}`, ampm: get('dayPeriod').toLowerCase() };
}
/** "7:30–9:15am", "11:30am–1:00pm". */
export function timeRange(startIso: string, endIso: string, tz: string): string {
  const a = timeParts(startIso, tz);
  const b = timeParts(endIso, tz);
  return `${a.t}${a.ampm === b.ampm ? '' : a.ampm}–${b.t}${b.ampm}`;
}

/** What an event is about: no leading emoji, "Stay at"-style booking prefix, case or punctuation. */
export function eventSubject(title: string): string {
  const words = title
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
    .trim();
  return words.replace(/^(stay at|hotel stay at|reservation at|flight to) /, '') || title.trim().toLowerCase();
}

/**
 * Show an event once when several entries mean the same thing: same subject, and either the same start time
 * or, for all-day events, overlapping dates (a booking mail and an assistant both add a hotel stay; a changed
 * stay leaves its old dates behind). The merged event keeps the plainest title and spans every entry.
 */
export function mergeDuplicates(events: DashEvent[]): DashEvent[] {
  const out: Array<{ subject: string; shown: DashEvent; entries: DashEvent[] }> = [];
  const byStart = (a: DashEvent, b: DashEvent) => Date.parse(a.start) - Date.parse(b.start);
  for (const e of [...events].sort(byStart)) {
    const subject = eventSubject(e.title);
    const same = out.find(
      (o) =>
        o.subject === subject &&
        o.shown.allDay === e.allDay &&
        (e.allDay ? e.start < o.shown.end : Date.parse(e.start) === Date.parse(o.shown.start)),
    );
    if (!same) {
      out.push({ subject, shown: e, entries: [e] });
      continue;
    }
    const { shown } = same;
    same.entries.push(e);
    const plainest = e.title.length < shown.title.length ? e : shown;
    const location = [shown.location, e.location].sort((a, b) => (b?.length ?? 0) - (a?.length ?? 0))[0];
    same.shown = {
      ...plainest,
      ...(location ? { location } : {}),
      start: shown.start,
      end: Date.parse(e.end) > Date.parse(shown.end) ? e.end : shown.end,
    };
  }
  return out.map(({ shown, entries }) => {
    const distinct = new Map(entries.map((e) => [`${e.calendar}|${e.title}|${e.start}|${e.end}`, e]));
    if (distinct.size < 2) return shown;
    const list = [...distinct.values()];
    return {
      ...shown,
      sources: list.map((e) => ({
        title: e.title,
        start: e.start,
        end: e.end,
        label: e.label ?? e.calendar,
        ...(e.allDay && addDays(e.end, -1) > e.start ? { until: `until ${dayLabel(addDays(e.end, -1))}` } : {}),
      })),
      ...(new Set(list.map((e) => Date.parse(e.end))).size > 1 ? { endsDiffer: true } : {}),
    };
  });
}

/**
 * Group events into Today / Tomorrow / weekday buckets for the next 7 days. Multi-day all-day events
 * show once (on the first day in range) with `until`; the same event from two calendars shows once (mergeDuplicates);
 * work blocks (busy.titles) become one `busy` line per day instead of events.
 */
export function bucketEvents(
  events: DashEvent[],
  today: string,
  tz: string,
  opts: { busy?: BusyOptions; originalTitle?: (e: DashEvent) => string } = {},
): DashDay[] {
  const days: DashDay[] = [];
  for (let i = 0; i < 7; i++) {
    const date = addDays(today, i);
    const label =
      i === 0
        ? 'Today'
        : i === 1
          ? 'Tomorrow'
          : new Intl.DateTimeFormat('en-GB', {
              timeZone: 'UTC',
              weekday: 'long',
              day: 'numeric',
              month: 'short',
            }).format(new Date(`${date}T12:00:00Z`));
    days.push({ date, label, events: [] });
  }
  const busyBlocks = new Map<string, Array<{ start: string; end: string }>>();
  const kept: DashEvent[] = [];
  for (const e of events) {
    const startDate = e.allDay ? e.start : localDate(new Date(e.start), tz);
    const original = (opts.originalTitle?.(e) ?? e.title).trim().toLowerCase();
    if (opts.busy && !e.allDay && opts.busy.titles.includes(original)) {
      const b = opts.busy;
      const inWindow =
        (!b.before && !b.after) || (b.before && hhmm(e.start, tz) < b.before) || (b.after && hhmm(e.end, tz) > b.after);
      if (inWindow) busyBlocks.set(startDate, [...(busyBlocks.get(startDate) ?? []), { start: e.start, end: e.end }]);
      continue;
    }
    kept.push(e);
  }
  for (const e of mergeDuplicates(kept)) {
    const startDate = e.allDay ? e.start : localDate(new Date(e.start), tz);
    if (e.allDay) {
      // All-day events span [start, end): show on the first covered day in range, with the last day.
      const last = addDays(e.end, -1);
      const first = days.find((d) => d.date >= startDate && d.date <= last);
      if (first) first.events.push(last > first.date ? { ...e, until: `until ${dayLabel(last)}` } : e);
    } else {
      days.find((d) => d.date === startDate)?.events.push(e);
    }
  }
  for (const d of days) {
    d.events.sort((a, b) => Number(b.allDay) - Number(a.allDay) || Date.parse(a.start) - Date.parse(b.start));
    const blocks = (busyBlocks.get(d.date) ?? []).sort((a, b) => a.start.localeCompare(b.start));
    // Merge back-to-back or overlapping blocks.
    const merged: Array<{ start: string; end: string }> = [];
    for (const blk of blocks) {
      const prev = merged[merged.length - 1];
      if (prev && Date.parse(blk.start) <= Date.parse(prev.end)) {
        if (Date.parse(blk.end) > Date.parse(prev.end)) prev.end = blk.end;
      } else merged.push({ ...blk });
    }
    if (merged.length && opts.busy)
      d.busy = `${opts.busy.label} ${merged.map((m) => timeRange(m.start, m.end, tz)).join(', ')}`;
  }
  return days;
}

export async function collectEvents(
  cfg: HomeConfig,
  reader: CalendarReader,
  tz: string,
  now = new Date(),
  calendarIds?: string[],
): Promise<Section> {
  const section: Section = { id: 'events', kind: 'events', title: 'Calendar' };
  const ids = calendarIds ?? cfg.dashboard?.today_calendars ?? [];
  const today = localDate(now, tz);
  const from = localMidnight(today, tz);
  const to = localMidnight(addDays(today, 7), tz);
  const all: DashEvent[] = [];
  const errors: string[] = [];
  for (const id of ids) {
    try {
      all.push(...(await reader.events(id, from, to)));
    } catch (e) {
      errors.push(`${id}: ${(e as Error).message}`);
    }
  }
  const titles = cfg.dashboard?.event_titles ?? {};
  const labels = cfg.dashboard?.calendar_labels ?? {};
  const originals = new WeakMap<DashEvent, string>();
  const shown = all.map((e) => {
    const alias = titles[e.title.trim().toLowerCase()];
    const out: DashEvent = {
      ...e,
      title: alias ?? cleanTitle(e.title),
      ...(labels[e.calendar] ? { label: labels[e.calendar] } : {}),
    };
    originals.set(out, e.title);
    return out;
  });
  const b = cfg.dashboard?.busy;
  const days = bucketEvents(shown, today, tz, {
    originalTitle: (e) => originals.get(e) ?? e.title,
    ...(b
      ? { busy: { titles: b.titles.map((t) => t.toLowerCase()), label: b.label, before: b.before, after: b.after } }
      : {}),
  });
  return { ...section, days, ...(errors.length ? { error: errors.join('; ') } : {}) };
}

// ---- Tasks (per person, read-only through the bridges) -----------------------------------

/**
 * Minimal MCP client for one tool call over Streamable HTTP: initialize (keeping a session id when
 * the server issues one), then tools/call. Accepts JSON or SSE responses. Returns structuredContent,
 * else the first text block parsed as JSON.
 */
export async function mcpCall(
  url: string,
  key: string,
  tool: string,
  args: Record<string, unknown>,
  fetchFn: typeof fetch = fetch,
): Promise<unknown> {
  let session: string | null = null;
  const post = async (body: object): Promise<{ res: Response; msg: Record<string, unknown> | null }> => {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'x-caller-key': key,
        ...(session ? { 'mcp-session-id': session } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    if (res.status === 202 || res.status === 204) return { res, msg: null };
    const text = await res.text();
    if (!res.ok) throw new Error(`${tool}: bridge ${res.status}${text ? ` ${text.slice(0, 120)}` : ''}`);
    const payloads = (res.headers.get('content-type') ?? '').includes('text/event-stream')
      ? text
          .split('\n')
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trim())
      : [text];
    const msgs = payloads.filter(Boolean).map((p) => JSON.parse(p) as Record<string, unknown>);
    return { res, msg: msgs.find((m) => 'id' in m) ?? msgs[msgs.length - 1] ?? null };
  };
  const init = await post({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'nanoclaw-dashboard', version: '1' },
    },
  });
  session = init.res.headers.get('mcp-session-id');
  if (session) await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const { msg } = await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool, arguments: args } });
  if (!msg) throw new Error(`${tool}: empty response`);
  if (msg.error) throw new Error(`${tool}: ${(msg.error as { message?: string }).message ?? 'error'}`);
  const result = msg.result as {
    structuredContent?: unknown;
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
  };
  const text = result.content?.find((c) => c.type === 'text')?.text ?? '';
  if (result.isError) throw new Error(`${tool}: ${text.slice(0, 160)}`);
  if (result.structuredContent !== undefined) {
    const sc = result.structuredContent as Record<string, unknown>;
    // FastMCP wraps non-object returns as {result: …}.
    return Object.keys(sc).length === 1 && 'result' in sc ? sc.result : sc;
  }
  return JSON.parse(text);
}

export interface TaskBridges {
  key: string;
  remindersUrl?: string;
  omnifocusUrl?: string;
}

/** Due-date label and urgency relative to today (install timezone). */
function dueRow(due: string | null | undefined, today: string, tz: string): { status: RowStatus; when: string } {
  if (!due) return { status: 'info', when: '' };
  const day = /^\d{4}-\d{2}-\d{2}$/.test(due) ? due : localDate(new Date(due), tz);
  if (day < today) return { status: 'bad', when: 'overdue' };
  if (day === today) {
    const timed = !/^\d{4}-\d{2}-\d{2}$/.test(due);
    const t = timed
      ? new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit' }).format(new Date(due))
      : '';
    return { status: 'warn', when: t ? `today ${t}` : 'today' };
  }
  return { status: 'info', when: day };
}

export async function collectTasks(
  want: { omnifocus: boolean; reminders: 'all' | string[] },
  listNames: Map<string, string>,
  bridges: TaskBridges | null,
  tz: string,
  now = new Date(),
  fetchFn: typeof fetch = fetch,
): Promise<Section> {
  const section: Section = { id: 'tasks', kind: 'rows', title: 'Due and overdue' };
  if (!bridges) return { ...section, error: 'no dashboard bridge key (run bridge-policy.ts add-dashboard-key)' };
  const today = localDate(now, tz);
  const rows: Array<Row & { sort: string }> = [];
  const errors: string[] = [];

  if (want.omnifocus && bridges.omnifocusUrl) {
    try {
      const seen = new Set<string>();
      for (const filter of [{ overdue: true }, { dueToday: true }]) {
        const r = (await mcpCall(
          bridges.omnifocusUrl,
          bridges.key,
          'filter_tasks',
          { ...filter, limit: 25 },
          fetchFn,
        )) as {
          tasks?: Array<{ id: string; name: string; dueDate?: string | null; projectName?: string | null }>;
        };
        for (const t of r.tasks ?? []) {
          if (seen.has(t.id)) continue;
          seen.add(t.id);
          const d = dueRow(t.dueDate, today, tz);
          rows.push({
            title: t.name,
            detail: ['OmniFocus', t.projectName, d.when].filter(Boolean).join(' · '),
            status: d.status,
            time: t.dueDate ?? undefined,
            ...(/^[A-Za-z0-9_.-]{1,64}$/.test(t.id) ? { url: `omnifocus:///task/${t.id}` } : {}),
            sort: t.dueDate ?? '9',
          });
        }
      }
    } catch (e) {
      errors.push(`OmniFocus: ${(e as Error).message.split('\n')[0]}`);
    }
  }

  const listFilter = want.reminders === 'all' ? null : new Set(want.reminders.map((id) => listNames.get(id) ?? id));
  if ((want.reminders === 'all' || want.reminders.length) && bridges.remindersUrl) {
    try {
      const r = (await mcpCall(
        bridges.remindersUrl,
        bridges.key,
        'reminders_today',
        { include_overdue: true },
        fetchFn,
      )) as {
        items?: Array<{
          eventKitId?: string;
          title: string;
          list?: string;
          dueDate?: string;
          due?: string;
          completed?: boolean;
        }>;
      };
      for (const it of r.items ?? []) {
        if (it.completed) continue;
        if (listFilter && !listFilter.has(it.list ?? '')) continue;
        const due = it.dueDate ?? it.due;
        const d = dueRow(due, today, tz);
        rows.push({
          title: it.title,
          detail: ['Reminders', it.list === 'Reminders' ? '' : it.list, d.when].filter(Boolean).join(' · '),
          status: d.status,
          time: due,
          ...(it.eventKitId && /^[A-Za-z0-9-]{8,64}$/.test(it.eventKitId)
            ? {
                // The app offers Complete on any task row with an id, so only reminders get one (not OmniFocus).
                id: it.eventKitId,
                bridge: REMINDERS_BRIDGE,
                url: `x-apple-reminderkit://REMCDReminder/${it.eventKitId}`,
              }
            : {}),
          sort: due ?? '9',
        });
      }
    } catch (e) {
      errors.push(`Reminders: ${(e as Error).message.split('\n')[0]}`);
    }
  }

  rows.sort((a, b) => (a.status === b.status ? a.sort.localeCompare(b.sort) : a.status === 'bad' ? -1 : 1));
  const overdue = rows.filter((r) => r.status === 'bad').length;
  return {
    ...section,
    summary: rows.length ? `${rows.length - overdue} due today${overdue ? `, ${overdue} overdue` : ''}` : 'Nothing due',
    rows: rows.slice(0, 30).map(({ sort: _sort, ...row }) => row),
    ...(errors.length ? { error: errors.join('; ') } : {}),
  };
}

// ---- Ops -----------------------------------------------------------------------------------

interface GatusStatus {
  name: string;
  group?: string;
  results?: Array<{ success: boolean; timestamp: string }>;
}

/** What Gatus says right now: every endpoint name it checks, and the ones whose latest check failed. */
export interface GatusLive {
  checked: Set<string>;
  failing: Set<string>;
}

export async function fetchGatus(gatusUrl: string, fetchFn = fetch): Promise<GatusStatus[]> {
  const res = await fetchFn(`${gatusUrl}/api/v1/endpoints/statuses?page=1&pageSize=500`, {
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Gatus ${res.status}`);
  return (await res.json()) as GatusStatus[];
}

export function gatusLive(list: GatusStatus[]): GatusLive {
  const withResult = list.filter((s) => s.results?.length);
  return {
    checked: new Set(withResult.map((s) => s.name)),
    failing: new Set(withResult.filter((s) => !s.results![s.results!.length - 1]!.success).map((s) => s.name)),
  };
}

export function servicesSection(list: GatusStatus[], opts?: { excludeGroups?: string[] }): Section {
  const section: Section = { id: 'services', kind: 'rows', title: 'Services' };
  const excluded = new Set((opts?.excludeGroups ?? []).map((g) => g.toLowerCase()));
  const withResult = list.filter((s) => s.results?.length && !excluded.has((s.group ?? '').toLowerCase()));
  const failing = withResult.filter((s) => !s.results![s.results!.length - 1]!.success);
  return {
    ...section,
    summary: failing.length
      ? `${withResult.length - failing.length} of ${withResult.length} up`
      : `All ${withResult.length} up`,
    rows: failing
      .map((s) => ({
        title: s.name,
        detail: s.group,
        status: 'bad' as const,
        time: s.results![s.results!.length - 1]!.timestamp,
      }))
      .sort((a, b) => a.title.localeCompare(b.title)),
  };
}

export async function collectServices(gatusUrl: string | undefined, fetchFn = fetch): Promise<Section> {
  const section: Section = { id: 'services', kind: 'rows', title: 'Services' };
  if (!gatusUrl) return { ...section, error: 'no Gatus URL configured' };
  try {
    return servicesSection(await fetchGatus(gatusUrl, fetchFn));
  } catch (e) {
    return { ...section, error: friendlyError(e) };
  }
}

/**
 * Alerts from the last 24 h. Only an endpoint's newest alert can still be open, and a "triggered"
 * alert counts as open only until something confirms recovery: a later resolved/ok alert, or
 * (when `live` is given) Gatus's own latest check passing now. Gatus often sends no "resolved"
 * for short blips, so without the live check a 30-second restart would stay red for a day.
 * An endpoint Gatus does not check (Time Machine via push, backup reports) stays open until resolved.
 */
export function collectAlerts(dbFile: string, now = new Date(), live?: GatusLive | null): Section {
  const section: Section = { id: 'alerts', kind: 'rows', title: 'Alerts, last 24 h' };
  if (!fs.existsSync(dbFile)) return { ...section, error: 'no alerts database' };
  const db = new Database(dbFile, { readonly: true, fileMustExist: true });
  try {
    const since = new Date(now.getTime() - 86_400_000).toISOString();
    // gatus-webhook writes ISO-8601 UTC timestamps, so a string comparison is exact.
    const recent = db
      .prepare(
        `SELECT ts, endpoint, grp, status, description, outcome FROM alerts
          WHERE ts >= ? ORDER BY id DESC LIMIT 30`,
      )
      .all(since) as Array<{
      ts: string;
      endpoint: string;
      grp: string | null;
      status: string;
      description: string | null;
      outcome: string;
    }>;
    const seen = new Set<string>();
    let open = 0;
    const rows = recent.map((a) => {
      const newest = !seen.has(a.endpoint);
      seen.add(a.endpoint);
      let note = '';
      let bad = false;
      if (a.status === 'triggered') {
        if (!newest) note = 'recovered since';
        else if (live?.checked.has(a.endpoint) && !live.failing.has(a.endpoint)) note = 'recovered, Gatus up now';
        else bad = true;
      }
      if (bad) open++;
      return {
        title: a.endpoint,
        detail: [a.status, a.outcome === 'sent' ? '' : a.outcome, note, a.description]
          .filter(Boolean)
          .join(' · ')
          .slice(0, 200),
        status: bad ? ('bad' as const) : ('ok' as const),
        time: a.ts,
      };
    });
    return {
      ...section,
      summary: recent.length
        ? `${recent.length} in the last 24 h${open ? `, ${open} still open` : ', all recovered'}`
        : 'None in the last 24 h',
      rows,
    };
  } finally {
    db.close();
  }
}

type NclRunner = (args: string[]) => Promise<unknown>;

export function nclRunner(projectRoot: string): NclRunner {
  return async (args) => {
    const { stdout } = await execFileAsync(path.join(projectRoot, 'bin', 'ncl'), [...args, '--json'], {
      cwd: projectRoot,
      timeout: 20_000,
    });
    const parsed = JSON.parse(stdout) as { ok?: boolean; data?: unknown; error?: unknown };
    if (parsed.ok === false) throw new Error(`ncl ${args.join(' ')} failed`);
    return parsed.data ?? parsed;
  };
}

export async function collectApprovals(ncl: NclRunner): Promise<Section> {
  const section: Section = { id: 'approvals', kind: 'rows', title: 'Pending approvals' };
  const data = (await ncl(['approvals', 'list'])) as Array<Record<string, unknown>>;
  return {
    ...section,
    summary: data.length ? `${data.length} waiting` : 'Nothing waiting',
    rows: data.slice(0, 20).map((a) => ({
      title: String(a.title ?? a.action ?? 'Approval'),
      detail: String(a.action ?? ''),
      status: 'warn' as const,
      time: typeof a.created_at === 'string' ? a.created_at : undefined,
    })),
  };
}

/** "Evening brief. Follow the …" -> "Evening brief" */
export function taskTitle(prompt: string, seriesId?: string): string {
  const first = prompt.split(/[.\n]/)[0]?.trim() ?? '';
  if (first && first.length <= 60) return first;
  if (seriesId) {
    const base = seriesId.replace(/-[0-9a-f]{4}$/, '').replace(/-/g, ' ');
    return base.charAt(0).toUpperCase() + base.slice(1);
  }
  return first.slice(0, 57) + '…';
}

/** Latest entry of a task run log ("YYYY-MM-DD HH:MM — text", newest last). */
export function lastLogEntry(text: string): string | null {
  const entries = text.split(/\n(?=\d{4}-\d{2}-\d{2} \d{2}:\d{2} — )/);
  const last = entries[entries.length - 1]?.trim();
  return last ? last.replace(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} — /, '') : null;
}

/** Agents begin a scheduled run's summary with FAILED: or PARTIAL: when the job was not done. */
export function runOutcome(entry: string | null): { status: 'bad' | 'warn'; note: string } | null {
  const m = entry && /^\**\s*(FAILED|PARTIAL)\s*:?\**\s*:?\s*(.*)/is.exec(entry);
  if (!m) return null;
  const note = m[2].replace(/\s+/g, ' ').replace(/[*_`]/g, '').slice(0, 140);
  return { status: m[1].toUpperCase() === 'FAILED' ? 'bad' : 'warn', note: `${m[1].toLowerCase()}: ${note}` };
}

export type LogReader = (folder: string, logPath: string) => string | null;

export const groupLogReader =
  (groupsDir: string): LogReader =>
  (folder, logPath) => {
    if (!/^[a-z0-9][a-z0-9_-]*$/i.test(folder) || !/^tasks\/[\w.-]+\.md$/.test(logPath)) return null;
    try {
      const file = path.join(groupsDir, folder, logPath);
      const st = fs.statSync(file);
      const fd = fs.openSync(file, 'r');
      const len = Math.min(st.size, 8192);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, st.size - len);
      fs.closeSync(fd);
      return buf.toString('utf8');
    } catch {
      return null;
    }
  };

/**
 * Failed runs are counted over a series' whole life, so one old failure would keep it amber forever.
 * A failure matters while it is the newest run or under 24 h old. Without `last_failed` (older host), any count does.
 */
export function failureMatters(t: Record<string, unknown>, now = new Date()): boolean {
  if (!Number(t.failed_runs ?? 0)) return false;
  const failedAt = typeof t.last_failed === 'string' ? Date.parse(t.last_failed) : NaN;
  if (Number.isNaN(failedAt)) return true;
  const ranAt = typeof t.last_run === 'string' ? Date.parse(t.last_run) : NaN;
  return Number.isNaN(ranAt) || failedAt >= ranAt || now.getTime() - failedAt < 86_400_000;
}

export async function collectScheduledTasks(
  ncl: NclRunner,
  tz: string,
  readLog?: LogReader,
  now = new Date(),
): Promise<Section> {
  const section: Section = { id: 'tasks', kind: 'rows', title: 'Scheduled tasks' };
  const [tasks, groups] = (await Promise.all([ncl(['tasks', 'list']), ncl(['groups', 'list'])])) as [
    Array<Record<string, unknown>>,
    Array<{ id: string; name: string; folder?: string }>,
  ];
  const names = new Map(groups.map((g) => [g.id, g.name]));
  const folders = new Map(groups.map((g) => [g.id, g.folder ?? '']));
  const fmt = (iso: unknown) =>
    typeof iso === 'string'
      ? new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit' }).format(
          new Date(iso),
        )
      : '—';
  const active = tasks.filter((t) => t.status !== 'cancelled' && t.status !== 'completed');
  return {
    ...section,
    summary: `${active.length} scheduled`,
    rows: active
      .map((t) => {
        const failed = failureMatters(t, now) ? Number(t.failed_runs) : 0;
        const paused = t.status === 'paused';
        const folder = folders.get(String(t.agent_group_id));
        const log = readLog && folder && typeof t.log === 'string' ? readLog(folder, t.log) : null;
        const outcome = runOutcome(log ? lastLogEntry(log) : null);
        return {
          title: `${names.get(String(t.agent_group_id)) ?? 'agent'} · ${taskTitle(String(t.prompt ?? ''), t.series_id as string | undefined)}`,
          detail: `last ${fmt(t.last_run)} · next ${paused ? 'paused' : fmt(t.next_run ?? t.process_after)}${failed ? ` · ${failed} failed` : ''}${outcome ? ` · last run ${outcome.note}` : ''}`,
          status: (paused ? 'info' : (outcome?.status ?? (failed ? 'warn' : 'ok'))) as RowStatus,
          time: typeof t.last_run === 'string' ? t.last_run : undefined,
        };
      })
      .sort((a, b) => a.title.localeCompare(b.title)),
  };
}

// ---- assembly ------------------------------------------------------------------------------

/** Short, human error text: no stack, no command lines. */
export function friendlyError(e: unknown): string {
  const msg = (e as Error)?.message ?? String(e);
  if (/ncl\.sock|cannot reach NanoClaw host/i.test(msg)) return 'NanoClaw host not reachable';
  if (/needs_consent|needs consent/i.test(msg)) return msg.slice(0, 300);
  return msg.split('\n')[0]!.slice(0, 200);
}

async function guard(
  id: string,
  title: string,
  kind: Section['kind'],
  fn: () => Promise<Section> | Section,
): Promise<Section> {
  try {
    return await fn();
  } catch (e) {
    return { id, title, kind, error: friendlyError(e) } as Section;
  }
}

/**
 * A source that fails briefly (host restart, network blip) keeps showing its last good data,
 * marked with the error, instead of going blank.
 */
export function carryOver(section: Section, previous: Section | undefined, previousAt: string | undefined): Section {
  if (!section.error || !previous || previous.error) return section;
  const hasData =
    (previous.kind === 'rows' && previous.rows !== undefined) ||
    (previous.kind === 'events' && previous.days !== undefined) ||
    (previous.kind === 'weather' && previous.weather !== undefined);
  if (!hasData) return section;
  const when = previousAt ? ` (showing data from ${previousAt})` : '';
  return { ...previous, error: `${section.error}${when}` } as Section;
}

/** Packages found by the local mail review (data/mail-review/packages.json), for one person's Today. */
export function collectPackages(dir: string): { handle: string | null; section: Section | null } {
  let raw: { handle?: string; packages?: Array<Record<string, string | undefined>> };
  try {
    raw = JSON.parse(fs.readFileSync(path.join(dir, 'packages.json'), 'utf8'));
  } catch {
    return { handle: null, section: null };
  }
  const list = Array.isArray(raw) ? raw : (raw.packages ?? []);
  if (list.length === 0) return { handle: raw.handle ?? null, section: null };
  const label: Record<string, string> = {
    ordered: 'Ordered',
    shipped: 'Shipped',
    out_for_delivery: 'Out for delivery',
    delivered: 'Delivered',
    delayed: 'Delayed',
  };
  const rows: Row[] = list.map((p) => ({
    title:
      `${p.item && !/^not specified$/i.test(p.item) ? p.item : p.order ? `Order ${p.order}` : 'Package'} · ${p.from ?? ''}`.slice(
        0,
        80,
      ),
    detail: [label[p.status ?? ''] ?? 'In transit', p.carrier, p.eta ? `arrives ${p.eta}` : undefined]
      .filter(Boolean)
      .join(' · '),
    status: (p.status === 'delivered' ? 'ok' : p.status === 'delayed' ? 'warn' : 'info') as RowStatus,
    ...(p.eta ? { time: `${p.eta}T12:00:00.000Z` } : {}),
    ...(trackingUrl(p.carrier, p.tracking) ? { url: trackingUrl(p.carrier, p.tracking) } : {}),
  }));
  const coming = list.filter((p) => p.status !== 'delivered').length;
  return {
    handle: raw.handle ?? null,
    section: { id: 'packages', kind: 'rows', title: 'Packages', summary: `${coming} on the way`, rows },
  };
}

/** Per-person mail review folders (data/mail-review/<handle>/), plus the original single folder. */
export function mailReviewDirs(root: string): string[] {
  const out: string[] = [];
  if (fs.existsSync(path.join(root, 'health.json')) || fs.existsSync(path.join(root, 'packages.json'))) out.push(root);
  try {
    for (const e of fs.readdirSync(root, { withFileTypes: true }))
      if (e.isDirectory() && !e.name.startsWith('.')) out.push(path.join(root, e.name));
  } catch {
    /* no folder yet */
  }
  return out;
}

/** Health of the local mail review trial, for Ops: one row per reviewed mailbox. */
export function collectMailReview(root: string, now = new Date()): Section | null {
  const rows = mailReviewDirs(root)
    .map((d) => mailReviewRow(d, now))
    .filter((r): r is Row => r !== null);
  return rows.length ? { id: 'mail-review', kind: 'rows', title: 'Mail review', rows } : null;
}

function mailReviewRow(dir: string, now: Date): Row | null {
  let h: Record<string, unknown>;
  try {
    h = JSON.parse(fs.readFileSync(path.join(dir, 'health.json'), 'utf8'));
  } catch {
    return null;
  }
  const lastOk = typeof h.lastOk === 'string' ? Date.parse(h.lastOk) : 0;
  const staleMin = lastOk ? (now.getTime() - lastOk) / 60000 : Infinity;
  const status: RowStatus = staleMin > 120 ? 'bad' : h.ok ? 'ok' : 'warn';
  return {
    title: `${typeof h.handle === 'string' ? `${h.handle}: ` : ''}${h.reviewedToday ?? 0} emails reviewed today · ${h.packages ?? 0} packages`,
    detail: [
      h.avgSeconds ? `${h.avgSeconds} s per email on ${h.model}` : `model ${h.model}`,
      h.ok ? 'last run OK' : `last run: ${String(h.error ?? 'error').slice(0, 100)}`,
    ].join(' · '),
    status,
    ...(typeof h.lastRun === 'string' ? { time: h.lastRun } : {}),
  };
}

/** Ops row: how useful the week's suggestions, briefs and digests were (Useful / Not useful taps). */
export async function collectFeedback(ncl: NclRunner): Promise<Section> {
  const f = (await ncl(['app', 'feedback', '--days', '7'])) as {
    shown: number;
    useful: number;
    notUseful: number;
    hitRate: number | null;
    itemsTakenUp: number | null;
    senders: Array<{ sender: string; shown: number; useful: number; notUseful: number }>;
  };
  const pct = (x: number | null) => (x === null ? '–' : `${Math.round(x * 100)}%`);
  const rows: Row[] = [
    {
      title: `${f.useful} useful · ${f.notUseful} not useful · hit rate ${pct(f.hitRate)}`,
      detail: `${f.shown} suggestions, briefs and digests · items taken up ${pct(f.itemsTakenUp)}`,
      status: f.hitRate === null ? 'info' : f.hitRate >= 0.6 ? 'ok' : 'warn',
    },
    ...f.senders
      .filter((x) => x.useful + x.notUseful > 0)
      .map((x): Row => ({
        title: x.sender,
        detail: `${x.useful} useful · ${x.notUseful} not useful · ${x.shown} shown`,
        status: x.notUseful > x.useful ? 'warn' : 'ok',
      })),
  ];
  return { id: 'feedback', kind: 'rows', title: 'Suggestions, last 7 days', rows };
}

// ---- Family: shopping lists and the family plan (meals, activities and drivers) -------------

/** One row per shopping list: how many open items and the first few. Read-only bridge key. */
export async function collectShopping(
  lists: Array<{ id: string; name: string }>,
  bridges: TaskBridges | null,
  fetchFn: typeof fetch = fetch,
): Promise<Section> {
  const section: Section = { id: 'shopping', kind: 'rows', title: 'Shopping' };
  if (!bridges?.remindersUrl) return { ...section, error: 'no Reminders bridge configured' };
  const rows: Row[] = [];
  const errors: string[] = [];
  let total = 0;
  for (const l of lists) {
    try {
      const r = (await mcpCall(
        bridges.remindersUrl,
        bridges.key,
        'reminders_in_list',
        { list_name: l.name },
        fetchFn,
      )) as {
        items?: Array<{ title?: string }>;
      };
      const items = (r.items ?? []).map((i) => String(i.title ?? '').trim()).filter(Boolean);
      total += items.length;
      if (items.length)
        rows.push({
          id: l.name,
          title: l.name,
          detail: items.slice(0, 6).join(', ') + (items.length > 6 ? ', …' : ''),
          time: String(items.length),
          status: 'info',
          url: 'x-apple-reminderkit://',
        });
    } catch (e) {
      errors.push(`${l.name}: ${(e as Error).message.slice(0, 80)}`);
    }
  }
  return {
    ...section,
    summary: total ? `${total} item${total === 1 ? '' : 's'}` : 'Nothing to buy',
    rows,
    ...(errors.length ? { error: errors.join('; ') } : {}),
  };
}

export interface FamilyPlan {
  meals?: Record<string, Partial<Record<'breakfast' | 'lunch' | 'dinner' | 'snack', string>>>;
  drives?: Array<{
    id: string;
    date: string;
    time?: string;
    title: string;
    who?: string;
    drop?: string | null;
    pickup?: string | null;
    note?: string;
  }>;
}

const clip = (s: unknown, n: number) =>
  String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, n);

/** Meals and drives for today and tomorrow from the family agent's plan file (plain data, size-capped). */
const ROW_STATUS = new Set<RowStatus>(['ok', 'warn', 'bad', 'info']);

/**
 * Row sections written by a host script (dashboard.extra_sections). The file is untrusted input:
 * only rows sections are kept, ids are prefixed with `x-`, and text is clipped. A missing or bad
 * file shows nothing rather than failing the board.
 */
export function collectExtraSections(file: string): Section[] {
  let data: { sections?: unknown };
  try {
    const raw = fs.readFileSync(file, 'utf8');
    if (raw.length > 512 * 1024) throw new Error('too large');
    data = JSON.parse(raw) as { sections?: unknown };
  } catch {
    return [];
  }
  if (!Array.isArray(data.sections)) return [];
  const text = (v: unknown, n: number) => (typeof v === 'string' && v.trim() ? clip(v.trim(), n) : undefined);
  const out: Section[] = [];
  for (const s of data.sections.slice(0, 6) as Array<Record<string, unknown>>) {
    const id = text(s?.id, 40)?.replace(/[^a-z0-9-]/gi, '-');
    const title = text(s?.title, 60);
    if (!id || !title) continue;
    const rows: Row[] = (Array.isArray(s.rows) ? (s.rows as Array<Record<string, unknown>>) : [])
      .slice(0, 30)
      .filter((r) => text(r?.title, 120))
      .map((r) => ({
        title: text(r.title, 120)!,
        ...(text(r.detail, 240) ? { detail: text(r.detail, 240) } : {}),
        ...(ROW_STATUS.has(r.status as RowStatus) ? { status: r.status as RowStatus } : {}),
        ...(text(r.time, 40) ? { time: text(r.time, 40) } : {}),
        ...(safeUrl(r.url) ? { url: safeUrl(r.url) } : {}),
      }));
    const summary = text(s.summary, 160);
    out.push({ id: `x-${id}`, kind: 'rows', title, ...(summary ? { summary } : {}), rows });
  }
  return out;
}

export function collectFamilyPlan(file: string, tz: string, now = new Date()): Section[] {
  let plan: FamilyPlan;
  try {
    const raw = fs.readFileSync(file, 'utf8');
    if (raw.length > 512 * 1024) throw new Error('plan file too large');
    plan = JSON.parse(raw) as FamilyPlan;
  } catch {
    return [];
  }
  const today = localDate(now, tz);
  const tomorrow = addDays(today, 1);
  const label = (d: string) => (d === today ? 'Today' : 'Tomorrow');
  const out: Section[] = [];

  const mealRows: Row[] = [];
  for (const d of [today, tomorrow]) {
    const m = plan.meals?.[d];
    if (!m) continue;
    const parts = (['breakfast', 'lunch', 'snack', 'dinner'] as const)
      .filter((k) => m[k])
      .map((k) => `${k[0].toUpperCase()}${k.slice(1)}: ${clip(m[k], 60)}`);
    if (parts.length) mealRows.push({ title: label(d), detail: parts.join(' · '), status: 'info' });
  }
  if (mealRows.length) out.push({ id: 'meals', kind: 'rows', title: 'Meals', rows: mealRows });

  const drives = (plan.drives ?? [])
    .filter((x) => x && (x.date === today || x.date === tomorrow))
    .sort((a, b) => `${a.date} ${a.time ?? ''}`.localeCompare(`${b.date} ${b.time ?? ''}`))
    .slice(0, 20);
  if (drives.length) {
    const rows: Row[] = drives.map((x) => {
      const missing = !x.drop || !x.pickup;
      // "n/a" marks a leg that isn't needed (pickup-only / drop-only); null means unassigned.
      const leg = (label: string, v?: string | null) =>
        /^(n\/a|not needed)$/i.test(v ?? '') ? '' : v ? `${label} ${clip(v, 20)}` : `${label} ?`;
      const who = [leg('drop', x.drop), leg('pick up', x.pickup)].filter(Boolean);
      return {
        title: `${clip(x.title, 60)}${x.who ? ` (${clip(x.who, 20)})` : ''}`,
        detail: [`${label(x.date)}${x.time ? ` ${clip(x.time, 5)}` : ''}`, ...who, x.note ? clip(x.note, 60) : '']
          .filter(Boolean)
          .join(' · '),
        status: missing ? 'warn' : 'ok',
      };
    });
    const open = drives.filter((x) => !x.drop || !x.pickup).length;
    out.push({
      id: 'drives',
      kind: 'rows',
      title: 'Activities & driving',
      summary: open ? `${open} need a driver` : 'All covered',
      rows,
    });
  }
  return out;
}

export async function buildDashboard(opts: {
  cfg: HomeConfig;
  tz: string;
  reader: CalendarReader;
  ncl: NclRunner;
  alertsDb: string;
  fetchFn?: typeof fetch;
  now?: Date;
  previous?: DashboardFile | null;
  bridges?: TaskBridges | null;
  readLog?: LogReader;
  mailReviewDir?: string;
  /** Where relative paths in home.yaml (family_plan.file) resolve; defaults to the cwd. */
  projectRoot?: string;
}): Promise<DashboardFile> {
  const d = opts.cfg.dashboard;
  if (!d) throw new Error('home.yaml has no dashboard section');
  const fetchFn = opts.fetchFn ?? fetch;
  // One Gatus read feeds both the Services section and the alert recovery check.
  const gatus = d.gatus_url ? fetchGatus(d.gatus_url, fetchFn) : Promise.reject(new Error('no Gatus URL configured'));
  gatus.catch(() => {});
  const opsSources = loadOpsSources(d.ops_sources_file);
  const extraOpsPromise = collectExtraOpsSections(opsSources, d.gatus_url, opts.fetchFn);
  const [weather, events, approvals, tasks, feedback, extraOps] = await Promise.all([
    guard('weather', 'Weather', 'weather', () => collectWeather(d.weather, fetchFn)),
    guard('events', 'Calendar', 'events', () => collectEvents(opts.cfg, opts.reader, opts.tz, opts.now)),
    guard('approvals', 'Pending approvals', 'rows', () => collectApprovals(opts.ncl)),
    guard('tasks', 'Scheduled tasks', 'rows', () => collectScheduledTasks(opts.ncl, opts.tz, opts.readLog)),
    guard('feedback', 'Suggestions, last 7 days', 'rows', () => collectFeedback(opts.ncl)),
    extraOpsPromise,
  ]);
  const hasBackupsSection = extraOps.some((s) => s.id === 'backups');
  const services = await guard('services', 'Services', 'rows', async () =>
    servicesSection(await gatus, hasBackupsSection ? { excludeGroups: ['backups'] } : undefined),
  );
  const live = await gatus.then(gatusLive, () => null);
  const alerts = await guard('alerts', 'Alerts, last 24 h', 'rows', () => collectAlerts(opts.alertsDb, opts.now, live));
  const listNames = new Map(opts.cfg.reminders.lists.map((l) => [l.id, l.name]));
  // Today is per person: weather, that person's calendars and tasks, plus the family sections they share.
  const listName = (id: string) => opts.cfg.reminders.lists.find((l) => l.id === id)?.name ?? id;
  const shopping =
    d.shopping && d.shopping.lists.length
      ? await guard('shopping', 'Shopping', 'rows', () =>
          collectShopping(
            d.shopping!.lists.map((id) => ({ id, name: listName(id) })),
            opts.bridges ?? null,
            fetchFn,
          ),
        )
      : null;
  const familyPlan = d.family_plan
    ? collectFamilyPlan(path.resolve(opts.projectRoot ?? process.cwd(), d.family_plan.file), opts.tz, opts.now)
    : [];
  const extras = (d.extra_sections ?? []).map((x) => ({
    audience: x.audience,
    sections: collectExtraSections(path.resolve(opts.projectRoot ?? process.cwd(), x.file)),
  }));
  const eventsFor = async (handle: string): Promise<Section> => {
    const own = d.today_calendars_by_handle?.[handle];
    return own
      ? guard('events', 'Calendar', 'events', () => collectEvents(opts.cfg, opts.reader, opts.tz, opts.now, own))
      : events;
  };
  const familyFor = (handle: string): Section[] => [
    ...(d.family_plan?.audience.includes(handle) ? familyPlan : []),
    ...(shopping && d.shopping!.audience.includes(handle) ? [shopping] : []),
    ...extras.filter((x) => x.audience.includes(handle)).flatMap((x) => x.sections),
  ];
  const todayBoards: Board[] = [];
  for (const handle of d.audience.today) {
    const tasks = d.tasks?.[handle]
      ? [
          await guard('tasks', 'Due and overdue', 'rows', () =>
            collectTasks(d.tasks![handle]!, listNames, opts.bridges ?? null, opts.tz, opts.now, fetchFn),
          ),
        ]
      : [];
    const packages = opts.mailReviewDir
      ? mailReviewDirs(opts.mailReviewDir)
          .map((d) => collectPackages(d))
          .filter((pk) => pk.section && pk.handle === handle)
          .map((pk) => pk.section!)
          .slice(0, 1)
      : [];
    todayBoards.push({
      id: 'today',
      title: 'Today',
      audience: [handle],
      sections: [...(d.weather ? [weather] : []), ...packages, ...tasks, ...familyFor(handle), await eventsFor(handle)],
    });
  }
  const mailReview = opts.mailReviewDir ? collectMailReview(opts.mailReviewDir, opts.now) : null;
  const prev = (board: Board, id: string) =>
    opts.previous?.boards
      .find((b) => b.id === board.id && b.audience.join(',') === board.audience.join(','))
      ?.sections.find((s) => s.id === id);
  const keep = (board: Board): Board => ({
    ...board,
    sections: board.sections.map((s) => carryOver(s, prev(board, s.id), opts.previous?.generatedAt)),
  });
  return {
    version: 1,
    generatedAt: (opts.now ?? new Date()).toISOString(),
    timezone: opts.tz,
    boards: [
      ...todayBoards.map(keep),
      keep({
        id: 'ops',
        title: 'Ops',
        audience: d.audience.ops,
        sections: [services, alerts, ...extraOps, approvals, tasks, feedback, ...(mailReview ? [mailReview] : [])],
      }),
    ],
  };
}

function readBridges(cfg: HomeConfig): TaskBridges | null {
  const file = path.join(os.homedir(), '.config', 'nanoclaw', 'dashboard-bridge.key');
  if (!fs.existsSync(file)) return null;
  return {
    key: fs.readFileSync(file, 'utf8').trim(),
    remindersUrl: cfg.dashboard?.task_bridges?.reminders_url,
    omnifocusUrl: cfg.dashboard?.task_bridges?.omnifocus_url,
  };
}

function readPrevious(file: string): DashboardFile | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as DashboardFile;
  } catch {
    return null;
  }
}

/** Sections for the read-only family display: one person's Today board without packages or links. */
const DISPLAY_SECTIONS = /^(weather|events|tasks|shopping|meals|drives|x-.+)$/;
export function familyDisplay(file: DashboardFile, handle: string): DashboardFile | null {
  const board = file.boards.find((b) => b.id === 'today' && b.audience.includes(handle));
  if (!board) return null;
  const strip = (s: Section): Section => {
    if (s.kind === 'rows') return { ...s, rows: s.rows?.map(({ url: _u, ...r }) => r) };
    if (s.kind === 'events')
      return { ...s, days: s.days?.map((d) => ({ ...d, events: d.events.map(({ url: _u, ...e }) => e) })) };
    return s;
  };
  return {
    ...file,
    boards: [
      {
        id: 'today',
        title: 'Family',
        audience: [],
        sections: board.sections.filter((s) => DISPLAY_SECTIONS.test(s.id)).map(strip),
      },
    ],
  };
}

export function writeAtomic(file: string, data: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const outIdx = args.indexOf('--out');
  const out = outIdx >= 0 ? path.resolve(args[outIdx + 1]!) : path.join(root, 'data', 'app-channel', 'dashboard.json');
  const cfg = loadHomeConfig();
  const { TIMEZONE } = await import('../src/config.js');
  const tokens = new GoogleTokens(() => cfg.google_accounts.map((a) => a.id));
  const file = await buildDashboard({
    cfg,
    tz: TIMEZONE,
    reader: new CalendarReader(cfg, tokens),
    ncl: nclRunner(root),
    readLog: groupLogReader(path.join(root, 'groups')),
    mailReviewDir: path.join(root, 'data', 'mail-review'),
    projectRoot: root,
    alertsDb: process.env.ALERTS_DB ?? path.join(os.homedir(), 'nanoclaw-alerts', 'alerts.db'),
    previous: readPrevious(out),
    bridges: readBridges(cfg),
  });
  const json = JSON.stringify(file, null, 2);
  if (args.includes('--print')) console.log(json);
  writeAtomic(out, json);
  const display = cfg.dashboard?.display;
  if (display && !display.file.split('/').includes('..')) {
    const family = familyDisplay(file, display.handle);
    if (family) writeAtomic(path.join(root, display.file), JSON.stringify(family));
  }
  const errors = file.boards.flatMap((b) =>
    b.sections.filter((s) => s.error).map((s) => `${b.id}/${s.id}: ${s.error}`),
  );
  console.log(
    `${new Date().toISOString()} dashboard written (${errors.length ? errors.join('; ') : 'all sources ok'})`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  main().catch((e) => {
    console.error(`dashboard-feed failed: ${(e as Error).message}`);
    process.exit(1);
  });
}
