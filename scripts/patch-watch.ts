/**
 * Patch Watch: daily OS update check across the homelab (no model, changes nothing on any host).
 *
 * Each host runs a fixed read-only `patch-report` command (forced by its SSH key) that prints one JSON line.
 * This script collects them, keeps a small state file, and posts one message to an app user's Home chat
 * (`ncl app notify`) only when something changed: new security updates, a new release, a reboot needed,
 * a host unreachable twice in a row, updates left pending 7+ days (reminded weekly), and a Sunday summary.
 * The latest snapshot is also written where argus can read it (agent-health mount).
 *
 *   pnpm exec tsx scripts/patch-watch.ts [--config <file>] [--dry-run] [--summary]
 *
 * Config (private, never in the repo): ~/.config/nanoclaw/patch-watch.json
 *   { "notify": "<app handle>", "agent": "<folder: post in that agent's chat, else Home>", "key": "<ssh key path>", "snapshot": "<path>",
 *     "hosts": [{ "name": "pve-01", "target": "root@pve-01", "port": 2222 }, { "name": "vm", "local": "<script path>" }] }
 * State: ~/.local/state/nanoclaw/patch-watch.json
 */
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

export interface Report {
  host: string;
  platform: string;
  version: string;
  kernel: string;
  pending: number;
  security: number;
  reboot: boolean;
  latest: string;
  listsAgeH: number | null;
  note: string;
  packages: string[];
}

export interface HostConfig {
  name: string;
  target?: string;
  port?: number;
  local?: string;
}

export interface HostState {
  pending: number;
  security: number;
  reboot: boolean;
  latest: string;
  pendingSince: string | null;
  remindedAt: string | null;
  failures: number;
}

export type State = Record<string, HostState>;
export type Result = { name: string; report: Report } | { name: string; error: string };

const DAY = 86_400_000;
const STALE_DAYS = 7;

export function parseReport(raw: string): Report {
  const line = raw
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('{'))
    .pop();
  if (!line) throw new Error('no JSON in output');
  const r = JSON.parse(line) as Report;
  if (typeof r.pending !== 'number' || typeof r.platform !== 'string') throw new Error('unexpected report shape');
  return r;
}

function describe(name: string, r: Report): string {
  const bits: string[] = [];
  if (r.latest) bits.push(`${r.version} → ${r.latest}`);
  else if (r.pending)
    bits.push(`${r.pending} update${r.pending === 1 ? '' : 's'}${r.security ? ` (${r.security} security)` : ''}`);
  if (r.reboot) bits.push('reboot needed');
  if (!bits.length) bits.push('up to date');
  return `${name}: ${bits.join(', ')}`;
}

/** Compare this run with the stored state; return the new state and the lines worth telling the owner. */
export function evaluate(
  results: Result[],
  prev: State,
  now: Date,
): { state: State; alerts: string[]; lines: string[] } {
  const state: State = {};
  const alerts: string[] = [];
  const lines: string[] = [];
  const iso = now.toISOString();

  for (const res of results) {
    const p = prev[res.name];
    if ('error' in res) {
      const failures = (p?.failures ?? 0) + 1;
      state[res.name] = { ...(p ?? emptyState()), failures };
      if (failures === 2) alerts.push(`${res.name}: no report for two runs (${res.error})`);
      lines.push(`${res.name}: no report (${res.error})`);
      continue;
    }
    const r = res.report;
    const has = r.pending > 0 || r.reboot;
    const s: HostState = {
      pending: r.pending,
      security: r.security,
      reboot: r.reboot,
      latest: r.latest,
      pendingSince: has ? (p?.pendingSince ?? iso) : null,
      remindedAt: has ? (p?.remindedAt ?? null) : null,
      failures: 0,
    };
    const line = describe(res.name, r);
    lines.push(line);
    if (r.note && !r.note.startsWith('dsm-check:')) lines.push(`  ${res.name} note: ${r.note}`);

    const reasons: string[] = [];
    if (r.security > (p?.security ?? 0)) reasons.push('new security updates');
    if (r.latest && r.latest !== (p?.latest ?? '')) reasons.push('new release');
    if (r.reboot && !p?.reboot) reasons.push('reboot needed');
    const since = s.pendingSince ? Date.parse(s.pendingSince) : null;
    const lastPoke = s.remindedAt ? Date.parse(s.remindedAt) : since;
    if (
      since !== null &&
      lastPoke !== null &&
      now.getTime() - since >= STALE_DAYS * DAY &&
      now.getTime() - lastPoke >= STALE_DAYS * DAY
    ) {
      reasons.push(`pending ${Math.floor((now.getTime() - since) / DAY)} days`);
      s.remindedAt = iso;
    }
    if (reasons.length) alerts.push(`${line} — ${reasons.join(', ')}`);
    state[res.name] = s;
  }
  return { state, alerts, lines };
}

function emptyState(): HostState {
  return { pending: 0, security: 0, reboot: false, latest: '', pendingSince: null, remindedAt: null, failures: 0 };
}

export function compose(alerts: string[], lines: string[], summary: boolean): string | null {
  if (alerts.length) {
    const rest = summary ? `\n\nAll hosts:\n${lines.join('\n')}` : '';
    return `Patch Watch:\n${alerts.join('\n')}${rest}\n\nAsk argus to apply updates when convenient.`;
  }
  if (summary) return `Patch Watch weekly summary:\n${lines.join('\n')}`;
  return null;
}

function collect(h: HostConfig, key: string): Result {
  try {
    const out = h.local
      ? execFileSync('/bin/bash', [expand(h.local)], { encoding: 'utf8', timeout: 120_000 })
      : execFileSync(
          'ssh',
          [
            '-i',
            key,
            '-o',
            'BatchMode=yes',
            '-o',
            'IdentitiesOnly=yes',
            '-o',
            'ConnectTimeout=15',
            '-o',
            'StrictHostKeyChecking=accept-new',
            ...(h.port ? ['-p', String(h.port)] : []),
            h.target ?? h.name,
            'patch-report',
          ],
          { encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'] },
        );
    return { name: h.name, report: parseReport(out) };
  } catch (e) {
    return { name: h.name, error: (e as Error).message.split('\n')[0].slice(0, 120) };
  }
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const expand = (p: string) => p.replace(/^~(?=\/)/, os.homedir());

async function main(): Promise<void> {
  const cfgFile = expand(arg('--config') ?? '~/.config/nanoclaw/patch-watch.json');
  const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8')) as {
    notify?: string;
    agent?: string;
    key: string;
    snapshot?: string;
    hosts: HostConfig[];
  };
  const dryRun = process.argv.includes('--dry-run');
  const now = new Date();
  const summary = process.argv.includes('--summary') || now.getDay() === 0;
  const stateFile = path.join(os.homedir(), '.local', 'state', 'nanoclaw', 'patch-watch.json');
  let prev: State = {};
  try {
    prev = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  } catch {
    /* first run */
  }

  const results = cfg.hosts.map((h) => collect(h, expand(cfg.key)));
  const { state, alerts, lines } = evaluate(results, prev, now);
  const text = compose(alerts, lines, summary);
  console.log(JSON.stringify({ at: now.toISOString(), results, text }));
  if (dryRun) return;

  if (cfg.snapshot) {
    const snap = expand(cfg.snapshot);
    fs.mkdirSync(path.dirname(snap), { recursive: true });
    fs.writeFileSync(snap, JSON.stringify({ at: now.toISOString(), results }, null, 1));
  }
  if (text && cfg.notify) {
    execFileSync(
      path.join(process.cwd(), 'bin', 'ncl'),
      [
        'app',
        'notify',
        '--user',
        cfg.notify,
        '--text',
        text,
        '--sender',
        'Patch Watch',
        ...(cfg.agent ? ['--agent', cfg.agent] : []),
      ],
      { stdio: 'ignore', timeout: 30_000 },
    );
  }
  fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(stateFile, JSON.stringify(state), { mode: 0o600 });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
