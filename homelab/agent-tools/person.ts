/**
 * Person mode for the shared service tools. A personal agent (one per family member) has a
 * `person.json` in its group folder; when it is there, every tool acts only for that person and
 * refuses anyone else. Without it (the family agent), tools keep their own multi-person config.
 *
 *   { "name": "<first name>", "<service>": { "url": "...", ...ids for that service } }
 *
 * File: $PERSON_FILE, else /workspace/agent/person.json.
 */

export type PersonProfile = { name: string } & Record<string, any>;

export function loadPerson(file = process.env.PERSON_FILE || '/workspace/agent/person.json'): PersonProfile | null {
  try {
    const p = JSON.parse(require('node:fs').readFileSync(file, 'utf8'));
    return p && typeof p.name === 'string' && p.name.trim() ? p : null;
  } catch {
    return null;
  }
}

const first = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .trim()
    .split(/\s+/)[0];

/** Pins `opts.for` to the person; another name is refused (this agent works only for them). */
export function lockFor(opts: Record<string, string>, name: string): void {
  if (opts.for && first(opts.for) !== first(name)) {
    throw new Error(`this assistant works only for ${name}; ${opts.for} can ask their own assistant or the Family chat`);
  }
  opts.for = first(name);
}
