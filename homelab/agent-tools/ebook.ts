#!/usr/bin/env bun
/**
 * Send an article or text to this person's e-reader: builds a small EPUB and uploads it to their own
 * BookOrbit library. BookOrbit's Kobo sync puts it on their Kobo at its next sync; it is also in
 * BookOrbit's reader and the reading apps.
 *
 *   bun ebook.ts send --title <title> [--file <path>] [--author <name>] [--source <url>]
 *                                         text from --file, else stdin; "# " lines become headings
 *
 * Needs the person's own BookOrbit key with the "upload to library" permission. Config: the
 * `bookorbit` block in person.json (url, libraryId).
 */

import { loadPerson } from './person.ts';

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
type Config = { url: string; libraryId: number; name: string };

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

export function loadConfig(person = loadPerson()): Config {
  const b = person?.bookorbit;
  if (!person || !b?.url || !b?.libraryId) fail('no BookOrbit library for this person: needs "bookorbit": {"url", "libraryId"} in person.json');
  return { url: String(process.env.BOOKORBIT_URL || b.url).replace(/\/+$/, ''), libraryId: Number(b.libraryId), name: person!.name };
}

const xml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);

/** Text to XHTML body: blank lines split paragraphs, "# " / "## " lines are headings. */
export function bodyHtml(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split(/\n\s*\n/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      const h = block.match(/^(#{1,3})\s+(.+)$/);
      if (h && !block.includes('\n')) return `<h${h[1].length + 1}>${xml(h[2])}</h${h[1].length + 1}>`;
      return `<p>${xml(block).replace(/\n/g, '<br/>')}</p>`;
    })
    .join('\n');
}

// --- a minimal ZIP writer (stored entries: an EPUB needs "mimetype" first and uncompressed) ---
function zip(files: { name: string; data: Uint8Array }[]): Uint8Array {
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name);
    const crc = Bun.hash.crc32(f.data) >>> 0;
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // UTF-8 names
    local.setUint16(8, 0, true); // stored
    local.setUint32(14, crc, true);
    local.setUint32(18, f.data.length, true);
    local.setUint32(22, f.data.length, true);
    local.setUint16(26, name.length, true);
    chunks.push(new Uint8Array(local.buffer), name, f.data);
    const dir = new DataView(new ArrayBuffer(46));
    dir.setUint32(0, 0x02014b50, true);
    dir.setUint16(4, 20, true);
    dir.setUint16(6, 20, true);
    dir.setUint16(8, 0x0800, true);
    dir.setUint32(16, crc, true);
    dir.setUint32(20, f.data.length, true);
    dir.setUint32(24, f.data.length, true);
    dir.setUint16(28, name.length, true);
    dir.setUint32(42, offset, true);
    central.push(new Uint8Array(dir.buffer), name);
    offset += 30 + name.length + f.data.length;
  }
  const size = central.reduce((n, c) => n + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, size, true);
  end.setUint32(16, offset, true);
  const all = [...chunks, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of all) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

export function buildEpub(o: { title: string; author?: string; source?: string; text: string; id?: string; date?: string }): Uint8Array {
  const enc = new TextEncoder();
  const id = o.id ?? crypto.randomUUID();
  const date = o.date ?? new Date().toISOString().slice(0, 10);
  const author = o.author?.trim() || (o.source ? new URL(o.source).hostname.replace(/^www\./, '') : 'Saved article');
  const source = o.source ? `<p class="source">Source: <a href="${xml(o.source)}">${xml(o.source)}</a></p>` : '';
  const chapter = `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="en" xml:lang="en">
<head><title>${xml(o.title)}</title><style>body{line-height:1.5} h1{font-size:1.5em} .byline,.source{font-size:.85em;color:#555}</style></head>
<body><h1>${xml(o.title)}</h1><p class="byline">${xml(author)} · saved ${date}</p>${source}
${bodyHtml(o.text)}
</body></html>`;
  const nav = `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Contents</title></head>
<body><nav epub:type="toc"><ol><li><a href="article.xhtml">${xml(o.title)}</a></li></ol></nav></body></html>`;
  const opf = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="bookid">urn:uuid:${id}</dc:identifier>
<dc:title>${xml(o.title)}</dc:title>
<dc:creator>${xml(author)}</dc:creator>
<dc:language>en</dc:language>
<dc:date>${date}</dc:date>
${o.source ? `<dc:source>${xml(o.source)}</dc:source>` : ''}
<meta property="dcterms:modified">${new Date().toISOString().replace(/\.\d+Z$/, 'Z')}</meta>
</metadata>
<manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="article" href="article.xhtml" media-type="application/xhtml+xml"/></manifest>
<spine><itemref idref="article"/></spine>
</package>`;
  const container = `<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`;
  return zip([
    { name: 'mimetype', data: enc.encode('application/epub+zip') },
    { name: 'META-INF/container.xml', data: enc.encode(container) },
    { name: 'OEBPS/content.opf', data: enc.encode(opf) },
    { name: 'OEBPS/nav.xhtml', data: enc.encode(nav) },
    { name: 'OEBPS/article.xhtml', data: enc.encode(chapter) },
  ]);
}

export const fileName = (title: string) =>
  `${title
    .normalize('NFKD')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 80) || 'Article'}.epub`;

async function readText(opts: Record<string, string>): Promise<string> {
  if (opts.file) return require('node:fs').readFileSync(opts.file, 'utf8');
  if (process.stdin.isTTY) return '';
  return await new Response(Bun.stdin.stream()).text();
}

export async function main(argv: string[], f: Fetch = fetch, cfg: Config = loadConfig(), stdin?: string) {
  const { pos, opts } = parseArgs(argv);
  if (pos[0] !== 'send') fail('usage: send --title <title> [--file <path>] [--author <name>] [--source <url>]');
  const text = (stdin ?? (await readText(opts))).trim();
  if (!opts.title || text.length < 20) fail('usage: send --title <title> [--file <path>] [--author <name>] [--source <url>] (the text from --file or stdin)');
  if (opts.source && !/^https?:\/\//.test(opts.source)) fail('--source must be a web link');
  const epub = buildEpub({ title: opts.title.trim(), author: opts.author, source: opts.source, text });
  const form = new FormData();
  form.append('file', new Blob([epub], { type: 'application/epub+zip' }), fileName(opts.title));
  const res = await f(`${cfg.url}/api/v1/libraries/${cfg.libraryId}/upload`, { method: 'POST', body: form, headers: { Accept: 'application/json' } });
  const body: any = await res.json().catch(() => ({}));
  if (res.status === 403)
    fail(
      body.errorCode === 'API_KEY_READ_ONLY'
        ? `BookOrbit refused the upload: ${cfg.name}'s key is read-only. They need a new key in BookOrbit with write access and the "upload to library" permission (then it is saved with svc-keys)`
        : `BookOrbit refused the upload: ${cfg.name}'s key needs the "upload to library" permission`,
    );
  if (!res.ok) fail(`BookOrbit upload -> ${res.status}: ${Array.isArray(body.message) ? body.message.join('; ') : (body.message ?? 'error')}`);
  return {
    sent: opts.title.trim(),
    library: cfg.libraryId,
    bookId: body.bookId ?? body.book?.id ?? body.id,
    words: text.split(/\s+/).length,
    next: 'it reaches their Kobo at its next sync (open the Kobo and sync); it is in BookOrbit now',
  };
}

if (import.meta.main) {
  main(process.argv.slice(2))
    .then((out) => console.log(JSON.stringify(out, null, 2)))
    .catch((e) => {
      console.error(`error: ${e.message}`);
      process.exit(1);
    });
}
