import { describe as group, expect, it } from 'bun:test';

import { bodyHtml, buildEpub, fileName, loadConfig, main } from './ebook.ts';

const CFG = { url: 'https://books.example', libraryId: 11, name: 'Pat' };
const TEXT = '# Part one\n\nFirst paragraph with <tags> & ampersands.\n\nSecond paragraph\nwith a line break.';

group('ebook.ts', () => {
  it('turns text into escaped paragraphs and headings', () => {
    expect(bodyHtml(TEXT)).toBe('<h2>Part one</h2>\n<p>First paragraph with &lt;tags&gt; &amp; ampersands.</p>\n<p>Second paragraph<br/>with a line break.</p>');
  });

  it('builds an EPUB with an uncompressed mimetype first', () => {
    const epub = buildEpub({ title: 'A & B', text: TEXT, source: 'https://www.example.org/x', id: 'fixed', date: '2026-12-10' });
    const head = new TextDecoder().decode(epub.slice(0, 80));
    expect(head.startsWith('PK\u0003\u0004')).toBe(true);
    expect(head.slice(30, 58)).toBe('mimetypeapplication/epub+zip');
    const all = new TextDecoder().decode(epub);
    expect(all).toContain('<dc:title>A &amp; B</dc:title>');
    expect(all).toContain('<dc:creator>example.org</dc:creator>');
    expect(all).toContain('urn:uuid:fixed');
  });

  it('makes a safe file name', () => {
    expect(fileName('Why "pav" matters: a/b?')).toBe('Why pav matters ab.epub');
    expect(fileName('???')).toBe('Article.epub');
  });

  it('needs the library in person.json', () => {
    expect(() => loadConfig({ name: 'Pat' } as any)).toThrow(/no BookOrbit library/);
    expect(loadConfig({ name: 'Pat', bookorbit: { url: 'https://b.example/', libraryId: 11 } } as any)).toEqual({ url: 'https://b.example', libraryId: 11, name: 'Pat' });
  });

  it('uploads to their own library', async () => {
    const calls: any[] = [];
    const f = async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ bookId: 77 }), { status: 201 });
    };
    const out: any = await main(['send', '--title', 'Saved piece'], f, CFG, TEXT);
    expect(calls[0].url).toBe('https://books.example/api/v1/libraries/11/upload');
    const file = (calls[0].init.body as FormData).get('file') as File;
    expect(file.name).toBe('Saved piece.epub');
    expect(file.type).toBe('application/epub+zip');
    expect(out).toMatchObject({ sent: 'Saved piece', library: 11, bookId: 77 });
  });

  it('explains a missing upload permission', async () => {
    const f = async () => new Response(JSON.stringify({ message: 'Forbidden' }), { status: 403 });
    await expect(main(['send', '--title', 'X'], f, CFG, TEXT)).rejects.toThrow(/upload to library/);
    await expect(main(['send'], f, CFG, TEXT)).rejects.toThrow(/usage/);
    const ro = async () => new Response(JSON.stringify({ errorCode: 'API_KEY_READ_ONLY' }), { status: 403 });
    await expect(main(['send', '--title', 'X'], ro, CFG, TEXT)).rejects.toThrow(/read-only/);
  });
});
