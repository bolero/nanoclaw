import { describe, expect, it } from 'vitest';

import { readSpeechConfig, spokenForm, synthesize, SpeechError } from './speech.js';

const cfg = { baseUrl: 'http://tts:8880/v1', model: 'kokoro', voice: 'af_heart', timeoutMs: 1000 };

describe('speech', () => {
  it('is off without APP_TTS_URL and has defaults with it', () => {
    expect(readSpeechConfig(() => undefined)).toBeNull();
    const c = readSpeechConfig((k) => (k === 'APP_TTS_URL' ? 'http://tts:8880/v1/' : undefined));
    expect(c).toMatchObject({ baseUrl: 'http://tts:8880/v1', model: 'kokoro', voice: 'af_heart' });
  });

  it('posts an OpenAI-style request and returns the bytes', async () => {
    let seen: { url: string; body: Record<string, unknown> } | null = null;
    const fake = (async (url: string, init: RequestInit) => {
      seen = { url, body: JSON.parse(String(init.body)) };
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    }) as unknown as typeof fetch;
    const out = await synthesize(cfg, ' Hello there. ', 'am_michael', fake);
    expect([...out]).toEqual([1, 2, 3]);
    expect(seen!.url).toBe('http://tts:8880/v1/audio/speech');
    expect(seen!.body).toMatchObject({
      model: 'kokoro',
      input: 'Hello there.',
      voice: 'am_michael',
      response_format: 'mp3',
    });
  });

  it('falls back to the default voice for odd names and rejects bad text', async () => {
    let voice = '';
    const fake = (async (_u: string, init: RequestInit) => {
      voice = JSON.parse(String(init.body)).voice;
      return new Response(new Uint8Array([0]), { status: 200 });
    }) as unknown as typeof fetch;
    await synthesize(cfg, 'Hi', '../../etc', fake);
    expect(voice).toBe('af_heart');
    await expect(synthesize(cfg, '   ', null, fake)).rejects.toBeInstanceOf(SpeechError);
    await expect(synthesize(cfg, 'x'.repeat(2000), null, fake)).rejects.toBeInstanceOf(SpeechError);
  });

  it('throws when the server fails', async () => {
    const fake = (async () => new Response('no', { status: 500 })) as unknown as typeof fetch;
    await expect(synthesize(cfg, 'Hi', null, fake)).rejects.toThrow('tts upstream 500');
  });

  it('writes text the way it is said', () => {
    expect(spokenForm('Rest of today (Mon Dec 14)')).toBe('Rest of today (Monday December 14th)');
    expect(spokenForm('Transfer points (Dec 12) & pay by Sept 3.')).toBe(
      'Transfer points (December 12th) and pay by September 3rd.',
    );
    expect(spokenForm('Swim at 5:30 pm, back by 7pm.')).toBe('Swim at 5:30 P M, back by 7 P M.');
    expect(spokenForm('Due Fri, December 1 at ~9am')).toBe('Due Friday, December 1st at about 9 A M');
    expect(spokenForm('March 22 or May 3, e.g. a Sat')).toBe('March 22nd or May 3rd, for example a Sat');
    expect(spokenForm('Dec 2026 budget; December 11, 2026')).toBe('December 2026 budget; December 11th, 2026');
    expect(spokenForm('Mar the paint')).toBe('Mar the paint');
  });
});
