/**
 * Proactive streams: practice mode, cooldown and automatic step-down for what agents raise on their own.
 *
 * An agent names the stream a proactive message belongs to in its hidden first line:
 * `<!-- kind: suggestion; stream: bono.stale-tasks -->`. Untagged messages are never touched.
 *
 * - A stream the host has never seen starts in **practice**: its messages are kept as "would have sent"
 *   (held_messages, no chat row, no push) for the evening digest (`ncl app practice`).
 * - **live** streams are sent, except during a 3-day cooldown after a Not useful tap on one of them.
 * - A live stream steps itself **down to practice** when, since it went live and within 21 days, at least
 *   15 outcomes were recorded and fewer than half were hits. Hits: Useful taps and items done, snoozed or
 *   sent. Misses: Not useful taps and items dismissed, dropped, stopped or undone. Untouched items don't count.
 * - Going live widens reach, so agents need the owner's approval (`ncl app streams set … live`); going back to
 *   practice narrows it and is open.
 *
 * State: data/app-streams.json, read live.
 *
 * **Subjects.** A message may also name what it is about: `<!-- kind: suggestion; stream: bono.trip-mail;
 * subject: japan-trip -->` (a Space id when one exists, else a short slug). When the person closes a subject
 * (Not useful on a message about it, or every item on it dismissed, dropped or stopped), messages about that subject
 * in that conversation are held as `muted` for 90 days, whatever their stream, so it doesn't come back reworded.
 */
import fs from 'fs';
import path from 'path';

import { DATA_DIR } from '../../config.js';
import { log } from '../../log.js';
import { STREAM_MISS_STATES, type AppMessage, type AppStore, type SubjectMute } from './store.js';

export type StreamMode = 'live' | 'practice';

export interface StreamEntry {
  mode: StreamMode;
  /** When the current mode began; outcomes before it don't count toward a step-down. */
  since: string;
  reason?: string;
  updatedBy?: string;
}

export type StreamState = Record<string, StreamEntry>;

export const STREAM_RE = /^[a-z0-9][a-z0-9.-]{1,59}$/;
export const STEP_DOWN_WINDOW_DAYS = 21;
export const STEP_DOWN_MIN_OUTCOMES = 15;
export const STEP_DOWN_HIT_RATE = 0.5;
export const COOLDOWN_DAYS = 3;
/** A subject: a Space id (`spc_…`) or a slug; case is kept because Space ids are case-sensitive. */
export const SUBJECT_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{1,79}$/;
export const SUBJECT_MUTE_DAYS = 90;
const DAY = 86_400_000;

export interface StreamOutcomes {
  hits: number;
  misses: number;
  /** Newest Not useful tap, ISO. */
  lastNotUsefulAt: string | null;
}

export function streamsFile(dataDir = DATA_DIR): string {
  return process.env.APP_STREAMS_FILE || path.join(dataDir, 'app-streams.json');
}

export function readStreams(file = streamsFile()): StreamState {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: StreamState = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const e = v as Partial<StreamEntry> | null;
      if (!STREAM_RE.test(k) || !e || (e.mode !== 'live' && e.mode !== 'practice') || typeof e.since !== 'string')
        continue;
      out[k] = { mode: e.mode, since: e.since, reason: e.reason, updatedBy: e.updatedBy };
    }
    return out;
  } catch (err) {
    // No file yet: every stream is new. A broken file holds every tagged message (never sends more).
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') log.warn('App streams file unreadable', { file, err });
    return {};
  }
}

export function writeStreamMode(
  stream: string,
  mode: StreamMode,
  opts: { by: string; reason?: string; now?: Date },
  file = streamsFile(),
): StreamEntry {
  if (!STREAM_RE.test(stream)) throw new Error(`invalid stream name ${JSON.stringify(stream)}`);
  const state = readStreams(file);
  const entry: StreamEntry = {
    mode,
    since: (opts.now ?? new Date()).toISOString(),
    ...(opts.reason ? { reason: opts.reason } : {}),
    updatedBy: opts.by,
  };
  state[stream] = entry;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
  fs.renameSync(tmp, file);
  return entry;
}

export type StreamDecision =
  { send: true } | { send: false; reason: 'new' | 'practice' | 'cooldown' | 'stepped-down'; detail?: string };

/** Whether a message on `stream` goes out now. Pure: the caller persists a step-down. */
export function decideStream(
  entry: StreamEntry | undefined,
  outcomes: StreamOutcomes,
  now = Date.now(),
): StreamDecision {
  if (!entry) return { send: false, reason: 'new' };
  if (entry.mode === 'practice') return { send: false, reason: 'practice' };
  const rated = outcomes.hits + outcomes.misses;
  if (rated >= STEP_DOWN_MIN_OUTCOMES && outcomes.hits / rated < STEP_DOWN_HIT_RATE) {
    return {
      send: false,
      reason: 'stepped-down',
      detail: `${outcomes.hits} of ${rated} recent outcomes were hits`,
    };
  }
  if (outcomes.lastNotUsefulAt && now - Date.parse(outcomes.lastNotUsefulAt) < COOLDOWN_DAYS * DAY) {
    return { send: false, reason: 'cooldown' };
  }
  return { send: true };
}

/** Start of the outcome window for a stream: the later of 21 days ago and when its mode began. */
export function outcomeWindowStart(entry: StreamEntry | undefined, now = Date.now()): string {
  const window = now - STEP_DOWN_WINDOW_DAYS * DAY;
  const since = entry ? Date.parse(entry.since) : NaN;
  return new Date(isNaN(since) ? window : Math.max(window, since)).toISOString();
}

/** Parse `kind: suggestion; stream: x` style header fields. */
export function parseHeaderFields(body: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of body.split(/[;,]/)) {
    const m = /^\s*([a-z]+)\s*:\s*([^\s]+)\s*$/i.exec(part);
    if (m) out[m[1].toLowerCase()] = m[2];
  }
  return out;
}

/**
 * Close the message's subject when the person turned it down: a Not useful tap, or every item handled and none
 * taken up. Returns the new mute, if any.
 */
export function closeSubjectIfRejected(store: AppStore, m: AppMessage, now = new Date()): SubjectMute | null {
  if (!m.subject || m.direction !== 'out') return null;
  let reason: string | null = null;
  if (m.feedback === 'not_useful') reason = `Not useful on ${m.id}`;
  else if (m.items?.length && m.items.every((i) => i.state && STREAM_MISS_STATES.has(i.state)))
    reason = `every item turned down on ${m.id}`;
  if (!reason) return null;
  const until = new Date(now.getTime() + SUBJECT_MUTE_DAYS * DAY).toISOString();
  const mute = store.muteSubject(m.conversationId, m.subject, until, reason);
  log.info('App channel: subject closed', { subject: m.subject, reason });
  return mute;
}

/** Lift a mute that came from this message's Not useful tap once the tap is taken back. */
export function reopenSubjectIfTapCleared(store: AppStore, m: AppMessage): boolean {
  if (!m.subject || m.feedback === 'not_useful') return false;
  const mute = store.subjectMute(m.conversationId, m.subject);
  if (!mute || mute.reason !== `Not useful on ${m.id}`) return false;
  return store.unmuteSubject(m.conversationId, m.subject);
}
