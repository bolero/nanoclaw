/**
 * Natural voices for the app's voice mode: the app sends the reply text, the host asks an
 * OpenAI-compatible text-to-speech server (e.g. Kokoro-FastAPI) for audio and passes it back.
 * The phone never talks to that server itself, so it can stay on the LAN.
 *
 *   APP_TTS_URL    base URL ending in /v1 (e.g. http://tts-host:8880/v1); off when unset
 *   APP_TTS_MODEL  model name (default "kokoro")
 *   APP_TTS_VOICE  default voice (default "af_heart")
 */
export interface SpeechConfig {
  baseUrl: string;
  model: string;
  voice: string;
  timeoutMs: number;
}

export const SPEECH_ENV_KEYS = ['APP_TTS_URL', 'APP_TTS_MODEL', 'APP_TTS_VOICE'];

export const MAX_SPEECH_CHARS = 1200;
/** Voice names like af_heart or a blend like af_heart+af_bella. */
const VOICE_RE = /^[A-Za-z0-9_.+-]{1,64}$/;

export function readSpeechConfig(get: (k: string) => string | undefined): SpeechConfig | null {
  const baseUrl = (get('APP_TTS_URL') ?? '').trim().replace(/\/+$/, '');
  if (!baseUrl) return null;
  return {
    baseUrl,
    model: get('APP_TTS_MODEL')?.trim() || 'kokoro',
    voice: get('APP_TTS_VOICE')?.trim() || 'af_heart',
    timeoutMs: 12_000,
  };
}

export class SpeechError extends Error {}

/** MP3 audio for `text`. Throws SpeechError on bad input; any upstream failure throws too. */
export async function synthesize(
  cfg: SpeechConfig,
  text: string,
  voice: string | null,
  fetchImpl: typeof fetch = fetch,
): Promise<Buffer> {
  const clean = spokenForm(text.trim());
  if (!clean) throw new SpeechError('empty text');
  if (clean.length > MAX_SPEECH_CHARS) throw new SpeechError('text too long');
  const v = voice && VOICE_RE.test(voice) ? voice : cfg.voice;
  const res = await fetchImpl(`${cfg.baseUrl}/audio/speech`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: cfg.model, input: clean, voice: v, response_format: 'mp3', speed: 1.0 }),
    signal: AbortSignal.timeout(cfg.timeoutMs),
  });
  if (!res.ok) throw new Error(`tts upstream ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

const MONTHS: Record<string, string> = {
  Jan: 'January',
  Feb: 'February',
  Mar: 'March',
  Apr: 'April',
  Jun: 'June',
  Jul: 'July',
  Aug: 'August',
  Sep: 'September',
  Sept: 'September',
  Oct: 'October',
  Nov: 'November',
  Dec: 'December',
};
const DAYS: Record<string, string> = {
  Mon: 'Monday',
  Tue: 'Tuesday',
  Tues: 'Tuesday',
  Wed: 'Wednesday',
  Thu: 'Thursday',
  Thur: 'Thursday',
  Thurs: 'Thursday',
  Fri: 'Friday',
  Sat: 'Saturday',
  Sun: 'Sunday',
};
const MONTH_NAMES = 'January|February|March|April|May|June|July|August|September|October|November|December';

function ordinal(n: number): string {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  return `${n}${({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th'}`;
}

/**
 * Text as it should be heard: short month and day names in full, dates as ordinals
 * ("December 14" → "December 14th"), am/pm spelled out, symbols as words. A safety net:
 * voice-mode replies are asked to be written for speech already.
 */
export function spokenForm(text: string): string {
  let t = text;
  t = t.replace(/\b(Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept|Sep|Oct|Nov|Dec)\b\.?(?=\s*\d)/g, (_, m: string) => MONTHS[m]!);
  t = t.replace(
    /\b(Mon|Tues|Tue|Wed|Thurs|Thur|Thu|Fri|Sat|Sun)\b\.?(?=[\s,]+(\d|[A-Z][a-z]+ \d|$))/g,
    (_, d: string) => DAYS[d]!,
  );
  t = t.replace(
    new RegExp(`\\b(${MONTH_NAMES}) (\\d{1,2})\\b(?![:\\d]|st|nd|rd|th)`, 'g'),
    (_, m: string, d: string) => `${m} ${ordinal(Number(d))}`,
  );
  t = t.replace(/(\d)\s*(a\.m\.|a\.?m|AM)(?=[\s,.;)!?]|$)/g, '$1 A M');
  t = t.replace(/(\d)\s*(p\.m\.|p\.?m|PM)(?=[\s,.;)!?]|$)/g, '$1 P M');
  t = t.replace(/\s&\s/g, ' and ');
  t = t.replace(/~\s?(?=\d)/g, 'about ');
  t = t.replace(/\be\.g\.,?/g, 'for example');
  t = t.replace(/\bi\.e\.,?/g, 'that is');
  t = t.replace(/\bvs\.?(?=\s)/g, 'versus');
  return t;
}
