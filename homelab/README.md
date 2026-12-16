# Homelab notes (fork-local)

Installation-specific setup for this fork. Kept in `homelab/` so it stays out of upstream diffs.
Plan doc: "Proactive Agent Plan — NanoClaw on Homelab" (Claude Docs).

## Current state (production since 2026-11-22)

- NanoClaw v2 from `nanocoai/nanoclaw` (remote `upstream`), fork at `bolero/nanoclaw`; upstream merged regularly.
- Host: Ubuntu VM on Proxmox, Docker Engine, agent images built locally (no hardened image). Gateway: OneCLI (`NANOCLAW_GATEWAY_PROVIDER=onecli`).
- Claude: subscription via `claude setup-token`, stored in OneCLI (`authMode: oauth`). No API key.
- Channel: the Bono app (`app`) only, several agents (personal assistants, family, ops, local-model). Telegram was removed 2026-12-02 (`.claude/skills/add-telegram` re-adds it).
- Host service: systemd user unit `nanoclaw-v2-<slug>` (created by `nanoclaw.sh`). Sidecars and timers are systemd user units too (`homelab/systemd/`); the launchd templates in `homelab/launchd/` are from the Mac mini trial.
- Deploy: `git pull` → `pnpm run build` → `pnpm exec tsx scripts/upgrade-state.ts set` → `bash setup/lib/restart.sh`.

## Verified (Mac mini trial, 2026-11)

| Test | Result |
|---|---|
| Claude subscription through the gateway | Pass |
| Telegram Approve/Deny (`install_packages`) | Pass |
| Gatus-style webhook → agent reply in Telegram | Pass |
| Webhook as a launchd service | Pass |
| Agent SSH access (per-agent key mounted read-only into one group) | Pass |
| Codex on ChatGPT | Parked (see below) |
| Aperture + `X-Job-Name` | Not tested (needs Aperture) |
| OpenCode (Gemma local / Gemini Flash) | Not tested |
| Browser worker on the Mac mini | Not tested |

## Gatus webhook sidecar

`scripts/gatus-webhook.ts` receives `POST /alert` and injects the alert into the agent through
`data/cli.sock` (the CLI admin channel), addressed to the target chat. No NanoClaw core
changes. Debounce: repeat alerts per endpoint are dropped for `REPEAT_SUPPRESS_MIN`; a recovery is
held `RESOLVE_DELAY_SEC` and dropped if the check re-triggers.

First use needs one owner approval: the sender `cli:local` is unknown, so NanoClaw sends an approval
card to the owner's app chat. Approve it once.

Setup:

```bash
mkdir -p ~/.config/nanoclaw && chmod 700 ~/.config/nanoclaw
cp homelab/gatus-webhook.env.example ~/.config/nanoclaw/gatus-webhook.env
chmod 600 ~/.config/nanoclaw/gatus-webhook.env
# edit it: set WEBHOOK_SECRET (openssl rand -hex 24), WEBHOOK_HOST (tailscale ip -4), TARGET_PLATFORM_ID
```

Run by hand to test: `homelab/run-gatus-webhook.sh`.

Run as a service: on the VM a systemd user unit running `homelab/run-gatus-webhook.sh`; on macOS launchd:

```bash
sed -e "s|__REPO__|$PWD|g" -e "s|__HOME__|$HOME|g" \
  homelab/launchd/com.nanoclaw-gatus-webhook.plist.template \
  > ~/Library/LaunchAgents/com.nanoclaw-gatus-webhook.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.nanoclaw-gatus-webhook.plist
```

Then add `homelab/gatus-alert.yaml` to the Gatus config on the VPS (use the same secret) and allow the VPS's
Tailscale tag to reach port 8787 on this host in the ACLs. The sidecar binds to the Tailscale IP only.

## Codex (parked)

- `pnpm exec tsx setup/index.ts --step provider-auth codex` needs `codex` on PATH. npm's global bin here is
  `/Users/bolero/node/bin`, so `export PATH="/Users/bolero/node/bin:$PATH"` (added to `~/.zshrc`).
- The first attempt switched agent `bono` to Codex before auth finished; the container then crashed with
  `EACCES: permission denied, open '/home/node/.codex/config.toml'`. Fix: `ncl groups config update --id <group> --provider claude`
  then `ncl groups restart --id <group>`.
- Retry on a separate test agent group, never on `bono`. Check the `EACCES` error again once the login is stored.

## Agent SSH access (generic)

Each agent gets its own key, kept outside `~/.ssh` (the mount allowlist blocks paths containing `.ssh`, `id_ed25519`,
`private_key` or `credentials`). For a NanoClaw group: put the key, an ssh `config`, `known_hosts` and an `ssh-wrap` script in one
directory, allow it in `~/.config/nanoclaw/mount-allowlist.json` (read-only), then `ncl groups config add-mount --id <group>
--host <dir> --container agent-ssh --ro` and `ncl groups restart`. The image has `git` but not `ssh`: approve `install_packages` for
`openssh-client` and `libnss-wrapper`. The container runs as the host uid, which has no `/etc/passwd` entry, and OpenSSH refuses to
run without one, so `ssh-wrap` uses `nss_wrapper` (`LD_PRELOAD`) to fake it; set `git config --global core.sshCommand ~/.ssh/ssh-wrap`.
Give the mount only to a test group, never the group that reads outside messages.

## Home assistant pieces (generic)

- `home.example.yaml` → copy to `~/.config/nanoclaw/home.yaml` (mode 0600) and fill in. Validate with
  `pnpm exec tsx scripts/home-config.ts`. Nothing personal lives in the repo.
- **Google broker** (`scripts/google-broker.ts`): holds Google refresh tokens; agents reach it as an MCP
  server at `http://host.docker.internal:8791/google/mcp` through the credential gateway, which injects a
  per-agent `X-Caller-Key`. Gmail read-only; calendar writes are tagged and only the creating agent can
  delete them. Install: fill `launchd/com.nanoclaw-google-broker.plist.template` (`__REPO__`, `__HOME__`)
  into `~/Library/LaunchAgents/`, then `launchctl bootstrap gui/$(id -u) <plist>`. Consent per account:
  `pnpm exec tsx scripts/google-authorize.ts <account>` (loopback PKCE with your Desktop OAuth client;
  `GOOGLE_CLIENT_FILE` points at it). Health: `GET /health` (503 while any account needs consent).
- **Mail triage** (`scripts/mail-triage.ts`, mailbox `mode: triaged`): starred mail stays the trusted path;
  other mail matching `triage.query` is sent to Gemini Flash on Vertex AI (no tools, JSON schema) and the
  agent only gets the validated summary line (type, action, due date, sender from the header). Triaged items
  are suggestions: the agent asks before acting, and `mail_get` stays closed until the owner stars the
  message or asks for a search. Failed triage is retried, never passed through raw. Setup: in the Cloud
  project enable the Vertex AI API, create a service account with `roles/aiplatform.user`, save its JSON
  key as `~/.config/nanoclaw/vertex-sa.json` (mode 0600, or set `VERTEX_SA_FILE`), use a paid (billed)
  project, check the current data-retention settings, then switch the mailbox to `mode: triaged` and
  restart the broker.
- **Caller keys**: `scripts/bridge-policy.ts add-caller <agent> --onecli-agent <id> --host <bridge host>`
  (host-side MCP bridges) or `--target google` (broker). Keys go straight into OneCLI; only hashes are kept.
- **App dashboard** (`scripts/dashboard-feed.ts`): fills the Bono app's Today and Ops boards from home.yaml
  `dashboard` (audience per board = app handles, Today calendars, Gatus URL, optional weather location). Host-side
  only: reads Google grants with read scopes, Gatus, `alerts.db` and `ncl tasks/approvals list`; writes
  `data/app-channel/dashboard.json`, which the app channel serves per audience. Run `homelab/run-dashboard-feed.sh`
  from a timer (systemd user `.service` with `Type=oneshot` + `.timer` with `OnUnitActiveSec=5min`).
- **Agent tools** (`agent-tools/`): `nudges.ts` (Bun) — nudge record, numbered brief replies, auto-action
  ledger with undo; `family-plan.ts` (Bun) — meal plan and who drives the kids, read by the dashboard
  (`dashboard.family_plan`); `seerr.ts` (Bun) — film/TV search, requests for a named family member, pending
  approvals (Seerr URL in `seerr.url` beside it; the gateway injects the API key). Copy into `groups/<folder>/tools/`. Tests: run `bun test` inside the agent image.
- **Bills payment check** (`scripts/bills-verify.ts`, timer 10:20 and 19:20): when a reminder in the `Bills`
  list is marked done, the local model looks for that account's payment confirmation mail (the biller's own
  domains, and any sender naming the biller, e.g. bank bill pay). Found: a "Payment confirmed" line on the
  reminder. None after `grace_days`: one notice to the owner's app. Accounts from `bills.yaml` (or
  `bills.proposed.yaml`, written by `scripts/bills-bootstrap.ts`); config `~/.config/nanoclaw/bills-verify.json`
  (see `bills-verify.example.json`); bridge key `bills-bridge.key` (host script `bills`, `Bills` list only).
- **Reminders → Karakeep** (`scripts/reminders-links.ts`, timer every 30 min 07:00–21:00): open reminders that only
  keep a web link ("🔗 …" share captures, or ones the local model calls read-later) are saved to Karakeep, annotated
  and completed; one daily Home notice with Undo rows (`[item] undo links:<id>` → the agent re-opens the reminder).
  Config `~/.config/nanoclaw/reminders-links.json` (see `reminders-links.example.json`); bridge key from
  `bridge-policy.ts add-script-key links`; Karakeep API key per person in a 0600 file. `--dry-run` changes nothing.
- **Hotel bookings** (`scripts/mail-hotels.ts`, part of the local mail review): a booking confirmation adds the stay
  (check-in through check-out, confirmation number, address) and a "free cancellation ends in 3 days" event to a write
  calendar, plus a 9 pm reminder two days before the last free-cancellation day; one Home card with Undo
  (`hotel:<key>`, applied by the host: `--undo-only` run). A changed booking replaces them, a cancellation removes them;
  the same booking in two inboxes is added once (`data/mail-review/hotels.json`). Time zones: stay dates are the
  hotel's; the deadline is a moment in the hotel's zone (from the model's IANA `time_zone`, or the zone the email
  states it in; a missing time = start of that hotel day), and the event and 9 pm reminder use its date at home. Config: `"hotels": {"calendar",
  "reminders_url", "reminders_list", "bridge_key_file"}` in `mail-review.json`; key from
  `bridge-policy.ts add-script-key travel` (that list only).
- **Local mail review** (`scripts/mail-review-local.ts`, timer every 15 min): classifies new mail with a local model
  (Ollama), one mailbox at a time under a lock. Profiles in `~/.config/nanoclaw/mail-review.json` (one per person:
  handle, Gmail account, optional own task bridges); state in `data/mail-review/<handle>/`. Point
  `MAIL_REVIEW_OLLAMA` at the model host's IP: recent Ollama releases answer 403 to any Host header that is not an IP
  or localhost (a proxy in front can instead rewrite Host to `localhost:11434`).
- **Shared app chat** (`ncl app share --name family --agent family --users bolero,jordan` + `.env`
  `APP_SHARED_CONVERSATIONS=app:family=bolero,jordan`): one Family chat both parents see, answered by the family agent
  (wire it with an `@pip` engage pattern and `accumulate`). Members list, read, post, sync and stream it and get
  pushes for each other's messages; anyone else gets 404.
- **Asker stamp on agent messages** (`askedBy` / `askedIn`, shown to the receiver as `asked_by` / `asked_in`): set by
  the host, never by the sender. `askedBy` is the user whose messages woke the sending agent and were in progress when
  it wrote; null for scheduled runs or when two people were in play. Personal assistants answer the family agent's
  `[lookup]` only when `asked_by` is their own person, so a shared chat can use the asker's own mail without leaking it.
- **`household` MCP** (relay-server on ubuntu-01, `https://relay.example.com/mcp`): Spaces (Markdown brief + change
  log), kid classes, the Driver Matrix, the Family Handbook and store-routed shopping. Per-agent `X-Caller-Key` from
  OneCLI (host `relay.example.com`, path `/mcp`); relay-server keeps only the hashes. relay-server also serves the
  app's feature screens the app channel lacks (`/v1/spaces`, `shopping`, `handbook`, `watchers`, `driver-matrix`,
  `classes`, `mutations`, `ledger`, `usage`, `integrations`): a reverse proxy sends those paths to it and everything
  else to the app channel. It checks each phone's token against the app channel's `GET /v1/me` (`NANOCLAW_URL`), so
  pairing and revocation happen only here.
- **Long-running sidecars** (`nanoclaw-google-broker`, `nanoclaw-gatus-webhook`, `nanoclaw-dockhand-ro-proxy`): each
  unit has a drop-in `restart-with-host.conf` with `PartOf=<host unit>`, so `bash setup/lib/restart.sh` restarts them
  too and a deploy never leaves old code running. Add the same drop-in to any new long-running sidecar.

## Rules for this install

- Never set `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN`; the subscription token lives in OneCLI only.
- Keep each subscription single-user on its official client.
- Test new providers on a separate group, not the main chat.
- Don't mount the Docker socket into agent containers.

## Moved to a VM (done)

The host moved from the Mac mini to a Proxmox VM on 2026-11-13; Telegram was removed on 2026-12-02 (the app is
the only chat channel). Install-specific steps live in the owner's private runbook, not here.
