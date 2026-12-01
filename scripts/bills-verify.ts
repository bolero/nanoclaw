/**
 * Bills: second layer after "I paid it". When a reminder in the Bills list is marked done, look for a
 * payment confirmation email for that account (local model only), from a few days before the tick on.
 *   found        → one "Payment confirmed …" line on the completed reminder's notes, no message
 *   none yet     → after GRACE_DAYS, one notice to the owner's app: marked paid, no confirmation mail
 *   still none   → keeps looking until GIVE_UP_DAYS; a late confirmation is still noted
 *
 *   pnpm exec tsx scripts/bills-verify.ts [--dry-run]       (timer: daily)
 *
 * Accounts come from ~/.config/nanoclaw/bills.proposed.yaml (bills.yaml once confirmed). A reminder is
 * tied to its account by the id the bootstrap created (data/bills/created.json) or, for renamed or
 * recurring copies, by a title seen on that id before (data/bills/titles.json).
 * Config ~/.config/nanoclaw/bills-verify.json:
 *   {"reminders_url": "...", "notify": "<handle>", "mailboxes": {"Abhijeet": "personal", "Bavya": "bavya"},
 *    "grace_days": 4, "give_up_days": 14}
 * Bridge key ~/.config/nanoclaw/bills-bridge.key (writes only the Bills list). State data/bills/verify.json.
 */
import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';

import { parse } from 'yaml';

import { createTitle, findPayments, mailCtx, type Payment, type Row } from './bills-bootstrap.js';
import { mcpCall } from './dashboard-feed.js';
import { GoogleTokens } from './google-broker.js';
import { loadHomeConfig } from './home-config.js';

export interface Done {
  id: string;
  title: string;
  completed: string; // ISO
  notes?: string;
}

export interface VerifyState {
  /** completed reminder id → outcome */
  seen: Record<string, { status: 'confirmed' | 'alerted' | 'gave_up'; at: string }>;
}

export const DAY = 86_400_000;

export function gmailDate(d: Date): string {
  return `${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}`;
}

/** Payments that count for a tick: paid no more than 3 days before it (autopay or paid early). */
export function confirming(found: Payment[], completed: Date): Payment | undefined {
  const from = new Date(completed.getTime() - 3 * DAY).toISOString().slice(0, 10);
  const inWindow = [...found].filter((p) => p.paid_on >= from).sort((a, b) => a.paid_on.localeCompare(b.paid_on));
  // A mail naming the right account wins; one that only names the company is accepted next to a tick.
  return inWindow.find((p) => !p.card_unknown) ?? inWindow[0];
}

export type Decision =
  | { kind: 'skip' }
  | { kind: 'confirmed'; payment: Payment }
  | { kind: 'wait' }
  | { kind: 'alert' }
  | { kind: 'give_up' };

export function decide(
  prior: VerifyState['seen'][string] | undefined,
  payment: Payment | undefined,
  ageDays: number,
  graceDays: number,
  giveUpDays: number,
): Decision {
  if (prior?.status === 'confirmed' || prior?.status === 'gave_up') return { kind: 'skip' };
  if (payment) return { kind: 'confirmed', payment };
  if (ageDays >= giveUpDays) return { kind: 'give_up' };
  if (ageDays >= graceDays && !prior) return { kind: 'alert' };
  return { kind: 'wait' };
}

export function confirmedLine(p: Payment): string {
  return (
    `Payment confirmed: ${p.paid_on}${p.amount ? ` ${p.amount}` : ''}${p.autopay ? ' (autopay)' : ''} — from mail` +
    (p.card_unknown ? ' (names the company, not the account).' : '.')
  );
}

/** Account for a completed reminder: by bootstrap id, then by any title that id has carried. */
export function accountFor(
  done: Pick<Done, 'id' | 'title'>,
  byId: Map<string, Row>,
  titles: Record<string, string>,
  byTitle: Map<string, Row>,
): Row | undefined {
  return byId.get(done.id) ?? byTitle.get(titles[done.title] ?? done.title);
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes('--dry-run');
  const home = os.homedir();
  const cfg = JSON.parse(fs.readFileSync(path.join(home, '.config', 'nanoclaw', 'bills-verify.json'), 'utf8')) as {
    reminders_url: string;
    notify?: string;
    mailboxes: Record<string, string>;
    grace_days?: number;
    give_up_days?: number;
    accounts_file?: string;
  };
  const grace = cfg.grace_days ?? 4;
  const giveUp = cfg.give_up_days ?? 14;
  const accountsFile =
    cfg.accounts_file ??
    [
      path.join(home, '.config', 'nanoclaw', 'bills.yaml'),
      path.join(home, '.config', 'nanoclaw', 'bills.proposed.yaml'),
    ].find((f) => fs.existsSync(f))!;
  const rows = ((parse(fs.readFileSync(accountsFile, 'utf8')) as { accounts?: Row[] }).accounts ?? []) as Row[];
  const dir = path.join(process.cwd(), 'data', 'bills');
  const journal = JSON.parse(fs.readFileSync(path.join(dir, 'created.json'), 'utf8')) as {
    id?: string;
    title: string;
  }[];
  const byTitle = new Map(rows.map((r) => [createTitle(r), r]));
  const byId = new Map<string, Row>();
  for (const j of journal) if (j.id && byTitle.get(j.title)) byId.set(j.id, byTitle.get(j.title)!);
  const titlesFile = path.join(dir, 'titles.json');
  const titles = (fs.existsSync(titlesFile) ? JSON.parse(fs.readFileSync(titlesFile, 'utf8')) : {}) as Record<
    string,
    string
  >;
  const stateFile = path.join(dir, 'verify.json');
  const state = (
    fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : { seen: {} }
  ) as VerifyState;

  const key = fs.readFileSync(path.join(home, '.config', 'nanoclaw', 'bills-bridge.key'), 'utf8').trim();
  const listed = (await mcpCall(cfg.reminders_url, key, 'reminders_in_list', {
    list_name: 'Bills',
    include_completed: true,
  })) as { items?: { id: string; title: string; completed: boolean; completionDate?: string; notes?: string }[] };
  const items = listed.items ?? [];

  // Remember every title a bootstrap reminder carries, so renamed and recurring copies still match.
  for (const it of items) {
    const row = byId.get(it.id);
    if (row) titles[it.title] = createTitle(row);
  }

  const now = Date.now();
  const tokens = new GoogleTokens(() => loadHomeConfig().google_accounts.map((g) => g.id));
  const stats = { mails: 0, confirmations: 0, failed: 0 };
  const ctx = mailCtx(
    tokens,
    (process.env.MAIL_REVIEW_OLLAMA ?? 'http://localhost:11434').replace(/\/+$/, ''),
    process.env.MAIL_REVIEW_MODEL ?? 'gemma4:26b-a4b',
    stats,
  );
  const byPerson = new Map(Object.entries(cfg.mailboxes));
  const alerts: string[] = [];
  const out = { checked: 0, confirmed: 0, alerted: 0, waiting: 0, gave_up: 0, unmatched: 0 };

  for (const it of items) {
    if (!it.completed || !it.completionDate) continue;
    const completed = new Date(it.completionDate);
    const ageDays = (now - completed.getTime()) / DAY;
    if (ageDays > giveUp + 1 && !state.seen[it.id]) continue; // ticked before this job existed
    const prior = state.seen[it.id];
    if (prior?.status === 'confirmed' || prior?.status === 'gave_up') continue;
    const row = accountFor(it, byId, titles, byTitle);
    if (!row) {
      out.unmatched += 1;
      continue;
    }
    out.checked += 1;
    const window = `after:${gmailDate(new Date(completed.getTime() - 4 * DAY))}`;
    const found = await findPayments(ctx, row, rows, byPerson, window, true);
    const d = decide(prior, confirming(found, completed), ageDays, grace, giveUp);
    const at = new Date().toISOString();
    if (d.kind === 'confirmed') {
      out.confirmed += 1;
      if (!dryRun) {
        const notes = [it.notes ?? '', confirmedLine(d.payment)].filter(Boolean).join('\n');
        await mcpCall(cfg.reminders_url, key, 'edit_reminder', { eventkit_id: it.id, notes });
        state.seen[it.id] = { status: 'confirmed', at };
      }
    } else if (d.kind === 'alert') {
      out.alerted += 1;
      alerts.push(`• ${it.title} — marked paid ${it.completionDate.slice(5, 10)}, no confirmation email yet`);
      if (!dryRun) state.seen[it.id] = { status: 'alerted', at };
    } else if (d.kind === 'give_up') {
      out.gave_up += 1;
      if (!dryRun) state.seen[it.id] = { status: 'gave_up', at };
    } else out.waiting += 1;
  }

  if (!dryRun) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 1), { mode: 0o600 });
    fs.writeFileSync(titlesFile, JSON.stringify(titles, null, 1), { mode: 0o600 });
    fs.writeFileSync(
      path.join(dir, 'verify-health.json'),
      JSON.stringify({ at: new Date().toISOString(), ...out, ...stats }, null, 1),
      { mode: 0o600 },
    );
  }
  console.log(JSON.stringify({ ...out, ...stats, dryRun }));
  if (alerts.length && cfg.notify && !dryRun) {
    const text =
      `**Bills: no payment confirmation**\nMarked done ${grace}+ days ago, but no confirmation email found. Check the payment went through.\n${alerts.join('\n')}`.slice(
        0,
        1990,
      );
    await promisify(execFile)(path.join(process.cwd(), 'bin', 'ncl'), [
      'app',
      'notify',
      '--user',
      cfg.notify,
      '--text',
      text,
      '--sender',
      'Bills (local)',
      '--category',
      'notice',
    ]).catch((err: { stderr?: string }) => {
      throw new Error(
        `notify failed: ${String(err.stderr ?? '')
          .trim()
          .slice(0, 200)}`,
      );
    });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
