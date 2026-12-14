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
  const clean = text.trim();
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
