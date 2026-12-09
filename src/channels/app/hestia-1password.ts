/**
 * Hestia's records from one 1Password vault, read with a read-only service account.
 *
 * The token is read from a 0600 file on the host (never .env, never a container). Listing keeps
 * only titles, field labels and expiry dates; a value is fetched fresh for each read and never
 * cached. One-time codes, SSH keys and login passwords are never offered or returned.
 */
import fs from 'fs';

import { createClient, ItemFieldType, type Client, type Item, type ItemField } from '@1password/sdk';

import type { RecordInfo, RecordStore } from './hestia-records.js';

type OpClient = Pick<Client, 'vaults' | 'items' | 'secrets'>;

export interface OnePasswordOptions {
  tokenFile: string;
  vault: string;
  /** How long the record list (labels only) is reused. */
  cacheMs?: number;
  /** For tests. */
  client?: () => Promise<OpClient>;
}

const NEVER = new Set<ItemFieldType>([ItemFieldType.Totp, ItemFieldType.SshKey, ItemFieldType.Unsupported]);

function offered(field: ItemField): boolean {
  return !NEVER.has(field.fieldType) && field.id !== 'password' && field.value.trim() !== '';
}

/** Field labels unique within the item, mapped to the value getter. */
export function itemFields(item: Item): Map<string, string> {
  const sections = new Map(item.sections.map((s) => [s.id, s.title.trim()]));
  const out = new Map<string, string>();
  for (const f of item.fields.filter(offered)) {
    const base = f.title.trim() || f.id;
    let label = base;
    const section = f.sectionId ? sections.get(f.sectionId) : '';
    if (out.has(label) && section) label = `${section} ${base}`;
    for (let n = 2; out.has(label); n++) label = `${base} ${n}`;
    out.set(label, f.value);
  }
  if (item.notes.trim() && !out.has('notes')) out.set('notes', item.notes.trim());
  return out;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** A 1Password date or month-year as YYYY-MM-DD (a month-year means its last day), or undefined. */
export function toDay(value: string): string | undefined {
  const v = value.trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  if (/^\d{9,11}$/.test(v)) return new Date(Number(v) * 1000).toISOString().slice(0, 10);
  m = /^(\d{1,2})\/(\d{4})$/.exec(v) ?? null;
  const [year, month] = m ? [Number(m[2]), Number(m[1])] : (/^(\d{4})(\d{2})$/.exec(v)?.slice(1).map(Number) ?? []);
  if (!year || !month || month > 12) return undefined;
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${year}-${pad(month)}-${pad(last)}`;
}

/** The item's expiry: a date field whose label says expiry (Passport, Driver License) or "expires". */
export function itemExpiry(item: Item): string | undefined {
  for (const f of item.fields) {
    if (f.fieldType !== ItemFieldType.Date && f.fieldType !== ItemFieldType.MonthYear) continue;
    if (!/expir/i.test(`${f.id} ${f.title}`)) continue;
    const day = toDay(f.value);
    if (day) return day;
  }
  return undefined;
}

/**
 * The SDK returns some built-in fields (a Passport's expiry date) as Unsupported with no value, but a
 * secret reference still resolves them. Fill in the expiry-like ones as dates.
 */
async function withExpiry(op: OpClient, vaultId: string, item: Item): Promise<Item> {
  const fields = await Promise.all(
    item.fields.map(async (f) => {
      if (f.fieldType !== ItemFieldType.Unsupported || f.value || !/expir/i.test(`${f.id} ${f.title}`)) return f;
      if (!/^[A-Za-z0-9_-]+$/.test(f.id)) return f;
      const value = await op.secrets.resolve(`op://${vaultId}/${item.id}/${f.id}`).catch(() => '');
      return toDay(value) ? { ...f, fieldType: ItemFieldType.Date, value } : f;
    }),
  );
  return { ...item, fields };
}

export function onePasswordRecords(options: OnePasswordOptions): RecordStore {
  const cacheMs = options.cacheMs ?? 5 * 60_000;
  let client: Promise<OpClient> | null = null;
  let vaultId: string | null = null;
  let cached: { at: number; records: RecordInfo[] } | null = null;

  const connect = () => {
    client ??= (
      options.client ??
      (() =>
        createClient({
          auth: fs.readFileSync(options.tokenFile, 'utf8').trim(),
          integrationName: 'NanoClaw Hestia',
          integrationVersion: 'v1',
        }))
    )().catch((err) => {
      client = null; // try again next time (token file fixed, network back)
      throw err;
    });
    return client;
  };

  async function vault(): Promise<string> {
    if (vaultId) return vaultId;
    const found = (await (await connect()).vaults.list()).find((v) => v.title === options.vault);
    if (!found) throw new Error('vault not visible to the service account');
    vaultId = found.id;
    return vaultId;
  }

  return {
    async list() {
      if (cached && Date.now() - cached.at < cacheMs) return cached.records;
      const op = await connect();
      const id = await vault();
      const overviews = await op.items.list(id);
      const all = overviews.length
        ? await op.items.getAll(
            id,
            overviews.map((o) => o.id),
          )
        : null;
      const records: RecordInfo[] = [];
      for (const r of all?.individualResponses ?? []) {
        if (!r.content) continue;
        const item = await withExpiry(op, id, r.content);
        const expires = itemExpiry(item);
        records.push({
          id: item.id,
          title: item.title,
          fields: [...itemFields(item).keys()],
          ...(expires ? { expires } : {}),
        });
      }
      records.sort((a, b) => a.title.localeCompare(b.title));
      cached = { at: Date.now(), records };
      return records;
    },
    async read(recordId, field) {
      const op = await connect();
      const id = await vault();
      const value = itemFields(await withExpiry(op, id, await op.items.get(id, recordId))).get(field);
      if (value === undefined) throw new Error('no such field');
      return value;
    },
  };
}
