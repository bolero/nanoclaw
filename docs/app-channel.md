# App channel

A native phone/tablet client channel. The host serves a small JSON + Server-Sent-Events API; the app pairs once with a one-time code and then talks to its agents like any other channel. Code: `src/channels/app.ts`, `src/channels/app/`.

## Enable

Add to `.env` and restart the host:

```
APP_CHANNEL_PORT=3100                                    # off when unset
APP_CHANNEL_HOST=127.0.0.1                               # default; keep it on loopback
APP_CHANNEL_PUBLIC_URL=https://<host>.<tailnet>.ts.net   # what the phone connects to (used in pairing links)
```

Publish privately with Tailscale, which gives iOS the TLS certificate it needs, e.g. `tailscale serve --bg --https=443 http://127.0.0.1:3100`. Do not expose the port on a LAN or the internet.

## Push notifications (optional)

```
APP_APNS_KEY_FILE=~/.config/nanoclaw/apns/AuthKey_XXXXXXXXXX.p8   # owner-only file, outside every agent mount
APP_APNS_KEY_ID=XXXXXXXXXX
APP_APNS_TEAM_ID=XXXXXXXXXX
APP_APNS_TOPIC=<app bundle id>
APP_PUSH_QUIET_HOURS=21-7        # local hours; "off" to disable
APP_PUSH_URGENT_AGENTS=ops       # agent folders that break through quiet hours
```

Pushes go out for "needs you" cards, and for other agent messages only when the agent spoke first (nobody wrote in that conversation in the last 10 minutes). Nothing is pushed while the person has the app open. In quiet hours notifications arrive silently, except from urgent agents. The lock screen shows the agent name and the first line; the badge is the number of open cards.

## Set up a person

```
ncl app connect --user alex --agent main --home   # Home chat (approvals land here), answered by `main`
ncl app connect --user alex --agent family        # a direct chat with another agent
ncl app pair --user alex --name "Alex"            # one-time code, valid 10 minutes
ncl app devices [--user alex]
ncl app revoke --id <device id>
ncl app avatar --agent family --file family.png --color '#f59e0b'
```

The person is NanoClaw user `app:<handle>`. `connect` adds them as a member of the agent group; owner/admin roles are granted as usual (`ncl roles grant`). Conversation ids are platform ids: `app:<handle>` (Home) and `app:<handle>:<agentFolder>`. Agents see them as destinations named `app-<handle>-home` / `app-<handle>-<agent>`; the resident `app-formatting` container skill tells them that origin means full Markdown is fine.

## Shared chats, several apps, ops approvals

```
APP_SHARED_CONVERSATIONS=app:family=alex,jordan   # one chat several users see; `;` separates several
APP_APNS_TOPICS=com.example.ops:ops               # `<bundle id>:<agent folder>` for a dedicated app
APP_APPROVAL_AGENT_CHATS=ops                      # agent folders whose approval cards go to that agent's own chat
OPS_APPROVAL_MAX_PER_HOUR=5                       # owner-only (ops) approval requests per agent group per hour
```

- **Shared chat:** `ncl app share --name family --agent family --users alex,jordan` creates and wires it. Messages are stored once; every member lists, reads, posts, syncs, streams, answers cards and opens files in it and gets pushes for the others' messages; anyone else gets 404. Archiving a message archives it for every member.
- **Asker stamp:** in a shared chat the text no longer says who asked, so the host stamps `askedBy` on agent-to-agent messages (the one user whose chat messages the sending agent was handling; null for scheduled runs or when two people's messages were in play). Receivers see it as `asked_by`. A personal assistant can use it to answer another agent's lookup only for its own person.
- **Dedicated apps:** a device registers its APNs topic (its bundle id) at pairing or with `PUT /devices/me/push`. A device on a dedicated topic sees only `app:<handle>:<folder>` for its folder; the main app hides that folder once the person has an active, push-registered device on the dedicated topic.
- **Ops approvals:** actions starting `ops:` or `cli:ops:` (or with `resource: ops`) go to owners only, never to admins, and are rate limited.

### Server-side device checks

Face ID in the app is a convenience; the server decides on the device token alone, so it also checks which app the device belongs to:

- `/hestia/*` answers only devices registered on the main app's topic (`APP_APNS_TOPIC`): never a dedicated app, and never a token that never registered with an app (old simulators, scripts).
- An owner-only approval card cannot be answered from a device with no app topic (403).

Revoke devices you no longer use: `ncl app devices`, then `ncl app revoke --id <device id>`.

## API

All routes are under `/v1`; everything except `health` and `pair` needs `Authorization: Bearer <token>`.

| Route | Purpose |
|---|---|
| `GET /health` | liveness |
| `POST /pair` `{code, deviceName, topic?}` | → `{token, deviceId, user}`; the token is shown once and stored hashed |
| `GET /me` | user and device |
| `GET /conversations` | the caller's conversations, their agents (name, colour, avatar URL) and last message |
| `GET /conversations/:id/messages?before=<iso>&limit=` | page of one conversation, newest first |
| `POST /conversations/:id/messages` `{text, clientId?, voice?, attachments?: [{name, mimeType, data}]}` | send; base64 attachments, 30 MB body cap; `clientId` makes retries idempotent; `voice: true` (spoken in voice mode) shows the text as sent but gives the agent `[voice] <text>`, so the `app-formatting` skill answers short and speakable |
| `GET /feed?before=&limit=` | `{needsYou, messages}`: open cards plus agent messages across all conversations |
| `GET /sync?after=<rev>&limit=` | every message created or changed after `rev`, for the offline cache |
| `POST /actions` `{messageId, value}` | answer a card (approval or agent question); 403 for an owner-only card from a device with no app topic |
| `POST /items` `{messageId, itemId, action, arg?}` | press a per-item button (`done`, `snooze` with `1d`/`3d`/`1w`, `next`, `drop`, `stop`, `add`, `dismiss`); 409 if already handled |
| `GET/POST /conversations/:id/handled` `{id, title?, handled?}` | dashboard items a member of a shared chat marked handled, for every member; `handled: false` undoes it; kept 180 days |
| `POST /archive` `{messageId \| messageIds[], archived}` | archive a message from Home (or `archived: false` to bring it back); a suggestion is archived automatically once all its items are handled |
| `POST /feedback` `{messageId, value}` | mark an agent message `useful`, `not_useful` or `clear`; recorded only, the agent is not woken |
| `GET /events` | SSE: `message` (id = rev) and `typing` events; resumes from `Last-Event-ID` |
| `GET /files/:id` | attachment bytes |
| `GET /agents/:folder/avatar` | avatar image |
| `GET /dashboard` | `{generatedAt, timezone, boards}`: boards from the collector file (`APP_DASHBOARD_FILE`, default `data/app-channel/dashboard.json`) whose `audience` lists the caller's handle; 404 when there is none |
| `PUT /devices/me/push` `{apnsToken, environment, topic?}` | register for push; `environment` is `development` (direct installs) or `production` (TestFlight) |
| `POST /speech` `{text, voice?}` | MP3 of `text` (≤1200 chars) from the host's text-to-speech server (`APP_TTS_URL`, OpenAI-compatible, e.g. Kokoro-FastAPI; `APP_TTS_MODEL`, `APP_TTS_VOICE`). 503 when none is set up or it fails: the app falls back to the phone's own voice |
| `GET /hestia/records` | Private tab: every household record's `{id, title, fields, expires?}` (labels only, no values); Hestia users on the main app only, `no-store` |
| `GET /hestia/expiring?days=60` | records expiring within `days` (1–366), soonest first: `{id, title, expires}` |
| `POST /hestia/reveal` `{record, field}` | one value, audited (who, record, field; never the value); `no-store`. Errors: 403 not a Hestia user, 404 no such field, 409 records not connected, 503 records unreachable |

Message: `{id, rev, conversationId, direction: in|out, kind: text|card, text (Markdown), card?: {questionId, title, question, options[{label, value, style?}], resolution?}, files[{id, filename, mimeType, size}], senderName, failure, category, items?, feedback: useful|not_useful|null, archivedAt, createdAt, updatedAt, expiresAt?}`.

`expiresAt` marks a private text held only in the host's memory (a host-answered Hestia reply). The stored row has a placeholder. A client must drop the text at that time, never save it, and keep it out of previews; the server then re-sends the message with the placeholder.

The channel keeps its own store in `data/app-channel/` (devices, pairing codes, message mirror, files, avatars); routing state stays in the central DB.

## Hestia records (1Password)

Hestia's records are one shared household set: every handle in `HESTIA_USERS` may read every record. With `HESTIA_RECORDS=1password` the host reads the vault named `HESTIA_OP_VAULT` (default `Household Records`) through `@1password/sdk`, using a read-only service-account token in `HESTIA_OP_TOKEN_FILE` (default `~/.config/hestia/op-token`, mode 600). Nothing is installed on the machine beyond NanoClaw's npm dependencies; the host needs outbound HTTPS to 1Password.

- Fields offered: every non-empty field and the notes, except one-time codes, SSH keys and login passwords. A duplicate label gets its section name.
- Expiry: a Date or month/year field whose label contains "expir" (Passport and Driver License items have one). The SDK returns the built-in ones as Unsupported with no value; those are read through their secret reference (`op://vault/item/expiry_date`).
- The list (labels and dates only) is reused for 5 minutes; a value is fetched fresh for each read and never cached.

## Quiet hours (install-wide)

One setting, `data/quiet-hours.json`, read live: app pushes go silent (passive) inside the window, except for
`APP_PUSH_URGENT_AGENTS`, and agents check it with `ncl quiet-hours get` before non-urgent messages.
Change it with `ncl quiet-hours set [--enabled true|false] [--start HH:MM] [--end HH:MM]` (install timezone).
Agents may run `set` on a person's request; it is approval-gated, so the owner confirms on a card. Until the file
exists, `APP_PUSH_QUIET_HOURS` (`21-7` or `off`) is the default.

## Who may change what (rule for every agent-changeable setting)

Any new setting an agent can change (pause, quiet hours, nudge caps, tone, check-in frequency) must follow this rule:

- **Narrowing reach: an agent may do it** when a person asks, and tells them afterwards. Examples: pausing itself, longer
  quiet hours, a lower daily cap, muting a category, fewer check-ins.
- **Widening reach: owner only, through an approval card.** The agent can propose it; only the owner can say yes, from
  a paired device. Examples: shorter or disabled quiet hours, a higher cap, urgent push (`APP_PUSH_URGENT_AGENTS`),
  messaging outside the app (email, SMS, other people), contacting anyone new, spending money, new mounts, tools or
  credentials, and changing who approves.
- **Approval is never an agent tool.** Cards are answered only through `POST /actions` from a paired device. Agents
  can't answer cards, issue pairing codes or register devices, and an agent's own "always allow" never covers a widening
  change.
- The card shows the exact change: setting, old value → new value, and who it affects.

Today `ncl quiet-hours set` is approval-gated in both directions. That's stricter than this rule, and that's fine.

## Message categories and card lifecycle

- `category` on each message: `brief`, `suggestion`, `done`, `failed`, `notice` or null. Agents set it with a hidden
  first line `<!-- kind: suggestion -->` (stripped before storing; see `container/skills/app-formatting`). Host notices
  from `ncl app notify` are `notice`; delivery-failure notices are `failed`.
- Cards (`card.status`): answering with a decline-like option (No, Not now, Later, Deny, Skip…) sets `declined`, any other
  option `working`. The agent's next `done`/`failed` message in the same conversation within 24 hours sets `completed` /
  `failed` and `resultMessageId`. Host terminal edits (approvals) set `declined` when the resolution says denied/expired.
- Conversations carry `shared: true` when more than one app user has a chat with the same agent (e.g. a family agent).

## Feedback and hit rate

The app shows **Useful / Not useful** on suggestions, briefs and digests. Taps are stored on the message and do not wake
the agent. `ncl app feedback [--days 7] [--user <handle>]` summarizes them with the per-item outcomes (done, snoozed,
dropped, stopped, dismissed, still open): counts per sender, the hit rate (useful ÷ rated), the share of items taken up,
and the messages marked not useful. Agents may run it (resource `feedback`) and see only their own conversations, so a
weekly review can drop what keeps missing. The dashboard collector adds a *Suggestions, last 7 days* section to Ops.

## Proactive streams (practice mode, cooldown, step-down)

An agent names the stream of a message it sends on its own in the hidden first line:
`<!-- kind: suggestion; stream: bono.stale-tasks -->` (`[a-z0-9][a-z0-9.-]{1,59}`; question cards, briefs and
untagged messages are never held: a tagged brief is only scored, since briefs carry the digest). `data/app-streams.json` (read live; `APP_STREAMS_FILE` overrides the path) holds each
stream's mode. In `deliver`:

- **New** (not in the file) or **practice**: the message is kept in `held_messages` (no chat row, no push) and the
  delivery returns a `held_…` id. `ncl app practice [--days 1]` lists them for the evening digest's "Would have sent".
- **live**: sent, except during a **3-day cooldown** after a Not useful tap on one of its messages (held as `cooldown`).
- **Step-down**: since the stream went live and within 21 days, 15 or more outcomes with under 50% hits move it back
  to practice, hold the message and post a `notice` in that conversation. Hits: Useful taps and items done, snoozed
  or sent. Misses: Not useful taps and items dismissed, dropped, stopped or undone. Untouched items don't count.
- `ncl app streams` lists modes, 21-day sent/held counts and the score. `ncl app streams live --stream <s>` widens
  reach (approval-gated for agents); `ncl app streams practice --stream <s>` narrows it (open). Going live restarts
  the outcome window.

### Subjects

A message may also name what it is about: `<!-- kind: suggestion; stream: bono.trip-mail; subject: japan-trip -->`
(`[A-Za-z0-9][A-Za-z0-9._:-]{1,79}`, case kept so a Space id like `spc_…` works). It is stored on the message
(`subject`). When the person turns a subject down in one conversation (a Not useful tap on a message about it, or
every item on it dismissed, dropped or stopped), the subject is closed there for 90 days (`subject_mutes`): messages
about it are held with reason `muted`, whatever their stream, and left out of `ncl app practice` unless `--all`. Taking
the Not useful tap back reopens it. Cards and briefs are exempt, as with streams. `ncl app subjects` lists closed
subjects; `ncl app subjects close --subject <s> [--user <h>]` closes one (open); `ncl app subjects reopen` widens
reach and is approval-gated for agents.

### Open items

`ncl app items [--days 14]` lists item buttons nobody pressed on messages still on Home (items whose only button is
Undo are left out). An agent that sees one was handled at its source runs `ncl app items close --message <id> --item
<id> --why <text>`: the item gets state `resolved` with that label on every device, counts as neither a hit nor a
miss, and a suggestion with every item handled leaves Home. Agents see only their own conversations.

### Watch guide

Each person's watch guide is a list of lines in their words on what to look out for and what to skip (`watch_lines`),
optionally with a last day. `ncl app watch [--user <h>]` lists active lines (person's own first) and suggestions still
waiting; agents see the people they talk to. `ncl app watch suggest --user <h> --text <line> [--until] [--why]` posts
a suggestion in the agent's chat with that person, an item `watch:<id>` with **Add** and **Not this**. Only the
person's tap decides it (the host applies it in the item handler, and only the line's own person may): Add makes it
active, Not this declines it, and the same words can't be suggested again for 90 days. At most 3 suggestions wait per
person. `ncl app watch add` (host only) writes a line directly; `ncl app watch remove --id` takes one out.

## Rich cards

An agent can send a structured card the app draws natively (`src/channels/app/rich.ts`), as a fenced block in its
message: ```` ```bono-card ```` with a JSON object. The host stores the text outside the fence plus a Markdown copy of
the card (`richToMarkdown`) as the message text, for apps that can't draw cards; the app shows the card instead. Host jobs pass `--card '<json>'` to `ncl app notify`.

```
{ id?, kind?, subtitle?, badge?: {text, tint?}, title, summary?, date?: {weekday, day, month}, subject?,
  blocks: [...], actions?: [{id?, label, style?: primary|secondary, message?, url?}] }
```

Blocks (up to 16; unknown types and bad fields are dropped, never the whole card; a card without a title stays text):
`text {text}` (Markdown) · `metrics {items: [{value, label, tint?}]}` (≤4) · `fields {columns?: 1|2, items: [{label,
value, tint?}]}` · `list {title?, columns?, style?: check|done|plain, items: [string | {text, detail?, trailing?}]}` ·
`chips {title?, items: [string | {text, tint?}]}` · `note {text, tint?}` · `row {text, detail?, tint?, action?}` ·
`timeline {title?, items: [{when, what}]}` · `table {columns, rows: [[string | {text, tint?}]]}`. Tints: green, red,
amber, blue, gray. Up to 4 actions; an action id defaults to its label as a slug; `url` (https) opens on the device.

- **Update in place:** a card with an `id` replaces the newest card with that id in the same conversation from the
  last 7 days (same message id, new rev). It pushes again only when the title changed.
- **Buttons:** `POST /card-actions {messageId, actionId}` records the tap on `rich.taken` (each button once; 409
  after) and sends the agent `[card] <action id> on <card id or message id> (<title>): <message or label>`. A tap is
  a hit for the message's stream.
- Messages carry `rich` (the card, or null). Item buttons (`bono-actions`) and Useful / Not useful work alongside.

## Dashboard boards

`GET /v1/dashboard` returns the boards from the collector file (`scripts/dashboard-feed.ts`, configured by home.yaml
`dashboard`, see `homelab/home.example.yaml`). Each board is `{id: today|ops, title, audience: [handle], sections}`;
Today boards are per person. A section is one of:

- `{id, kind: "weather", title, weather: {label, temperature, code, text, high, low, unit}}`
- `{id, kind: "events", title, days: [{date, label, events: [{title, start, end, allDay, calendar, location?, sources?, endsDiffer?}]}]}`.
  The same event found in several calendars is sent once, with `sources` (`{title, start, end, label, until?}` per entry);
  `endsDiffer` means the entries disagree on the end and the latest one is shown
- `{id, kind: "rows", title, summary?, rows: [{title, detail?, status?: ok|warn|bad|info, time?, id?, bridge?, url?}]}`

In Today's `tasks`, only reminders carry `id` (the reminder's UUID) and `bridge` (`m4_remctl`). The app shows Complete on
those rows and sends both to relay-server (`POST /v1/mutations`, `type: "done"`). OmniFocus rows have neither.

Any section may carry `error` (a source failed; earlier data may be carried over). Section ids the app knows:
Today `weather`, `events`, `tasks` (due and overdue), `packages`, `meals`, `drives` (activities and who drives;
`warn` = a driver is missing), `shopping` (one row per list); Ops `services`, `alerts`, `approvals`, `tasks`
(scheduled), `feedback`, `mail-review`. A client should show unknown `rows` sections as a plain list.
