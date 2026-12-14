import { describe, expect, it } from 'vitest';

import { extractRichCard, richActions, validateRichCard } from './rich.js';

describe('rich cards', () => {
  it('pulls a bono-card fence out of the text and keeps the rest', () => {
    const { text, rich } = extractRichCard(
      'Pickup is at 11:30.\n```bono-card\n{"title":"Early dismissal","date":{"weekday":"Fri","day":"18","month":"Dec"},"blocks":[{"type":"fields","columns":2,"items":[{"label":"Pickup","value":"11:30"}]}],"actions":[{"label":"Set pickup on the calendar","style":"primary"}]}\n```',
    );
    expect(text).toBe('Pickup is at 11:30.');
    expect(rich).toMatchObject({
      title: 'Early dismissal',
      date: { weekday: 'Fri', day: '18', month: 'Dec' },
      blocks: [{ type: 'fields', columns: 2, items: [{ label: 'Pickup', value: '11:30' }] }],
      actions: [{ id: 'set-pickup-on-the-calendar', label: 'Set pickup on the calendar', style: 'primary' }],
    });
  });

  it('drops unknown blocks and bad fields, never the whole card', () => {
    const card = validateRichCard({
      title: 'Patch Watch',
      id: 'patch-watch',
      badge: { text: '23 security', tint: 'neon' },
      blocks: [
        { type: 'hologram', x: 1 },
        { type: 'metrics', items: [{ value: 69, label: 'updates' }, { value: '', label: 'x' }, 1, 2, 3, 4] },
        { type: 'table', columns: ['Host', 'State'], rows: [['vps-01', { text: 'Reboot', tint: 'red' }, 'extra']] },
        { type: 'row', text: 'Music for Life', action: { id: 'open-mail', label: 'Open mail', url: 'http://x' } },
      ],
      actions: [{ id: 'a', label: 'A' }, { id: 'a', label: 'Again' }, { label: '' }],
    })!;
    expect(card.badge).toEqual({ text: '23 security' });
    expect(card.blocks.map((b) => b.type)).toEqual(['metrics', 'table', 'row']);
    expect(card.blocks[0]).toEqual({ type: 'metrics', items: [{ value: '69', label: 'updates' }] });
    expect(card.blocks[1]).toEqual({
      type: 'table',
      columns: ['Host', 'State'],
      rows: [['vps-01', { text: 'Reboot', tint: 'red' }]],
    });
    expect(richActions(card).map((a) => a.id)).toEqual(['a', 'open-mail']);
    expect(richActions(card)[1]!.url).toBeUndefined(); // only https
  });

  it('leaves a broken or untitled card as plain text', () => {
    expect(extractRichCard('x\n```bono-card\n{not json}\n```').rich).toBeNull();
    expect(extractRichCard('x\n```bono-card\n{"blocks":[]}\n```')).toEqual({
      text: 'x\n```bono-card\n{"blocks":[]}\n```',
      rich: null,
    });
  });
});
