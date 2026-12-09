/**
 * `ncl ops redeploy-stack`: an approval-gated Dockhand redeploy.
 *
 * Dockhand's free plan has no scoped tokens, so agents never hold one. They
 * request the named action here; an agent caller is held for the owner's
 * Approve/Deny card (access 'approval'), and only an approved replay reaches
 * the handler, which runs on the host with the token from a private env file.
 * Only the git-stack deploy endpoint is reachable, for a numeric stack id.
 *
 * Before the hold, `preApproval` resolves the id against Dockhand: an unknown
 * id is refused with no card, and the card names the stack, host and action.
 */
import { log } from '../../log.js';
import { registerResource } from '../crud.js';
import { dockhand, getJson, SAFE_NAME } from './dockhand-api.js';
import {
  describeUpdate,
  formatVersions,
  imageVersions,
  resolveUpdate,
  runUpdate,
  type VersionRow,
} from './dockhand-updates.js';

const DEPLOY_TIMEOUT_MS = 5 * 60_000;

export const DEFAULT_BLOCKED_STACKS = [
  'dockhand',
  'hawser',
  'caddy',
  'pangolin',
  'pocket-id',
  'gatus-watchdog',
  'tailscale-exit',
  'newt',
  'nanoclaw',
  'argus',
] as const;

export function isBlockedStackName(name: string): boolean {
  const n = name.trim().toLowerCase();
  const extra = (process.env.OPS_BLOCKED_STACKS ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const blocked = new Set<string>([...DEFAULT_BLOCKED_STACKS, ...extra]);
  if (blocked.has(n)) return true;
  for (const b of blocked) {
    if (n === b || n.startsWith(`${b}-`) || n.endsWith(`-${b}`)) return true;
  }
  return false;
}

export function assertUnblockedStack(name: string, action: string): void {
  if (isBlockedStackName(name)) {
    throw new Error(`Stack "${name}" is protected and cannot be modified via ${action}.`);
  }
}

export function parseComposePath(value: unknown): string {
  const p = String(value ?? '')
    .trim()
    .replace(/^\/+/, '');
  if (!/^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*\/(docker-compose\.ya?ml|compose\.ya?ml)$/i.test(p)) {
    throw new Error('--compose-path must be "<host>/<service>/docker-compose.yml" or "compose.yaml"');
  }
  const [hostDir, serviceDir] = p.split('/');
  if (hostDir?.toLowerCase() === 'vps-01' || hostDir?.toLowerCase() === 'nanoclaw-vm') {
    throw new Error(`Compose path "${p}" targets a protected host directory and cannot be registered.`);
  }
  if (serviceDir && isBlockedStackName(serviceDir)) {
    throw new Error(`Compose path "${p}" targets protected stack "${serviceDir}" and cannot be registered.`);
  }
  return p;
}

export function parseStackId(value: unknown): number {
  const raw = String(value ?? '').trim();
  if (!/^[1-9][0-9]{0,6}$/.test(raw)) throw new Error('--stack must be a positive integer (digits only)');
  return Number(raw);
}

export interface StackInfo {
  id: number;
  name: string;
  host: string;
}

/** Resolve a git stack id to its name and host. Throws for unknown ids or odd data. */
export async function lookupStack(id: number): Promise<StackInfo> {
  const { base, token } = dockhand();
  const stack = await getJson(base, token, `/api/git/stacks/${id}`);
  if (stack.status === 404) throw new Error(`No Dockhand git stack with id ${id}. Refused; no approval was requested.`);
  const s = stack.body as { id?: unknown; stackName?: unknown; environmentId?: unknown } | null;
  if (!s || s.id !== id || typeof s.stackName !== 'string')
    throw new Error(`Could not verify git stack ${id} (Dockhand answered ${stack.status}).`);
  if (!SAFE_NAME.test(s.stackName)) throw new Error(`Git stack ${id} has an unexpected name; refusing.`);
  let host = 'unknown host';
  if (Number.isInteger(s.environmentId)) {
    const env = await getJson(base, token, `/api/environments/${s.environmentId}`);
    const name = (env.body as { name?: unknown } | null)?.name;
    if (typeof name === 'string' && SAFE_NAME.test(name)) host = name;
  }
  return { id, name: s.stackName, host };
}

export function describeRedeploy(info: StackInfo): string {
  return [
    `Stack: ${info.name} (git stack #${info.id})`,
    `Host: ${info.host}`,
    'Action: redeploy from git (pull, then docker compose up)',
  ].join('\n');
}

export function describeRemoveStack(info: StackInfo): string {
  return [
    `Stack: ${info.name} (git stack #${info.id})`,
    `Host: ${info.host}`,
    'Action: stop and unregister Dockhand git stack ONLY (never deletes Docker volumes or host data)',
  ].join('\n');
}

export async function removeStack(id: number): Promise<string> {
  const { base, token } = dockhand();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), DEPLOY_TIMEOUT_MS);
  try {
    const res = await fetch(`${base}/api/git/stacks/${id}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      signal: ctl.signal,
    });
    const body = (await res.text()).slice(-1000);
    log.info('ops remove-stack', { id, status: res.status });
    if (!res.ok) throw new Error(`Dockhand answered ${res.status}: ${body.slice(0, 300)}`);
    return `Unregistered git stack ${id} (HTTP ${res.status}; volumes and host data untouched).`;
  } finally {
    clearTimeout(timer);
  }
}

export async function registerStack(args: {
  name: string;
  envId: number;
  repoId: number;
  composePath: string;
  branch: string;
}): Promise<string> {
  const { base, token } = dockhand();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), DEPLOY_TIMEOUT_MS);
  try {
    const res = await fetch(`${base}/api/git/stacks`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        stackName: args.name,
        environmentId: args.envId,
        repositoryId: args.repoId,
        composePath: args.composePath,
        branch: args.branch,
      }),
      signal: ctl.signal,
    });
    const body = (await res.text()).slice(-1000);
    log.info('ops register-stack', { name: args.name, envId: args.envId, status: res.status });
    if (!res.ok) throw new Error(`Dockhand answered ${res.status}: ${body.slice(0, 300)}`);
    return `Registered git stack "${args.name}" from ${args.composePath} (HTTP ${res.status}).`;
  } finally {
    clearTimeout(timer);
  }
}

export async function redeployStack(id: number): Promise<string> {
  const { base, token } = dockhand();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), DEPLOY_TIMEOUT_MS);
  try {
    const res = await fetch(`${base}/api/git/stacks/${id}/deploy`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' },
      signal: ctl.signal,
    });
    const body = (await res.text()).slice(-1500);
    log.info('ops redeploy-stack', { id, status: res.status });
    if (!res.ok) throw new Error(`Dockhand answered ${res.status}: ${body.slice(0, 300)}`);
    return `Deploy of git stack ${id} finished (HTTP ${res.status}). Last output:\n${body}`;
  } finally {
    clearTimeout(timer);
  }
}

registerResource({
  name: 'op',
  plural: 'ops',
  table: 'ops',
  description: 'Approval-gated homelab operations that run on the host.',
  idColumn: 'id',
  columns: [],
  operations: {},
  customOperations: {
    'redeploy-stack': {
      access: 'approval',
      description:
        'Redeploy one Dockhand git stack by numeric id (find ids with GET /api/git/stacks on the read-only Dockhand proxy). Requires the owner to approve each request.',
      args: [{ name: 'stack', type: 'number', required: true, description: 'Numeric Dockhand git stack id.' }],
      examples: ['ncl ops redeploy-stack --stack 24'],
      preApproval: async (raw) => {
        const info = await lookupStack(parseStackId(raw.stack));
        assertUnblockedStack(info.name, 'redeploy-stack');
        return describeRedeploy(info);
      },
      handler: async (args): Promise<string> => {
        const id = parseStackId(args.stack);
        const info = await lookupStack(id); // re-check after approval: the stack may have been removed meanwhile
        assertUnblockedStack(info.name, 'redeploy-stack');
        return redeployStack(id);
      },
      formatHuman: (data) => String(data),
    },
    'register-stack': {
      access: 'approval',
      description:
        'Register a new Dockhand git stack from a compose file already merged on main. Protected edge/identity stacks are refused. Requires the owner to approve each request.',
      args: [
        { name: 'name', type: 'string', required: true, description: 'Stack name (safe alphanumeric/dash).' },
        { name: 'env', type: 'number', required: true, description: 'Dockhand environment id.' },
        { name: 'repo', type: 'number', required: true, description: 'Dockhand git repository id.' },
        {
          name: 'compose-path',
          type: 'string',
          required: true,
          description: 'Path on main, e.g. ubuntu-01/myservice/docker-compose.yml.',
        },
        { name: 'branch', type: 'string', description: 'Git branch (default: main).' },
      ],
      examples: [
        'ncl ops register-stack --name myservice --env 3 --repo 1 --compose-path ubuntu-01/myservice/docker-compose.yml',
      ],
      preApproval: async (raw) => {
        const name = String(raw.name ?? '').trim();
        if (!SAFE_NAME.test(name)) throw new Error('--name must be a safe stack name');
        assertUnblockedStack(name, 'register-stack');
        const envId = parseStackId(raw.env);
        const repoId = parseStackId(raw.repo);
        const composePath = parseComposePath(raw['compose-path']);
        const branch = String(raw.branch ?? 'main').trim() || 'main';
        if (branch !== 'main') throw new Error('--branch must be "main"');
        return [
          `Stack: ${name}`,
          `Environment: #${envId} · Repository: #${repoId}`,
          `Compose path: ${composePath} (branch: main)`,
          'Action: register new Dockhand git stack',
        ].join('\n');
      },
      handler: async (args): Promise<string> => {
        const name = String(args.name ?? '').trim();
        if (!SAFE_NAME.test(name)) throw new Error('--name must be a safe stack name');
        assertUnblockedStack(name, 'register-stack');
        const envId = parseStackId(args.env);
        const repoId = parseStackId(args.repo);
        const composePath = parseComposePath(args['compose-path']);
        const branch = String(args.branch ?? 'main').trim() || 'main';
        if (branch !== 'main') throw new Error('--branch must be "main"');
        return registerStack({ name, envId, repoId, composePath, branch });
      },
      formatHuman: (data) => String(data),
    },
    'remove-stack': {
      access: 'approval',
      description:
        'Stop and unregister one Dockhand git stack by numeric id. Never deletes Docker volumes or host data. Protected edge/identity stacks are refused. Requires the owner to approve each request.',
      args: [{ name: 'stack', type: 'number', required: true, description: 'Numeric Dockhand git stack id.' }],
      examples: ['ncl ops remove-stack --stack 24'],
      preApproval: async (raw) => {
        const info = await lookupStack(parseStackId(raw.stack));
        assertUnblockedStack(info.name, 'remove-stack');
        return describeRemoveStack(info);
      },
      handler: async (args): Promise<string> => {
        const id = parseStackId(args.stack);
        const info = await lookupStack(id);
        assertUnblockedStack(info.name, 'remove-stack');
        return removeStack(id);
      },
      formatHuman: (data) => String(data),
    },
    'update-containers': {
      access: 'approval',
      description:
        "Pull the newer image and recreate containers that Dockhand's update check flagged (GET /api/containers/pending-updates?env=<id> on the read-only proxy). Up to 10 names per request, one host per request. Databases, caches and network/VPN containers are refused unless --include-risky true. No automatic rollback. Requires the owner to approve each request.",
      args: [
        {
          name: 'env',
          type: 'number',
          required: true,
          description: 'Dockhand environment id (see GET /api/environments).',
        },
        { name: 'containers', type: 'string', required: true, description: 'Comma-separated container names.' },
        {
          name: 'include-risky',
          type: 'boolean',
          description: 'Allow database/cache/network containers. Request these one at a time.',
        },
      ],
      examples: [
        'ncl ops update-containers --env 3 --containers homepage,code-server',
        'ncl ops update-containers --env 3 --containers outline-redis --include-risky true',
      ],
      preApproval: async (raw) => describeUpdate(await resolveUpdate(raw)),
      handler: async (args): Promise<string> => runUpdate(await resolveUpdate(args)), // re-checked after approval
      formatHuman: (data) => String(data),
    },
    'image-versions': {
      access: 'open',
      description:
        'Read-only: current and available version for containers with a pending update (or the named ones), read from the image registry without pulling. Shows ? when an image carries no version label.',
      args: [
        { name: 'env', type: 'number', required: true, description: 'Dockhand environment id.' },
        {
          name: 'containers',
          type: 'string',
          description: 'Optional comma-separated names; default is every container with a pending update.',
        },
        { name: 'arch', type: 'string', description: 'amd64 (default), arm64 or arm.' },
      ],
      examples: ['ncl ops image-versions --env 4'],
      handler: async (args): Promise<VersionRow[]> => imageVersions(args),
      formatHuman: (data) => formatVersions(data as VersionRow[]),
    },
  },
});
