import { describe, expect, it } from 'bun:test';

import { main } from './paperless.ts';

const BASE = 'https://p.test';

const fake = (docs: any[] = []) => {
  const calls: string[] = [];
  const f = async (url: string) => {
    const path = url.replace(`${BASE}/api`, '');
    calls.push(path);
    const p = path.split('?')[0];
    const body: Record<string, any> = {
      '/tags/': { results: [{ id: 1, name: 'Taxes' }, { id: 2, name: 'Tax prep' }, { id: 3, name: 'School' }] },
      '/document_types/': { results: [{ id: 5, name: 'Invoice' }] },
      '/correspondents/': { results: [{ id: 9, name: 'Acme Insurance' }] },
      '/documents/': { count: docs.length, results: docs },
      '/documents/4/': { id: 4, title: 'Policy', content: 'x'.repeat(50), correspondent: 9, tags: [1], created_date: '2026-01-02' },
    };
    if (!(p in body)) return new Response('{}', { status: 404 });
    return new Response(JSON.stringify(body[p]), { status: 200 });
  };
  return { f, calls };
};

describe('paperless', () => {
  it('searches with resolved filters and returns links', async () => {
    const { f, calls } = fake([{ id: 7, title: 'Bill', correspondent: 9, document_type: 5, tags: [3], created_date: '2026-03-01', __search_hit__: { highlights: 'due <span class="match">May</span> <b>now</b>' } }]);
    const out: any = await main(['search', 'premium', '--tag', 'school', '--from', 'acme', '--after', '2026-01-01'], f, BASE);
    expect(out.documents[0]).toMatchObject({ id: 7, from: 'Acme Insurance', type: 'Invoice', tags: ['School'], match: 'due May now', link: `${BASE}/documents/7/details` });
    const q = calls.find((c) => c.startsWith('/documents/?'))!;
    expect(q).toContain('query=premium');
    expect(q).toContain('tags__id__all=3');
    expect(q).toContain('correspondent__id=9');
    expect(q).toContain('created__date__gt=2026-01-01');
  });

  it('refuses ambiguous or unknown names and bad dates', async () => {
    const { f } = fake();
    await expect(main(['search', '--tag', 'tax'], f, BASE)).rejects.toThrow(/matches several: Taxes, Tax prep/);
    await expect(main(['search', '--tag', 'nope'], f, BASE)).rejects.toThrow(/no tag called/);
    await expect(main(['search', 'x', '--after', '1/2/26'], f, BASE)).rejects.toThrow(/YYYY-MM-DD/);
    await expect(main(['search'], f, BASE)).rejects.toThrow(/usage/);
  });

  it('shows text up to the limit', async () => {
    const { f } = fake();
    const out: any = await main(['show', '4', '--chars', '10'], f, BASE);
    expect(out.text).toBe('x'.repeat(10));
    expect(out.truncated).toBe(true);
    expect(out.from).toBe('Acme Insurance');
    await expect(main(['show', '99'], f, BASE)).rejects.toThrow(/not found/);
  });
});
