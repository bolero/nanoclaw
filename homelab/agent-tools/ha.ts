#!/usr/bin/env bun
/**
 * Home Assistant as the agent's person (the gateway adds that person's own long-lived token).
 *
 *   bun ha.ts find <words...>                       entities whose name or id matches, with state
 *   bun ha.ts state <entity_id>                     one entity: state and useful attributes
 *   bun ha.ts on|off|toggle <entity_id>             act-then-tell domains (see below)
 *   bun ha.ts temp <climate entity> <degrees>       set a thermostat
 *   bun ha.ts media <play|pause|stop|next|previous> <media_player entity>
 *   bun ha.ts run <scene|script entity>             scenes act-then-tell; scripts need --confirmed yes
 *   bun ha.ts lock|unlock|open|close <entity>       locks, garage/covers, alarm: --confirmed yes only
 *                                                   after the person said yes to that exact action
 *
 * Act-then-tell: light, switch, fan, climate, media_player, scene, input_boolean.
 * Ask first (--confirmed yes): lock, cover, alarm_control_panel, script, siren, valve.
 * Everything else is read-only here. Config: `homeassistant.url` in person.json. Output is JSON.
 */

import { loadPerson } from './person.ts';

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export const SAFE = new Set(['light', 'switch', 'fan', 'climate', 'media_player', 'scene', 'input_boolean']);
export const ASK = new Set(['lock', 'cover', 'alarm_control_panel', 'script', 'siren', 'valve']);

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

export function baseUrl(person = loadPerson()): string {
  const url = process.env.HA_URL || person?.homeassistant?.url;
  return url ? url.replace(/\/+$/, '') : fail('Home Assistant is not connected for this assistant yet');
}

const ENTITY = /^[a-z_]+\.[a-z0-9_]+$/;
const domainOf = (e: string) => e.split('.')[0];

/** Which tier an action on this entity needs; throws when it is not allowed at all. */
export function gate(entity: string, confirmed: boolean): 'safe' | 'confirmed' {
  if (!ENTITY.test(entity)) fail(`"${entity}" is not an entity id (use find first)`);
  const d = domainOf(entity);
  if (SAFE.has(d)) return 'safe';
  if (ASK.has(d)) {
    if (!confirmed) fail(`${d} needs the person's yes first: ask, then repeat with --confirmed yes`);
    return 'confirmed';
  }
  return fail(`${d} entities are read-only here`);
}

const KEEP = ['friendly_name', 'unit_of_measurement', 'device_class', 'current_temperature', 'temperature', 'hvac_action', 'brightness', 'media_title', 'source', 'battery_level'];
export function describe(s: any) {
  const a = s.attributes ?? {};
  const attrs = Object.fromEntries(KEEP.filter((k) => k !== 'friendly_name' && a[k] != null).map((k) => [k, a[k]]));
  return { entity: s.entity_id, name: a.friendly_name, state: s.state, ...(Object.keys(attrs).length ? { attrs } : {}), changed: s.last_changed?.slice(0, 16) };
}

export async function main(argv: string[], fetchImpl: Fetch = fetch, base = baseUrl()) {
  const { pos, opts } = parseArgs(argv);
  const [cmd, ...rest] = pos;
  const confirmed = opts.confirmed === 'yes';
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetchImpl(`${base}/api${path}`, {
      method,
      headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401 || res.status === 403) fail('Home Assistant refused the request (token missing or not allowed)');
    if (res.status === 404) fail('not found in Home Assistant');
    if (!res.ok) fail(`Home Assistant answered ${res.status}`);
    return res.json() as Promise<any>;
  };
  const service = async (domain: string, svc: string, entity: string, extra: Record<string, unknown> = {}) => {
    const tier = gate(entity, confirmed);
    await call('POST', `/services/${domain}/${svc}`, { entity_id: entity, ...extra });
    const after = await call('GET', `/states/${entity}`).catch(() => null);
    return { done: true, action: `${domain}.${svc}`, tier, ...(after ? describe(after) : { entity }) };
  };

  switch (cmd) {
    case 'find': {
      const words = rest.join(' ').trim().toLowerCase().split(/\s+/).filter(Boolean);
      if (!words.length) fail('usage: find <words>');
      const all = (await call('GET', '/states')) as any[];
      const hits = all.filter((s) => {
        const hay = `${s.entity_id} ${s.attributes?.friendly_name ?? ''}`.toLowerCase();
        return words.every((w) => hay.includes(w));
      });
      return { count: hits.length, entities: hits.slice(0, 25).map(describe) };
    }
    case 'state': {
      const e = rest[0] ?? '';
      if (!ENTITY.test(e)) fail('usage: state <entity_id>');
      return describe(await call('GET', `/states/${e}`));
    }
    case 'on':
    case 'off':
    case 'toggle': {
      const e = rest[0] ?? '';
      if (!ENTITY.test(e)) fail(`usage: ${cmd} <entity_id> (use find first)`);
      const d = domainOf(e);
      if (!['light', 'switch', 'fan', 'climate', 'media_player', 'input_boolean', 'siren'].includes(d)) fail(`${cmd} does not apply to ${d}; use lock, unlock, open, close or run`);
      return service(d, cmd === 'on' ? 'turn_on' : cmd === 'off' ? 'turn_off' : 'toggle', e);
    }
    case 'temp': {
      const [e, deg] = rest;
      const t = Number(deg);
      if (!e?.startsWith('climate.') || !Number.isFinite(t) || t < 45 || t > 90) fail('usage: temp <climate entity> <degrees F, 45-90>');
      return service('climate', 'set_temperature', e, { temperature: t });
    }
    case 'media': {
      const [what, e] = rest;
      const map: Record<string, string> = { play: 'media_play', pause: 'media_pause', stop: 'media_stop', next: 'media_next_track', previous: 'media_previous_track' };
      if (!map[what] || !e?.startsWith('media_player.')) fail('usage: media <play|pause|stop|next|previous> <media_player entity>');
      return service('media_player', map[what], e);
    }
    case 'run': {
      const e = rest[0] ?? '';
      const d = domainOf(e);
      if (d !== 'scene' && d !== 'script') fail('usage: run <scene.x|script.x>');
      return service(d, 'turn_on', e);
    }
    case 'lock':
    case 'unlock':
    case 'open':
    case 'close': {
      const e = rest[0] ?? '';
      const d = domainOf(e);
      const svc: Record<string, Record<string, string>> = {
        lock: { lock: 'lock', unlock: 'unlock' },
        cover: { open: 'open_cover', close: 'close_cover' },
        alarm_control_panel: { lock: 'alarm_arm_away', unlock: 'alarm_disarm' },
      };
      const s = svc[d]?.[cmd] ?? fail(`${cmd} does not apply to ${d}`);
      return service(d, s, e);
    }
    default:
      return fail('commands: find, state, on, off, toggle, temp, media, run, lock, unlock, open, close');
  }
}

if (import.meta.main) {
  main(process.argv.slice(2))
    .then((out) => console.log(JSON.stringify(out, null, 2)))
    .catch((e) => {
      console.error(`error: ${e.message}`);
      process.exit(1);
    });
}
