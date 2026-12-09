/**
 * Optional read-only homelab ops collectors for the `ops` board in dashboard-feed.ts.
 *
 * All URLs, file paths and read-only credentials live in a private JSON file on the host
 * (configured via `dashboard.ops_sources_file` in home.yaml, e.g. ~/.config/nanoclaw/ops-sources.json).
 * Zero private hostnames or secrets live in this file.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import { parse as parseYaml } from 'yaml';

import { safeUrl, type Row, type Section } from './dashboard-feed.js';

export interface OpsSourcesConfig {
  beszel?: {
    url: string;
    /** Path to env file containing BESZEL_EMAIL and BESZEL_PASSWORD (read-only user). */
    env_file?: string;
    email?: string;
    password?: string;
  };
  peanut?: {
    url: string;
    ups?: string;
  };
  dockhand?: {
    /** Read-only Dockhand proxy URL (e.g. http://127.0.0.1:8790) or Dockhand base URL. */
    url: string;
    /** Optional env file containing PROXY_KEY (for ro-proxy) or DOCKHAND_TOKEN. */
    env_file?: string;
  };
  forgejo?: {
    url: string;
    repos: string[];
    token_file?: string;
  };
  /** Path to Homepage's services.yaml on the host, used to build the 1-tap Services launchpad. */
  homepage_services_yaml?: string;
}

interface GatusEndpointStatus {
  name: string;
  group?: string;
  results?: Array<{ success?: boolean; timestamp?: string; duration?: number }>;
}

const TIMEOUT_MS = 8_000;

function expandHome(p: string): string {
  return p.replace(/^~(?=\/)/, os.homedir());
}

function readEnvFile(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    for (const line of fs.readFileSync(expandHome(file), 'utf8').split('\n')) {
      const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
      if (m) out[m[1]!] = m[2]!.replace(/^["']|["']$/g, '');
    }
  } catch {
    // Missing env file handled by caller
  }
  return out;
}

async function fetchJson(
  url: string,
  init: RequestInit = {},
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; status: number; body: unknown }> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { ...init, signal: ctl.signal });
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    return { ok: res.ok, status: res.status, body };
  } finally {
    clearTimeout(timer);
  }
}

export function loadOpsSources(filePath: string | undefined): OpsSourcesConfig | null {
  if (!filePath) return null;
  const full = expandHome(filePath);
  if (!fs.existsSync(full)) return null;
  try {
    return JSON.parse(fs.readFileSync(full, 'utf8')) as OpsSourcesConfig;
  } catch {
    return null;
  }
}

/** Parse Homepage's services.yaml into flat launchpad entries. */
export function parseHomepageServicesYaml(rawYaml: string): Array<{ group: string; name: string; href: string; description?: string }> {
  const parsed = parseYaml(rawYaml);
  if (!Array.isArray(parsed)) return [];
  const out: Array<{ group: string; name: string; href: string; description?: string }> = [];
  for (const groupObj of parsed) {
    if (!groupObj || typeof groupObj !== 'object' || Array.isArray(groupObj)) continue;
    for (const [groupName, items] of Object.entries(groupObj as Record<string, unknown>)) {
      if (!Array.isArray(items)) continue;
      for (const itemObj of items) {
        if (!itemObj || typeof itemObj !== 'object' || Array.isArray(itemObj)) continue;
        for (const [svcName, meta] of Object.entries(itemObj as Record<string, unknown>)) {
          if (!meta || typeof meta !== 'object') continue;
          const m = meta as Record<string, unknown>;
          const href = typeof m.href === 'string' ? m.href.trim() : '';
          if (!href) continue;
          const desc = typeof m.description === 'string' ? m.description.trim() : undefined;
          out.push({ group: groupName, name: svcName, href, description: desc });
        }
      }
    }
  }
  return out;
}

async function collectHostsAndUps(cfg: OpsSourcesConfig, fetchImpl: typeof fetch): Promise<Section | null> {
  if (!cfg.beszel && !cfg.peanut) return null;
  const rows: Row[] = [];
  const errors: string[] = [];

  if (cfg.beszel) {
    try {
      const base = cfg.beszel.url.replace(/\/+$/, '');
      const env = cfg.beszel.env_file ? readEnvFile(cfg.beszel.env_file) : {};
      const email = cfg.beszel.email ?? env.BESZEL_EMAIL ?? '';
      const password = cfg.beszel.password ?? env.BESZEL_PASSWORD ?? '';
      let token = '';
      if (email && password) {
        const auth = await fetchJson(
          `${base}/api/collections/users/auth-with-password`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ identity: email, password }),
          },
          fetchImpl,
        );
        if (auth.ok && auth.body && typeof (auth.body as { token?: unknown }).token === 'string') {
          token = (auth.body as { token: string }).token;
        }
      }
      const res = await fetchJson(
        `${base}/api/collections/systems/records?perPage=50&sort=name`,
        { headers: token ? { Authorization: token } : {} },
        fetchImpl,
      );
      if (!res.ok) throw new Error(`Beszel HTTP ${res.status}`);
      const items = ((res.body as { items?: unknown[] } | null)?.items ?? []) as Array<Record<string, unknown>>;
      for (const s of items) {
        const name = String(s.name ?? 'host');
        const statusStr = String(s.status ?? 'unknown').toLowerCase();
        const info = (s.info ?? {}) as Record<string, unknown>;
        const cpu = typeof info.cpu === 'number' ? Math.round(info.cpu) : null;
        const mem = typeof info.mp === 'number' ? Math.round(info.mp) : null;
        const disk = typeof info.dp === 'number' ? Math.round(info.dp) : null;
        const temp = typeof info.t === 'number' && info.t > 0 ? Math.round(info.t) : null;
        const parts = [
          cpu !== null ? `CPU ${cpu}%` : null,
          mem !== null ? `RAM ${mem}%` : null,
          disk !== null ? `Disk ${disk}%` : null,
          temp !== null ? `${temp}°C` : null,
        ].filter(Boolean);
        const bad = statusStr !== 'up';
        const warn = !bad && ((disk !== null && disk >= 85) || (mem !== null && mem >= 90) || (temp !== null && temp >= 85));
        rows.push({
          title: name,
          detail: bad ? `Status: ${statusStr}` : parts.join(' · ') || 'up',
          status: bad ? 'bad' : warn ? 'warn' : 'ok',
        });
      }
    } catch (err) {
      errors.push(`Beszel: ${(err as Error).message}`);
    }
  }

  if (cfg.peanut) {
    try {
      const base = cfg.peanut.url.replace(/\/+$/, '');
      const upsName = cfg.peanut.ups ?? 'ups';
      const res = await fetchJson(`${base}/api/v1/devices/${encodeURIComponent(upsName)}`, {}, fetchImpl);
      if (!res.ok) throw new Error(`PeaNUT HTTP ${res.status}`);
      const d = (res.body ?? {}) as Record<string, unknown>;
      const st = String(d['ups.status'] ?? 'unknown');
      const charge = d['battery.charge'] !== undefined ? `${d['battery.charge']}%` : null;
      const load = d['ups.load'] !== undefined ? `${d['ups.load']}% load` : null;
      const runtimeSec = Number(d['battery.runtime']);
      const runtime = Number.isFinite(runtimeSec) && runtimeSec > 0 ? `${Math.round(runtimeSec / 60)}m runtime` : null;
      const onLine = st.includes('OL');
      rows.push({
        title: `UPS (${upsName})`,
        detail: [st, charge, load, runtime].filter(Boolean).join(' · '),
        status: onLine ? 'ok' : 'bad',
      });
    } catch (err) {
      errors.push(`UPS: ${(err as Error).message}`);
    }
  }

  if (rows.length === 0 && errors.length > 0) {
    return { id: 'hosts', kind: 'rows', title: 'Hosts & Power', error: errors.join('; ') };
  }
  const down = rows.filter((r) => r.status === 'bad').length;
  return {
    id: 'hosts',
    kind: 'rows',
    title: 'Hosts & Power',
    summary: down > 0 ? `${down} degraded` : `${rows.length} online`,
    rows,
  };
}

async function collectDockhandStacks(cfg: OpsSourcesConfig, fetchImpl: typeof fetch): Promise<Section | null> {
  if (!cfg.dockhand) return null;
  try {
    const base = cfg.dockhand.url.replace(/\/+$/, '');
    const env = cfg.dockhand.env_file ? readEnvFile(cfg.dockhand.env_file) : {};
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (env.PROXY_KEY) headers['X-Proxy-Key'] = env.PROXY_KEY;
    else if (env.DOCKHAND_TOKEN) headers.Authorization = `Bearer ${env.DOCKHAND_TOKEN}`;
    const res = await fetchJson(`${base}/api/git/stacks`, { headers }, fetchImpl);
    if (!res.ok) throw new Error(`Dockhand HTTP ${res.status}`);
    const list = Array.isArray(res.body)
      ? (res.body as Array<Record<string, unknown>>)
      : (((res.body as { stacks?: unknown[] } | null)?.stacks ?? []) as Array<Record<string, unknown>>);
    const rows: Row[] = list.map((s) => {
      const name = String(s.stackName ?? s.name ?? `stack-${s.id ?? '?'}`);
      const state = String(s.lastSyncStatus ?? s.status ?? 'ok').toLowerCase();
      const bad = state.includes('fail') || state.includes('error');
      const branch = typeof s.branch === 'string' ? s.branch : '';
      return {
        title: name,
        detail: [branch, state].filter(Boolean).join(' · '),
        status: bad ? 'bad' : 'ok',
      };
    });
    const badCount = rows.filter((r) => r.status === 'bad').length;
    return {
      id: 'stacks',
      kind: 'rows',
      title: 'Dockhand Stacks',
      summary: badCount > 0 ? `${badCount} sync error${badCount === 1 ? '' : 's'}` : `${rows.length} synced`,
      rows,
    };
  } catch (err) {
    return { id: 'stacks', kind: 'rows', title: 'Dockhand Stacks', error: (err as Error).message };
  }
}

async function collectForgejoPrs(cfg: OpsSourcesConfig, fetchImpl: typeof fetch): Promise<Section | null> {
  if (!cfg.forgejo || cfg.forgejo.repos.length === 0) return null;
  try {
    const base = cfg.forgejo.url.replace(/\/+$/, '');
    let token = '';
    if (cfg.forgejo.token_file) {
      const raw = fs.readFileSync(expandHome(cfg.forgejo.token_file), 'utf8').trim();
      const m = /(?:FORGEJO_TOKEN|TOKEN)=["']?([^"'\n]+)["']?/.exec(raw);
      token = m ? m[1]!.trim() : raw;
    }
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (token) headers.Authorization = `token ${token}`;
    const rows: Row[] = [];
    for (const repo of cfg.forgejo.repos) {
      const res = await fetchJson(`${base}/api/v1/repos/${repo}/pulls?state=open&limit=20`, { headers }, fetchImpl);
      if (!res.ok || !Array.isArray(res.body)) continue;
      for (const pr of res.body as Array<Record<string, unknown>>) {
        const num = pr.number;
        const title = String(pr.title ?? `PR #${num}`);
        const author = String((pr.user as { login?: unknown } | null)?.login ?? '');
        const htmlUrl = safeUrl(pr.html_url);
        rows.push({
          title: `${repo.split('/').pop()} #${num}: ${title}`,
          detail: author ? `by ${author}` : undefined,
          status: 'info',
          url: htmlUrl,
        });
      }
    }
    return {
      id: 'prs',
      kind: 'rows',
      title: 'Open PRs',
      summary: rows.length === 0 ? 'None open' : `${rows.length} open`,
      rows,
    };
  } catch (err) {
    return { id: 'prs', kind: 'rows', title: 'Open PRs', error: (err as Error).message };
  }
}

async function fetchGatusEndpoints(gatusUrl: string | undefined, fetchImpl: typeof fetch): Promise<GatusEndpointStatus[]> {
  if (!gatusUrl) return [];
  const res = await fetchJson(`${gatusUrl.replace(/\/+$/, '')}/api/v1/endpoints/statuses`, {}, fetchImpl);
  return res.ok && Array.isArray(res.body) ? (res.body as GatusEndpointStatus[]) : [];
}

function buildBackupsSection(endpoints: GatusEndpointStatus[]): Section | null {
  const backups = endpoints.filter((e) => (e.group ?? '').toLowerCase() === 'backups');
  if (backups.length === 0) return null;
  const rows: Row[] = backups.map((e) => {
    const last = e.results?.[e.results.length - 1];
    const ok = last?.success === true;
    return {
      title: e.name,
      detail: ok ? 'Healthy' : 'Failed or missed heartbeat',
      status: ok ? 'ok' : 'bad',
      time: last?.timestamp,
    };
  });
  const failing = rows.filter((r) => r.status === 'bad').length;
  return {
    id: 'backups',
    kind: 'rows',
    title: 'Backups',
    summary: failing > 0 ? `${failing} failing` : `${rows.length}/${rows.length} green`,
    rows,
  };
}

function buildLaunchpadSection(cfg: OpsSourcesConfig, endpoints: GatusEndpointStatus[]): Section | null {
  if (!cfg.homepage_services_yaml) return null;
  const full = expandHome(cfg.homepage_services_yaml);
  if (!fs.existsSync(full)) return null;
  try {
    const entries = parseHomepageServicesYaml(fs.readFileSync(full, 'utf8'));
    if (entries.length === 0) return null;
    const statusByName = new Map<string, boolean>();
    for (const e of endpoints) {
      const last = e.results?.[e.results.length - 1];
      if (last && typeof last.success === 'boolean') {
        statusByName.set(e.name.toLowerCase(), last.success);
      }
    }
    const rows: Row[] = entries.map((e) => {
      const gatusOk = statusByName.get(e.name.toLowerCase());
      return {
        title: e.name,
        detail: [e.group, e.description].filter(Boolean).join(' · '),
        status: gatusOk === undefined ? 'info' : gatusOk ? 'ok' : 'bad',
        url: safeUrl(e.href),
      };
    });
    return {
      id: 'launchpad',
      kind: 'rows',
      title: 'Services Launchpad',
      summary: `${rows.length} services`,
      rows,
    };
  } catch (err) {
    return { id: 'launchpad', kind: 'rows', title: 'Services Launchpad', error: (err as Error).message };
  }
}

export async function collectExtraOpsSections(
  cfg: OpsSourcesConfig | null,
  gatusUrl: string | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<Section[]> {
  if (!cfg) return [];
  const [gatusEndpoints, hosts, stacks, prs] = await Promise.all([
    fetchGatusEndpoints(gatusUrl, fetchImpl).catch(() => []),
    collectHostsAndUps(cfg, fetchImpl),
    collectDockhandStacks(cfg, fetchImpl),
    collectForgejoPrs(cfg, fetchImpl),
  ]);
  const backups = buildBackupsSection(gatusEndpoints);
  const launchpad = buildLaunchpadSection(cfg, gatusEndpoints);
  return [hosts, backups, stacks, prs, launchpad].filter((s): s is Section => s !== null);
}
