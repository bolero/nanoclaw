import { describe, expect, it } from 'bun:test';

import { gate, main } from './ha.ts';

const BASE = 'https://ha.test';
const STATES = [
  { entity_id: 'light.kitchen', state: 'off', attributes: { friendly_name: 'Kitchen Lights' } },
  { entity_id: 'lock.front_door', state: 'locked', attributes: { friendly_name: 'Front Door' } },
  { entity_id: 'cover.garage', state: 'closed', attributes: { friendly_name: 'Garage Door' } },
  { entity_id: 'climate.downstairs', state: 'heat', attributes: { friendly_name: 'Downstairs', current_temperature: 68, temperature: 69 } },
];

const fake = () => {
  const calls: { method: string; url: string; body?: any }[] = [];
  const f = async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const path = url.replace(`${BASE}/api`, '');
    calls.push({ method, url: path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (method === 'POST') return new Response('[]', { status: 200 });
    if (path === '/states') return new Response(JSON.stringify(STATES), { status: 200 });
    const s = STATES.find((x) => `/states/${x.entity_id}` === path);
    return s ? new Response(JSON.stringify(s), { status: 200 }) : new Response('{}', { status: 404 });
  };
  return { f, calls };
};

describe('home assistant', () => {
  it('tiers: safe, ask first, read-only', () => {
    expect(gate('light.kitchen', false)).toBe('safe');
    expect(() => gate('lock.front_door', false)).toThrow(/needs the person's yes/);
    expect(gate('lock.front_door', true)).toBe('confirmed');
    expect(() => gate('automation.x', true)).toThrow(/read-only/);
    expect(() => gate('Kitchen', false)).toThrow(/not an entity id/);
  });

  it('finds by words in the name', async () => {
    const { f } = fake();
    const out: any = await main(['find', 'garage', 'door'], f, BASE);
    expect(out.entities.map((e: any) => e.entity)).toEqual(['cover.garage']);
    const t: any = await main(['state', 'climate.downstairs'], f, BASE);
    expect(t.attrs).toEqual({ current_temperature: 68, temperature: 69 });
  });

  it('acts on safe things and holds risky ones without --confirmed', async () => {
    const { f, calls } = fake();
    expect(await main(['on', 'light.kitchen'], f, BASE)).toMatchObject({ done: true, action: 'light.turn_on', tier: 'safe' });
    expect(calls.find((c) => c.method === 'POST')).toEqual({ method: 'POST', url: '/services/light/turn_on', body: { entity_id: 'light.kitchen' } });
    await expect(main(['open', 'cover.garage'], f, BASE)).rejects.toThrow(/needs the person's yes/);
    expect(calls.filter((c) => c.method === 'POST').length).toBe(1);
    expect(await main(['unlock', 'lock.front_door', '--confirmed', 'yes'], f, BASE)).toMatchObject({ action: 'lock.unlock', tier: 'confirmed' });
    await expect(main(['on', 'lock.front_door'], f, BASE)).rejects.toThrow(/does not apply/);
    await expect(main(['temp', 'climate.downstairs', '120'], f, BASE)).rejects.toThrow(/45-90/);
    expect(await main(['temp', 'climate.downstairs', '70'], f, BASE)).toMatchObject({ action: 'climate.set_temperature' });
  });
});
