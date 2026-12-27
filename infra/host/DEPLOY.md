# Self-deploy: one-time host setup

After this PR merges, a published GitHub Release on a repo with a deploy
target pulls straight to the host via a webhook —
no more SSHing in to update it. This is the one-time setup that wires that
up. Do it once per target; every deploy after that is automatic.

## 0. The deploy-target registry

Deploy targets live in Horizon's database, the `deploy_target` table (HZ-263),
mapping each deployable repo to the script that deploys it, the systemd
service it restarts, and its own state directory (`~/.horizon/<stateKey>/`).
The first server start seeds it once from a snapshot in
`server/src/deployTargets.js`. `server/src/deploy.js` looks up the webhook's
`repository.full_name` in this table; a repo with no row is rejected and
logged, never deployed. Every resolve re-validates the row — its script must
resolve inside `infra/host/`, and its service and extra services must appear
as `systemctl restart` lines in `infra/host/horizon-deploy.sudoers` — and a
row that fails is logged and not deployed. Deploy scripts and the sudoers
line (below) still require a reviewed PR, by design.

## 1. Install the sudoers rule

Each target's deploy script needs to restart its own service without a
password prompt, and nothing broader. The template
(`infra/host/horizon-deploy.sudoers`) names every service explicitly — a
target must appear in **both** the registry and this file to be deployable,
so a bad registry entry alone can never restart an arbitrary service. Never
widen this to a wildcard.

```
sudo cp infra/host/horizon-deploy.sudoers /etc/sudoers.d/horizon-deploy
sudo visudo -c
```

`visudo -c` must report no syntax errors before continuing.

## 2. Apply the systemd unit change

This PR adds `KillMode=process` to `horizon-server.service` — without it,
`systemctl restart horizon-server` would kill `deploy-horizon.sh` itself
(it's forked from the Node process handling the restart request) before it
can finish its health check.

```
sudo cp infra/host/horizon-server.service /etc/systemd/system/horizon-server.service
sudo systemctl daemon-reload
sudo systemctl restart horizon-server
```
The unit also loads `/etc/horizon/stripe.env` (optional — the leading `-` skips it if missing), which holds `STRIPE_SECRET_KEY`, `STRIPE_PRICE_ID`, `STRIPE_WEBHOOK_SECRET` and `STRIPE_PORTAL_CONFIGURATION_ID` (names only; values live on the host).

## 2b. WhatsApp gate-approval env (HZ-140)

Set these **before** the release ships, or every WhatsApp approval fails
closed. Names only below — values live on the host, never in this repo.

| File | Var | Notes |
|---|---|---|
| `/etc/horizon/server.env` | `WA_APPROVAL_SECRET` | the only credential that can approve a gate. Unset ⇒ the route answers **503** |
| `/etc/horizon/server.env` | `WA_APPROVER_JIDS` | comma-separated approver numbers. Unset/empty ⇒ **deny all**, every sender gets **403** |
| `/etc/horizon/farm.env` | `WA_APPROVAL_SECRET` | same value as the server's |

`FARM_SHARED_SECRET` stays where it is, in both files. It no longer opens the
approval route — it is farmd's credential for `/api/farm/*` and nothing else.

Diagnosing a failed approval without reading code:

- **503, "aren't configured on the Horizon server"** — `WA_APPROVAL_SECRET`
  missing from `server.env`.
- **401** — the two `WA_APPROVAL_SECRET` values disagree between
  `server.env` and `farm.env`.
- **403, "isn't on Horizon's approver list"** — the sender's number is
  missing from `WA_APPROVER_JIDS` on the server.
- **Silence, no reply at all** — the sender is missing from the farm's own
  `FARM_WA_ALLOWED_JIDS`, which drops the message before it is ever read.

### The web project agent (HZ-1055)

The Agent screen's turns run in their own tmux session, `farm-agent-_shared`
(`farm/project_agent.py`), separate from the WhatsApp concierge:

| Session | Runs when | Holds |
|---|---|---|
| `farm-agent-_shared` | always, on a farm with a project (`FARM_WA_ENABLED` does not matter) | `FARM_AGENT_SECRET` only — never `WA_APPROVAL_SECRET` or `FARM_SHARED_SECRET` |
| `farm-concierge-_shared` | only with `FARM_WA_ENABLED=1` | `WA_APPROVAL_SECRET` |

- `FARM_AGENT_SECRET` has **no env-file entry**. farmd mints a new one at
  every start and relaunches `farm-agent-_shared` with it, so restarting
  `horizon-farm` rotates it. It only lets that session propose a change set
  (the owner applies it with a PIN).
- A web turn writes nothing else. Its priority, feedback and gate offers come
  back as buttons; the owner's click calls the item's own route with the
  owner's session, and a gate keeps its PIN.
- After this release, farmd kills a `farm-concierge-_shared` it finds with
  WhatsApp off (an HZ-1053 farm ran one to serve the Agent screen), so only
  `farm-agent-_shared` drains the Agent screen's inbox.
- **Rollback.** Deploy order is the server first, then the farm. After
  rolling the farm back to `last-good-tag`, kill the agent session by hand,
  or it keeps draining the inbox beside the old concierge:
  `tmux kill-session -t =farm-agent-_shared`.

HZ-786: a WhatsApp note on an item whose agent step is running re-runs that
step through `POST /api/items/:id/retry-via-whatsapp`, which uses the same
credential and the same approver list — the same 503/401/403 above apply, and
the sender gets a `✗` naming the item. A `409` (`stale_step`,
`not_running_step`) means the item moved on before the note landed; nothing
was saved.

HZ-790: a WhatsApp note on an item parked at a gate goes to
`POST /api/items/:id/gates/:step/note-via-whatsapp`, and every WhatsApp
priority change to `POST /api/items/:id/priority-via-whatsapp`. Same
credential, same approver list, same 503/401/403. The note only queues for the
next dispatch; it never approves or moves the gate. A `409 not_at_gate` means
the item left that gate before the note landed; nothing was saved. Notes on any
other item still go to `POST /api/items/:id/feedback`, which needs a login
session and so answers the concierge 401. Deploy the server before the farm: a
new farm on an old server gets 404 on these routes and saves nothing.

HZ-1015: every agent turn (Agent screen or WhatsApp) reads the light snapshot,
`GET /api/farm/snapshot?scope=agent` through farmd's `/internal/snapshot`: one
status line per open item of an enabled project, with no step outputs. A turn
that names items reads each one's detail (at most 3) from
`/api/farm/projects/:id/items/:itemId`, or `/api/farm/unowned-items/:itemId`
for the shared session. Agents no longer list closed or abandoned items; they
still get detail for one a message names. `scope=enabled` and the default are
unchanged for every other caller. Deploy the server before the farm: an old
server answers `400` to `scope=agent`, and every agent turn fails until it is
upgraded.

HZ-1063: an Agent-screen turn may read an item's attempts, checks and events
and a run's log tail, through farmd's `/internal/projects/{id}/...` relays to
`GET /api/farm/projects/:id/items/:itemId/{attempts,checks,events}` and
`GET /api/farm/projects/:id/runs/:runId/log-tail`. All are read-only and scoped
by the turn's project; another project's item or run reads empty. The log tail
is redacted, then cut to the last 200 lines and 16 KB. After a farmd restart a
finished run's log no longer resolves and reads empty. Deploy the server before
the farm: on an old server the reads answer 404 and the agent answers without
them.

After deploying, restart `horizon-server`, then restart farmd. Existing tmux
sessions keep the environment they were launched with, so a pre-upgrade
session still holds the old credential until farmd's teardown kills it.
Confirm with `python -m farm.tools.check_session_env` (names only, exits
non-zero on a find).

## 2c. Gate-arrival notification env (HZ-141)

Turns on the server-side notifier that messages the approver when an item
lands on a gate. **Off by default** — it messages a real human, so it is
never on by accident, and configuring HZ-140's approval path above does not
enable it.

| File | Var | Notes |
|---|---|---|
| `/etc/horizon/server.env` | `WA_NOTIFY_ENABLED` | `1` turns it on. Anything else ⇒ the sweep never runs |
| `/etc/horizon/server.env` | `WA_BRIDGE_URL` | whatsapp-mcp bridge base URL. Unset ⇒ `http://localhost:8080`. This host sets `http://localhost:8090` here and in `farm.env`: the bridge listens on `WA_BRIDGE_PORT=8090` (since 2026-10-07) so valuation-service keeps its default 8080 |

**Who gets notified is `WA_APPROVER_JIDS` from 2b — there is no separate
recipient setting.** Whoever can approve a gate is exactly who is told one is
waiting. `WA_NOTIFY_ENABLED=1` with an empty `WA_APPROVER_JIDS` logs a warning
at boot and delivers nothing.

Accepted entry formats, all equivalent — the server canonicalizes each one to
`<number>@s.whatsapp.net` before it reaches the bridge, so a bare number is a
valid setting for both approving and being notified:

| You write | Sent to | Note |
|---|---|---|
| `15551112222` | `15551112222@s.whatsapp.net` | the documented short form |
| `15551112222@s.whatsapp.net` | `15551112222@s.whatsapp.net` | already canonical |
| `15551112222:7@s.whatsapp.net` | `15551112222@s.whatsapp.net` | device suffix dropped — it addresses one phone, not the person |

Two entries that canonicalize to the same jid are one recipient, so a person
listed twice still gets one message per gate arrival. An explicit non-default
server part (`…@g.us`) is kept as written rather than rewritten.

No credential is on this path. `POST /api/send` takes no auth and is
localhost-only, so neither `FARM_SHARED_SECRET` nor `WA_APPROVAL_SECRET` is
read by the notifier.

### That the feature works is a test, not an ops step

`server/test/gate-notifier-e2e.test.mjs` boots the real `node src/server.js`
with `WA_NOTIFY_ENABLED=1` against a stub bridge on a real socket, lets the
pipeline walk items onto gates on its own, and asserts what the bridge
received and the exact row state below. It runs in `npm test`. Nothing on
this page needs a human to confirm the code sends messages — the steps that
follow confirm only that *this host's* configuration is right.

### Verifying this host's configuration

Restarting and waiting for a text is not a check — it has no observable if
nothing arrives. The outbox records every attempt, so read it back instead.
After `systemctl restart horizon-server`, drive one item to a gate (or wait
for one), then:

```
# HORIZON_DB is unset on this host, so the server uses its default path,
# relative to horizon-server.service's WorkingDirectory=/opt/horizon/server.
sqlite3 -header -column /opt/horizon/server/data/horizon.db \
  "SELECT item_id, step_index, status, attempts, last_error, sent_at
     FROM gate_notice ORDER BY id DESC LIMIT 5;"
```

Expected on success: one row per approver for that arrival, `status = sent`,
`attempts = 0`, `last_error` empty, `sent_at` set — the same four values
`gate-notifier-e2e.test.mjs` asserts, so a row that looks different here is a
configuration problem on this host, not a code problem.

- **No rows at all** — `WA_NOTIFY_ENABLED` is not `1`, or
  `WA_APPROVER_JIDS` is empty. Check the boot log for the notifier's own
  warning.
- **`status = pending`, `attempts ≥ 1`** — the bridge rejected or was
  unreachable; `last_error` says which. It retries with 60s doubling backoff
  and nothing about the item is affected.
- **`status = failed`, `last_error` set** — gave up after
  `WA_NOTIFY_MAX_ATTEMPTS` (default 8, ≈2h). Fix the bridge; this arrival is
  not resent.
- **`status = failed`, `last_error = interrupted…`** — the process exited
  mid-send. Deliberately not resent: one logged miss beats two pings about the
  same arrival.

To turn it off with no deploy: set `WA_NOTIFY_ENABLED=0` and restart
`horizon-server`. Nothing else changes.

## 2d. Approve-or-send-back poll env (HZ-142)

Each gate notification now also carries a native two-option WhatsApp poll —
**✅ Approve** / **↩️ Send back** — and a tap decides the gate with no model
anywhere on the path. The concierge's free-text approval is unchanged and
still works; whichever decides the gate first moves the cursor, and the
other is then refused as `ignored_stale_gate`.

**This needs the forked bridge.** An un-forked `whatsapp-mcp` has no
`POST /api/send-poll`, so every poll row fails with a 404 while every text
notice still goes out — see `infra/whatsapp-bridge/README.md` for the patch
and `infra/whatsapp-bridge/PROBE.md` for what was verified about the pinned
whatsmeow build before any of it was written.

| File | Var | Notes |
|---|---|---|
| `/etc/horizon/server.env` | `WA_POLL_ENABLED` | `0` stops attaching polls. Anything else ⇒ on whenever `WA_NOTIFY_ENABLED=1` |
| bridge env | `HORIZON_VOTE_URL` | e.g. `http://127.0.0.1:3001/api/wa/poll-vote`. The bridge refuses to start without it |
| bridge env | `WA_APPROVAL_SECRET` | **the same value as `server.env` and `farm.env`.** The bridge refuses to start without it |

`WA_APPROVAL_SECRET` now lives in **three** places — server, farm, bridge. A
mismatch on the bridge's copy is a 401 on every vote, and the poll itself is
silent about it, so it is the first thing to check when a tap does nothing.
**`FARM_SHARED_SECRET` is never used on this path**; it opens nothing here,
which is the whole point of HZ-140 and is asserted in
`server/test/wa-poll-vote-auth.test.mjs` — and again over a real socket, into
a really-booted `server.js`, in `server/test/wa-poll-vote-e2e.test.mjs`. That
second file is the one to read if a tap misbehaves in production: it drives an
Approve and a Send back through the same route the bridge calls, using a poll
id the bridge itself minted, so the whole join is exercised rather than mocked.

### Before turning it on for the first time

Probe 2 in `PROBE.md` verifies that the pinned whatsmeow exposes
`DecryptPollVote` and what shape it yields, but the AES/HKDF layer needs a
live paired session and cannot be exercised offline. So do it once, by hand:

```
# 1. Send yourself a poll through the forked bridge.
curl -s localhost:8090/api/send-poll -H 'Content-Type: application/json' \
  -d '{"recipient":"<your-number>@s.whatsapp.net","name":"probe","options":["✅ Approve","↩️ Send back"]}'
# -> {"success":true,"messageId":"3EB0…"}   the poll should render as tappable

# 2. Tap an option, then read the bridge's log. Expect a line naming the
#    resolved option. A decryption failure logs "poll vote could not be
#    decrypted" instead — stop and report it rather than working around it.
```

### Reading the poll outbox

Polls have **their own** outbox, separate from `gate_notice`, so a bridge
that cannot serve `/api/send-poll` never suppresses a text notification.

```
sqlite3 -header -column /opt/horizon/server/data/horizon.db \
  "SELECT item_id, step_index, status, attempts, poll_msg_id, decided_at, last_error
     FROM gate_poll ORDER BY id DESC LIMIT 5;"
```

Expected on success: one row per approver per arrival, `status = sent`,
`attempts = 0`, `poll_msg_id` set, `decided_at` empty until someone taps.

- **No rows at all** — `WA_POLL_ENABLED=0`, or `WA_NOTIFY_ENABLED` is not `1`.
- **`status = pending`, `last_error` mentions 404** — the bridge is not the
  fork. Text notices are unaffected; apply the patch or set
  `WA_POLL_ENABLED=0`.
- **`status = pending`, `last_error` mentions `messageId`** — the bridge sent
  a poll and returned no id. Treated as a failure on purpose: an untracked
  poll is tappable and decides nothing.
- **`status = failed`, `last_error = interrupted…`** — the process exited
  mid-send. That poll may be on a phone with no id recorded here, so a tap on
  it logs `ignored_unknown_poll` and does nothing. Not resent, same
  at-most-once rule as a text notice.

### Diagnosing a tap that did nothing

The server logs one line per refused vote (`wa poll vote <id> ignored: …`).
Every refusal is a **4xx**, which the bridge treats as final and never
retries.

| In the log / response | Means |
|---|---|
| `503 wa_approval_not_configured` | `WA_APPROVAL_SECRET` missing from `server.env` |
| `401 bad_approval_secret` | the bridge's copy disagrees with the server's |
| `403 voter_not_allowed` | the voter's number is missing from `WA_APPROVER_JIDS` |
| `404 ignored_unknown_poll` | no `gate_poll` row for that poll — usually an interrupted send, above |
| `409 ignored_superseded` | an older poll for an item that has since arrived again |
| `409 ignored_stale_gate` | the item has left that gate — often because the concierge or the UI decided it first |
| `409 ignored_already_decided` | someone else's tap got there first |
| `422 ignored_unknown_option` | the option strings drifted between the bridge and the server |

To turn it off with no deploy: set `WA_POLL_ENABLED=0` and restart
`horizon-server`. Polls stop being attached; text notices and the concierge's
free-text approval carry on. **The vote route stays live either way**, so a
poll already on someone's phone still decides its gate.

## 2e. Farm capacity env (HZ-144)

The farm's two concurrency limits live in `/etc/horizon/farm.env`, loaded by
`infra/host/horizon-farm.service`. **That file is not in git**, so "set
explicitly in the deployed farm config" is a host edit, not a reviewable
diff — this section is the reviewable record of it.

It is a **prescription, not a log**: the values below are what this host is to
run, applied by whoever deploys the change. Nothing in the repo can assert
they were applied, so confirm them with the commands at the end of this
section rather than trusting this table. As of the HZ-144 PR the mechanism is
in the code and the host edit has **not** been made — `FARM_MAX_EPHEMERAL` is
unset on this host, so the code default of 4 is in force.

| File | Var | Value to set | Notes |
|---|---|---|---|
| `/etc/horizon/farm.env` | `FARM_MAX_EPHEMERAL` | `6` | how many agent steps run at once. The code default in `farm/farmd.py` stays **4** on purpose: raising the default would silently re-raise the cap on every other host |
| `/etc/horizon/farm.env` | `FARM_EXPRESS_SLOTS` | (unset ⇒ 1) | HZ-477: extra agent slots that only short steps (planning and reviews, `"short": true` in `domain/steps.json`) may use, next to the `FARM_MAX_EPHEMERAL` general ones. `0` turns the express slot off; the queue still starts the furthest-along step first |
| `/etc/horizon/farm.env` | `FARM_PM_LANE_CAP` | (unset ⇒ 1) | HZ-1049: how many PM-lane steps (0/1/2/9) run at once. Separate from `FARM_MAX_EPHEMERAL`: PM steps never use its slots. A value that is not a positive integer logs one warning line and falls back to 1. Read at import, so a change needs a farmd restart |
| `/etc/horizon/farm.env` | `FARM_MAX_CONCURRENT_CHECKS` | `2` | how many check suites run at once. **Set this before raising the line above** |
| `/etc/horizon/farm.env` | `FARM_CHECK_SLOT_WAIT_MAX_S` | (unset ⇒ 1200) | how long a run waits for a capacity slot before proceeding **without** one. Sized above the worst legitimate queue (2 waves × the measured p95 suite) and below the step watchdog — do not lower it to "fail faster", that disables the cap under load |
| `/etc/horizon/farm.env` | `FARM_CHECK_METRICS_PHASE` | measurement only | tags records during a measurement window; remove it afterwards |
| `/etc/horizon/farm.env` | `FARM_MIN_MEM_AVAILABLE_PCT` | (unset ⇒ 15) | HZ-571: a check, pre-merge or capture run does not **start** while `MemAvailable` is below this percentage of `MemTotal`; it waits and starts once memory recovers. Running work is never touched. `0` turns the gate off (the rollback switch). See the note below |

The exact lines:

```
FARM_MAX_CONCURRENT_CHECKS=2
FARM_MAX_EPHEMERAL=6
```

Then `sudo systemctl restart horizon-farm`. Existing tmux sessions keep the
environment they were launched with, so the restart's teardown is what
applies the new values.

**The memory gate (HZ-571).** While it holds a run, the item reads "waiting
for memory (9% free, 1.4 GB)" and `/farm/status` has a `memory` block
(`available_pct`, `threshold_pct`, `waiting`). It shares the
`FARM_CHECK_SLOT_WAIT_MAX_S` ceiling with the slot wait, but unlike the slot
wait it fails **closed**: still short of memory past the ceiling, the check
fails `timed_out` without running ("checks did not start: waited ...s for
memory"). That costs the step an attempt, so a squeeze that lasts longer than
the ceiling can use up items' retries and pause them — free memory, then
resume them. If memory cannot be read the gate logs a warning and lets the
run start. Pre-merge runs are started by `horizon-server`, whose check child
gets an allowlisted environment without `farm.env`, so they use the default
15% (as they already use the default `FARM_MAX_CONCURRENT_CHECKS`).
`FARM_MEMINFO_PATH` is a **test-only** seam (a fake meminfo file) — never set
it on the host.

**Pre-merge runs queue for a slot (HZ-585).** Accept's pre-merge run takes a
capacity slot like every other check run, and its 20-minute
`PREMERGE_CHECK_TIMEOUT_MS` (in `server.env`) now counts from when it holds
the slot, not from the click. The wait before that is bounded by
`PREMERGE_QUEUE_TIMEOUT_MS` (`server.env`, unset ⇒ 3600000 = 60 min). While
it waits the item reads "waiting for a capacity slot to run pre-merge checks
(main + PR), n ahead" and Farm health
lists it as waiting. Unlike other runs it never proceeds without a slot: past
the queue cap it ends `timed_out` ("no capacity slot within 60 min") and nothing
merges. **Keep `PREMERGE_QUEUE_TIMEOUT_MS` at or under 60 min**: a waiting
marker older than `MARKER_MAX_AGE_S` (60 min, `farm/check_slots.py`) is
pruned, and the run drops out of Farm health and of other runs' "n ahead". A
deploy drain treats a queued pre-merge run like a running one: it waits for
it, then interrupts it. Rollback without a revert: set
`PREMERGE_QUEUE_TIMEOUT_MS=1200000` and restart `horizon-server` — that
restores a 20-minute bound on the wait.

**Order matters.** Six agents all reaching their checks at once on 2 vCPUs is
the failure this pairing exists to prevent — it was observed live on 30 Sept
2026 (load ~8, the Playwright suite failing its own 85s budget). Add
`FARM_MAX_CONCURRENT_CHECKS` first, restart, confirm, then raise
`FARM_MAX_EPHEMERAL`.

Confirm afterwards:

```
curl -s localhost:4100/farm/status | python3 -m json.tool   # agents.limit, express.limit, checks.limit
tmux list-sessions | grep -c farm-run-                      # never exceeds agents.limit + express.limit + pm_agents.limit
farm/.venv/bin/python -m farm.tools.check_session_env       # no INFO line about FARM_MAX_EPHEMERAL
```

The last one matters: farmd holds `FARM_MAX_EPHEMERAL` and must not pass it
into an agent session. The checked repo is Horizon, whose own suite asserts
the default, so a leak there fails every implement run's pytest rather than
showing up as a warning. It prints an `INFO` line (not a `LEAK`, and not a
non-zero exit — that status is reserved for credentials).

### Rolling back

All three levers are config; no code revert is needed.

- Too much contention: `FARM_MAX_EPHEMERAL=4`, restart.
- The limiter itself is suspect: `FARM_MAX_CONCURRENT_CHECKS=0`, restart —
  `check_slot()` becomes a no-op and pre-HZ-144 behaviour is restored.
- Do **not** raise `FARM_CHECK_TIMEOUT_S` or the e2e `globalTimeout` to
  absorb slow checks. Both are the contention detectors; report the numbers
  from `python -m farm.tools.report_check_metrics` instead.
  Exception (2026-10-07, owner's call): `globalTimeout` went from 180s to
  360s because the suite alone reached 174-180s on a quiet host, so the
  limit no longer measured contention. Again on 2026-11-19: 360s to 600s,
  because the suite alone needed about 8 minutes (HZ-920 cut off at 6.0m
  three times with nothing failing). HZ-327 did not replace the fixed
  number; it added flake reruns.
  Lowered on 2026-11-22 (HZ-949): 600s to 540s, so it sits under the farm's
  600s budget for the whole `npm run test:e2e` (installs and unit tests
  included) and Playwright ends a slow run and writes `e2e.xml` before the
  farm kills it. Still a fixed number and still the contention detector.
  Raised on 2026-12-27 from 540s to 900s: the suite alone (188 tests) reached
  8.4 to 9.0 minutes, and all-pass runs were cut off, which turned main red
  with no failing test named. The host's `FARM_CHECK_TIMEOUT_S` is 1200s, so
  Playwright still ends a slow run first.

Stale slot files under `$FARM_HOME/locks/checks/` need no cleanup — `flock`
state is held by the kernel, not by the files' contents.

### Disk clean-up (HZ-604)

farmd runs one clean-up tick at boot and then every
`FARM_CLEANUP_INTERVAL_S` (default `3600`). Each tick:

- counts defunct (zombie) processes by the parent pid holding them — only
  that parent can reap them — for Farm health's Box card (HZ-670);
- kills this user's processes whose cwd or exe is inside a finished item's
  `<repo>__items/<item>` (a deleted one included) and that started over an
  hour ago, unless the item has a live run, an active lease or a held item
  lock (`farm/workspace_sweep.py`, HZ-670). SIGTERM by pid, then SIGKILL
  after 5 s only if the pid still has the same start time and workspace.
  Spared: farmd and its ancestors, a process holding a tty whose session
  leader lives, and a parent of anything not being killed. If the run state
  can't be read, nothing is killed. Each kill is logged as
  `farmd: workspace sweep: killed pid=<pid> item=<item> age=<s>s` — never a
  command line;
- asks the server (`POST /api/farm/items/finished`) which items it holds
  worktrees for are closed or abandoned, and removes their
  `<repo>__items/<item>` and `<repo>__premerge/<item>`. A worktree in a live
  run, or whose item or pre-merge lock is held, is skipped until a later
  tick. If the server can't be asked, nothing is reaped. Each outcome is
  logged as `farmd: reap <repo> <item> <item|premerge> <outcome> (<state>)`;
- removes this user's `/tmp/horizon-*` and `/tmp/tmp.*` folders older than
  two hours (never a symlink). `python -m farm.tmp_sweep` runs it once by
  hand and prints what it removed and kept.

Off switch: `FARM_CLEANUP_INTERVAL_S=0`, restart farmd — no loop starts, not
even the boot tick. The older hourly stopgap that swept only
`/tmp/horizon-*` is the `# horizon-tmp-sweep` line in the `ubuntu` user's
crontab, not in git; it is safe to leave or remove (`crontab -e`), since
both sweeps are idempotent.

## 2f. PM steps run per task (HZ-212)

There is no long-lived `farm-pm-<project>` session any more. farmd launches
each PM step (0, 1, 2, 9) as its own `farm-run-<item>-s<step>-a<attempt>`
session with its own `~/.horizon-farm/logs/<session>.log`, one at a time,
exactly like every other step. So a release's code reaches the next PM step
with no PM-specific restart. A `farm.env` change still needs the farmd
restart below, as it does for every step: farmd is the process that reads it.

**Cutover is the farmd restart.** At boot, before dispatching anything, farmd
kills any `farm-pm-*` session left by the old build. That session's in-flight
step has no farm record left, so the server fails it once with a retryable
reason (`timeout`, or `never_picked_up` after a server restart) and the
orchestrator retries it. Tasks still queued in `queue/pm` are left alone; the
dispatcher picks them up.

**Stale files, kept on purpose.** farmd reads none of these any more and
deletes none of them; it lists them in its log at every boot:

- `~/.horizon-farm/state/pm-session-<slug>.txt` — the last session id. PM
  steps never resume it.
- `~/.horizon-farm/logs/pm-<slug>.log` — the old PM's combined log.

Archive them once you no longer need them.

**Rolling back.** Revert the release and restart farmd. The old watchdog
relaunches `farm-pm-<slug>`, which resumes the id in `pm-session-<slug>.txt`.
The new build keeps writing that file, so it holds the session of whichever
PM step ran last — one unrelated item's context. That is harmless: every PM
prompt already carries the item and its project context. A PM step still in a
`farm-run-*` session finishes and reports through the unchanged
`/internal/steps/result`.

## 2g. Rules signing secret (HZ-246)

Project and repo rules saved in Admin are versions in Horizon's DB, each
signed with this secret; agents are only ever served a version whose
signature checks out. Set it **before** the release ships, or rules saves fail
closed. Names only — the value lives on the host.

| File | Var | Notes |
|---|---|---|
| `/etc/horizon/server.env` | `RULES_HMAC_SECRET` | a long random string, e.g. `openssl rand -hex 32`. Unset ⇒ saves and restores answer **503** and agents get only the `farm/rules/*.md` files |

**Never** put it in `farm.env`: agents are launched from there. Changing it
later makes every saved version fail its check (agents fall back to the
files, Admin shows each version as tampered) — set it once.

A version edited straight in SQLite fails its check: it is skipped, the
newest version that still verifies is served instead (else the file), and the
server logs `rules: TAMPER scope=… key=… version=…`. Accepted risk: an agent
running as this OS user can read the server's environment, so this catches
naive or accidental DB edits, not a determined forger.

## 2h. Stripe keys for shoreward.ai sign-up (HZ-633)

`POST /api/billing/checkout-session` and `GET /api/billing/session-status`
serve Stripe Embedded Checkout on shoreward.ai's sign-up and welcome pages.
They never sign anyone in. The keys are Stripe **live** keys, in their own
file so they stay out of `server.env`. Names only — values live on the host,
never in this repo, never in a log line.

| File | Var | Notes |
|---|---|---|
| `/etc/horizon/stripe.env` | `STRIPE_SECRET_KEY` | live secret key. Unset ⇒ **both** routes answer **503** `billing_not_configured` |
| `/etc/horizon/stripe.env` | `STRIPE_PRICE_ID` | the $200/month Horizon Platform price. Unset ⇒ **both** routes answer **503** |
| `/etc/horizon/stripe.env` | `STRIPE_PUBLISHABLE_KEY` | handed to the sign-up page, so the site holds no key. Unset ⇒ `checkout-session` answers **503**; `session-status` still works |
| `/etc/horizon/stripe.env` | `STRIPE_WEBHOOK_SECRET` | read by the webhook route (HZ-634), not by these two |

`horizon-server.service` loads the file with `EnvironmentFile=-…`: the
service still boots while it is missing. The unit line is new, so copy the
unit once:

```
sudo install -m 600 -o ubuntu /dev/null /etc/horizon/stripe.env   # then fill it in
sudo cp infra/host/horizon-server.service /etc/systemd/system/horizon-server.service
sudo systemctl daemon-reload
sudo systemctl restart horizon-server
```

Then check that the routes are configured. A bad body must get **400**, not 503:

```
curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'content-type: application/json' \
  -d '{}' https://shoreward.ai/horizon/api/billing/checkout-session   # 400
```

The live check is the sign-up page itself: submitting it mounts Embedded
Checkout. No payment is needed. A Stripe failure answers **502**
`billing_unavailable`, and the server log has the Stripe error's type and code
only.

## 2i. Stripe webhook and the owner's email (HZ-634)

`POST /api/billing/stripe-webhook` keeps each account's status in sync with
Stripe. It checks the `Stripe-Signature` header against the raw body, records
each event id once, and sets `user.account_status`:

| Event | Status |
|---|---|
| `checkout.session.completed` | `active`, and stores the Stripe customer and subscription ids |
| `invoice.paid` | `active` |
| `invoice.payment_failed` | `past_due` |
| `customer.subscription.updated` | `cancelling` when `cancel_at_period_end` is set; else `active` if the subscription's status is `active`/`trialing`; otherwise unchanged |
| `customer.subscription.deleted` | `cancelled` |

The first time a checked-out customer is `active`, the owner gets one email
with their name, email and company, to book the setup call. Sign-in does not
read the status (HZ-635 owns that). Names only — values live on the host.

| File | Var | Notes |
|---|---|---|
| `/etc/horizon/stripe.env` | `STRIPE_WEBHOOK_SECRET` | the endpoint's signing secret from the Stripe dashboard. Unset ⇒ the route answers **503** `stripe_webhook_not_configured` and Stripe retries for up to 3 days |
| `/etc/horizon/server.env` | `GMAIL_USER` | the contact form's Gmail account, the same value as in `/etc/horizon/contact.env` |
| `/etc/horizon/server.env` | `GMAIL_APP_PASSWORD` | its app password, also in `contact.env`. **Rotate both copies together** |
| `/etc/horizon/server.env` | `OWNER_NOTIFY_EMAIL` | who gets the email. Unset ⇒ `GMAIL_USER` |

With no Gmail account set, or a failed send, the status still changes; the
email is retried on the customer's next `active` event (e.g. the next monthly
`invoice.paid`), and the log line says `mail_not_configured` or `mail_failed`.

In the Stripe dashboard, add a webhook endpoint
`https://shoreward.ai/horizon/api/billing/stripe-webhook` subscribed to the
five events above, copy its signing secret into `stripe.env`, then
`sudo systemctl restart horizon-server`.

Each request logs one line with the event id, type and outcome only, never
the payload. `outcome: "no_user"` means no Horizon account matched the
checkout's `client_reference_id`, the buyer's email or the stored Stripe
customer. That event is recorded and **not** replayed later, so look the
customer up in the Stripe dashboard and fix the account by hand.
`customer_conflict` means another account already holds that Stripe customer.

Known risk: Stripe does not guarantee event order. A `checkout.session.completed`
delivered after that subscription's `customer.subscription.updated` cancel sets
`active` again until the next subscription event.

### Owner check after deploy (success metric 5)

1. Sign up on shoreward.ai and pay the $200 checkout with your own card.
2. Check the account is `active` (the user's profile, or
   `SELECT account_status FROM user WHERE email = …`) and that the email
   arrived with name, email and company.
3. In the Stripe dashboard, refund the payment and cancel the subscription
   immediately. The account then turns `cancelled`.

## 2j. The customer's billing routes (HZ-636)

Four signed-in routes back the billing page: `GET /api/billing` (plan, period
end, card brand/last 4/expiry, last 12 invoices), `POST /api/billing/cancel`
(`cancel_at_period_end: true`, with the optional reason and comment as
`cancellation_details`), `POST /api/billing/resume` and
`POST /api/billing/card-session`. They use the signed-in user's own Stripe ids
only, never write `account_status` (the webhook above does that once Stripe
reports the change), and need only `STRIPE_SECRET_KEY`: unset, they answer
**503** `billing_not_configured`. A Stripe failure answers **502**
`billing_unavailable` and logs the error's type and code only.

`card-session` opens Stripe's customer portal on card update only. The first
call after a restart looks for an active portal configuration with metadata
`horizon_portal=card_update_only` and every feature but payment-method update
off, and creates one if there is none. Don't edit that configuration in the
dashboard: one with another feature turned on is ignored and a new one is
made. The portal returns to `$HORIZON_UI_URL/billing`.

## 2k. Nightly DB backup (HZ-650)

`horizon-db-backup.timer` runs `infra/host/horizon-db-backup.sh` as `ubuntu`
every night at 03:30 UTC. The script:

1. aborts with `ERROR disk` if free space on the backup filesystem (or the
   live DB's, when it is a different device) is below 2 × (`horizon.db` +
   `horizon.db-wal`);
2. takes an online copy with `sqlite3 -readonly … ".backup …"` into
   `~/backups/horizon-db/.staging/`. The server keeps running; nothing is
   written into `server/data/`;
3. sets the copy to `journal_mode=DELETE` and runs `PRAGMA integrity_check`,
   which must print exactly `ok`;
4. compresses it with `zstd` and tests the archive;
5. renames it into `~/backups/horizon-db/nightly/horizon-YYYYMMDDTHHMMSSZ.db.zst`;
6. only then deletes all but the newest 7 files in `nightly/`. Manual copies
   anywhere else in `~/backups/horizon-db/` are never touched.

Any failure logs `horizon-db-backup: ERROR <stage>: <detail>` to the journal,
exits non-zero, and leaves every existing copy in place. Success logs
`horizon-db-backup: OK <file> <bytes>`. Deploys ship script fixes, but they do
not install unit files, so the units are installed once by hand.

### Install (caretaker, with the owner's OK)

```bash
# 1. The unit must back up the same file the server uses. If this prints a
#    HORIZON_DB line, edit Environment=HORIZON_DB= in the .service to match.
sudo grep HORIZON_DB /etc/horizon/server.env
# 2. Install and enable the timer.
sudo cp /opt/horizon/infra/host/horizon-db-backup.service /opt/horizon/infra/host/horizon-db-backup.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now horizon-db-backup.timer
# 3. First run by hand, before HZ-641 (automatic deletion) lands. Time it.
time sudo systemctl start horizon-db-backup
```

If the first run takes more than about 30 minutes (the `.backup` copy restarts
whenever the server writes between steps), file a follow-up to switch to
`VACUUM INTO`; that needs the owner's OK.

### Verify

```bash
systemctl list-timers horizon-db-backup.timer   # NEXT shows 03:30 UTC
journalctl -u horizon-db-backup -n 20           # an "OK <file> <bytes>" line
ls -l ~/backups/horizon-db/nightly/
# Freshness: a failed night only shows in the journal, so check this too.
find ~/backups/horizon-db/nightly -name 'horizon-*.db.zst' -mmin -1560 | grep -q . \
  && echo "fresh: newest copy is under 26 h old" || echo "STALE: no copy in the last 26 h"
```

### Restore

Rehearse first: decompress the newest copy to a scratch path and check it.
This never touches the live DB.

<!-- restore-rehearsal -->
```bash
COPY="$(ls -1 ~/backups/horizon-db/nightly/horizon-*.db.zst | tail -n 1)"
RESTORE="${TMPDIR:-/tmp}/horizon-restore-check.db"
zstd -d -q -f "$COPY" -o "$RESTORE"
sqlite3 "$RESTORE" 'PRAGMA integrity_check;'   # must print: ok
```

To cut over to the restored copy (owner's call; the server is down meanwhile):

1. `sudo systemctl stop horizon-server`
2. Move the live files aside, never delete them (a missing `-wal`/`-shm` is
   fine): `ASIDE=~/backups/horizon-db/pre-restore-$(date -u +%Y%m%dT%H%M%SZ) && mkdir -p "$ASIDE" && mv /opt/horizon/server/data/horizon.db* "$ASIDE/"`
3. `cp "$RESTORE" /opt/horizon/server/data/horizon.db && chown ubuntu:ubuntu /opt/horizon/server/data/horizon.db`
4. `sudo systemctl start horizon-server`, then check
   `curl -s http://127.0.0.1:3001/api/health` returns `{"ok":true,…}`.

### Off switch

`sudo systemctl disable --now horizon-db-backup.timer`. Existing copies in
`nightly/` stay. Tested by `infra/host/test/horizon-db-backup.test.sh`.

## 2l. Tenant self-serve repo connect (HZ-697)

A tenant project's member connects their own repo with their own
fine-grained token (`POST /api/tenant/projects/:id/repos`). The server writes
the token to `/etc/horizon/tenant-tokens/<project id>`, mode `0600`, owned by
`ubuntu`, and runs a root helper that creates run user `hz-p<project id>`.
`infra/host/install-tenant-host.sh` installs everything that needs root:

```bash
sudo -V | head -1   # must be 1.9.10 or later: the helper's rule uses a regex argument
sudo bash infra/host/install-tenant-host.sh
```

It checks `infra/host/horizon-tenant.sudoers` with `visudo -cf` first, creates
the `hz-tenants` group, installs `horizon-provision-run-user` root-owned `0755`
in `/usr/local/libexec/horizon/`, creates `/etc/horizon/tenant-tokens` as
`ubuntu`, `0700`, and installs the two sudoers rules to
`/etc/sudoers.d/horizon-tenant` (`0440`):

- `ubuntu` may run the helper as root with exactly one numeric project id;
- `ubuntu` may run `tenant-entry`, with no arguments, as any member of
  `hz-tenants` — the primary group of every `hz-p<id>` user.

On sudo older than 1.9.10, replace the regex with the plain path
(`… NOPASSWD: /usr/local/libexec/horizon/horizon-provision-run-user`); the
helper refuses anything but one positive integer itself. The same script
installs `tenant-entry` (HZ-773). Until the install runs, a connect answers
`502 run_user_provision_failed` and saves nothing.

Also confirm the run users cannot read the server's or farm's environment:
`stat -c '%a %U' /etc/horizon/server.env /etc/horizon/farm.env` must print
`600 ubuntu` for each (the on-box check is HZ-703's).

Before the first deploy of this change, list tenant projects whose ref is a
`$NAME` held only in `farm.env`: their server GitHub calls now use the
project's own token and fail closed without it.

```bash
sqlite3 /opt/horizon/server/data/horizon.db "SELECT id, github_token_ref FROM project WHERE isolation = 'tenant'"
```

Tested by `infra/host/test/horizon-provision-run-user.test.sh`. Rollback:
`sudo rm /etc/sudoers.d/horizon-tenant`, then per tenant
`sudo userdel -r hz-p<id>` and `sudo rm /etc/horizon/tenant-tokens/<id>`.

### Tenant project secrets (HZ-1126)

A tenant project's member stores named secrets for their project's runs
(Admin → "Your project's secrets", `PUT`/`DELETE
/api/tenant/projects/:id/secrets/:name`, PIN on every call). The server writes
each to `/etc/horizon/tenant-secrets/<project id>/<NAME>`, mode `0600`, owned
by `ubuntu`, and never to the database; farmd passes them to that project's
runs only. The server makes only the `<project id>` directory, so **re-run
`sudo bash infra/host/install-tenant-host.sh` after this deploy, before anyone
sets a secret** — until then a set answers `500 secret_store_failed`. Rollback:
revert; leftover files are inert (`sudo rm -rf /etc/horizon/tenant-secrets`).

### Tenant items run (HZ-758)

farmd no longer refuses every tenant launch. Each tenant step runs as its
project's `hz-p<id>` and clones its own hub into
`/home/hz-p<id>/.horizon-farm/workspaces` (mode `0700`), authenticating with
the project's own token through a git credential helper — never a token in a
URL. A tenant project may have no test-env file. A tenant's job step
(a Task's Execute) is still refused (until HZ-772, below). There is no sudoers change, but
`tenant-entry` changed, so after this release re-run:

```bash
sudo bash infra/host/install-tenant-host.sh
```

Then check, as a run user, that other sessions and the farm user's workspaces
are out of reach (both must print `Permission denied`), and that the farm
user's home is `750` or tighter:

```bash
sudo -u hz-p4 cat /proc/<farm-user pid>/environ
sudo -u hz-p4 ls /home/ubuntu/.horizon-farm/workspaces
stat -c %a /home/ubuntu
```

Rollback: revert the release (tenant launches are refused again) and re-run
`install-tenant-host.sh` from it to put the old `tenant-entry` back. Hubs left
under `/home/hz-p*/.horizon-farm/workspaces` are harmless; remove them as root
if wanted.

### Tenant onboarding with no hand fixes (HZ-773)

After this release, run once:

```bash
sudo bash infra/host/install-tenant-host.sh
```

- It now installs `tenant-entry` to `/usr/local/libexec/horizon/`, root-owned,
  `0755`, with `/opt/horizon/farm/.venv/bin/python` (set
  `HORIZON_FARM_PYTHON` for another venv) on its shebang. It refuses, before
  any change, if that python cannot `import httpx`. A copy that already
  matches is left as it is, so the script stays safe to re-run.
- `horizon-provision-run-user` now gives each run user a git identity in
  `/home/hz-p<id>/.gitconfig` (`Horizon (hz-p<id>)`,
  `hz-p<id>@noreply.shoreward.ai`), written as that user and only where
  unset. It runs on every connect, so existing run users get it on their next
  connect; a hand-set value is kept. No sudoers change.
- A tenant's own new project starts enabled; the owner's projects keep
  HZ-207's disabled-by-default rule. Existing projects are not changed.
- A new sign-up is shown their gate PIN once, on "Set up your first project".
  Users from before this release are never offered it.

Check: `stat -c '%U %a' /usr/local/libexec/horizon/tenant-entry` prints
`root 755`, and `head -1` of it prints the venv's python. Rollback: revert the
release; the installed `tenant-entry` and written `.gitconfig` files are
harmless and can stay.

### Tenant Task jobs (HZ-772)

A tenant Task's **Execute** now runs instead of being refused. farmd launches
it the way it launches a tenant agent step: `farm.tenant_launch` →
`sudo -n -u hz-p<id> tenant-entry`, with the session env on stdin and
`"entry": "job"`. As `hz-p<id>`, `farm.tenant_job` clones its own task clone
into `/home/hz-p<id>/.horizon-farm/task-clones/` (credential helper, no token
in a URL), reads the plan's env from that clone's `.env`, the project's own
test-env file and its own session env (only that project's token), and runs
the approved commands. The server's `repo_dir` is ignored for a tenant.
Tenant jobs run on the host runner only; a `container` runner is refused.

The job's state and log go to `/var/lib/horizon/tenant-jobs/<id>/`:
`hz-p<id>`-owned, group `ubuntu`, mode `2750`, files `0640`. farmd reads them
there; no other tenant can. Report files ride inside the state file. Stop
kills the session; the runner itself kills its command and records `stopped`.
**No sudoers change.**

Before the first tenant Execute after this release, run once:

```bash
sudo bash infra/host/install-tenant-host.sh
```

It reinstalls `tenant-entry` (it changed), creates
`/var/lib/horizon/tenant-jobs` (`root:ubuntu`, `0711`) and re-runs
`horizon-provision-run-user` for each existing `hz-p<id>`, which creates its
results dir. Until it runs, a tenant Execute fails closed (`tenant-entry`
refuses the job, or the results dir is missing) — never as the farm user.

Check, after a Parvati Real Estate Execute:

```bash
stat -c '%U %G %a' /var/lib/horizon/tenant-jobs/4      # hz-p4 ubuntu 2750
head -1 /var/lib/horizon/tenant-jobs/4/farm-job-*.log  # running as hz-p4 (uid …)
ps -o user= -p "$(pgrep -f 'farm.tenant_job' | head -1)"  # hz-p4, while it runs
```

Rollback: revert the release (tenant jobs are refused again) and re-run
`install-tenant-host.sh` from it to put the old `tenant-entry` back.
`/var/lib/horizon/tenant-jobs` and `/home/hz-p*/.horizon-farm/task-clones`
are harmless; remove them as root if wanted.

### Tenant firewall (HZ-1125)

Every process whose gid is `hz-tenants` (each `hz-p<id>` run user's primary
group) is kept off the box's own services. `infra/host/tenant-firewall.nft`
holds one nftables table, `inet horizon_tenants`. Its `output` chain keeps
policy `accept` and only jumps tenant packets to `tenant_out`. No other table,
chain or user is touched. A tenant keeps:

- DNS through the stub resolver, `127.0.0.53:53`.
- farmd's step-only **tenant listener**, `127.0.0.1:4101` (`FARM_TENANT_PORT`).
  It serves only `/internal/steps/result`, `/internal/steps/checks`,
  `/internal/rehearsal`, `POST /jobs/<run>/progress` and HZ-1119's
  `GET /design-pages/<item>/<name>` and `POST /internal/design-pages/<run>`;
  every other path is 404. A tenant session's `FARM_PORT` names it.
- Loopback ports 32768 and above, for its own tests' servers.
- The public internet.

Everything else on `lo` is refused with a reset: 4100, 3001, the ledgers,
price, valuation, the broker, Postgres. That includes the box's own private
and public IPs, which route over `lo`. So are `10/8`, `172.16/12`,
`192.168/16`, `169.254/16` (the metadata endpoint), `::1`, `fc00::/7` and
`fe80::/10`. `horizon-tenant-firewall.service` loads the file at every boot,
before the network. It has no `ExecStop`: stopping it leaves the table in place.

**Order matters.** Install only after the release that adds the tenant
listener is live, or tenant steps lose farmd:

```bash
curl -s http://127.0.0.1:4100/farm/status | jq .tenantListener   # true
grep nameserver /etc/resolv.conf                                 # 127.0.0.53
systemctl is-enabled nftables.service                            # disabled
sudo bash infra/host/install-tenant-host.sh
```

The installer refuses while `nftables.service` is enabled with a config that
starts `flush ruleset` (Ubuntu's stock one): that would wipe this table at its
next start. It ends by running `verify-tenant-firewall.sh` as the
lowest-numbered run user. Prove it as `hz-p5` and attach the output to the PR:

```bash
sudo HORIZON_PROBE_USER=hz-p5 bash infra/host/verify-tenant-firewall.sh
# Deletes the table, restarts the unit, probes again (survives a reload):
sudo HORIZON_PROBE_USER=hz-p5 bash infra/host/verify-tenant-firewall.sh --reload-proof
```

The probes only open and close TCP connections. They never send a byte to a
ledger or any other service.

Known gaps and behaviour changes:

- A tenant's tests or screenshot `ready` URL on a **fixed port below 32768**
  are refused. Use a free port (`bind(0)`), which is always 32768 or above.
- The high ports are shared: `hz-p4` can reach `hz-p5`'s test servers, and any
  farm-run process listening there.
- The match is on the socket's gid. Run users are `useradd --system` and get
  no `/etc/subuid`/`/etc/subgid` range, so a container cannot run as a gid
  outside `hz-tenants`. Tenant jobs run on the host runner only, never in a
  container.
- A missing `hz-tenants` group, or anything that flushes the ruleset, leaves
  tenants unrestricted. `verify-tenant-firewall.sh` reports the table missing.

Rollback, firewall first:

```bash
sudo systemctl disable horizon-tenant-firewall.service
sudo nft delete table inet horizon_tenants
# only then, if needed, roll the code back (old code points tenants at 4100)
```

## 2m. farmd under systemd (HZ-714)

**Rollback warning first.** Once the new unit is installed, rolling back the
**code alone is not safe**: the old `run.sh` reads `prepare` as its tmux mode
and starts a second farmd on `:4100` next to the one systemd starts. Roll back
both together:

```bash
# 1. Revert the release (re-run the target's script with the previous tag).
# 2. Put the old unit back, then reload and restart.
git -C /opt/horizon show <prev-tag>:infra/host/horizon-farm.service | sudo tee /etc/systemd/system/horizon-farm.service >/dev/null
sudo systemctl daemon-reload && sudo systemctl restart horizon-farm
```

Agent sessions survive either direction (`KillMode=process`).

**What changes.** `infra/host/horizon-farm.service` runs farmd itself
(`Type=simple`, the venv's `python -m farm.farmd`), not a tmux session started
by `farm/run.sh`:

- Every setting in `/etc/horizon/farm.env` reaches farmd through
  `EnvironmentFile=`. `run.sh` used to copy only `FARM_*`, `WA_*`, `CLAUDE_*`
  and `HORIZON_URL`, so a name like `PARVATI_GITHUB_TOKEN` never arrived.
- No setting is on a command line. `run.sh` used to put those values on
  `tmux new-session`'s argv, and the tmux server keeps the argv of the client
  that started it — readable by any local user, tenant run users included.
  farmd now starts the tmux server itself at boot with a value-free command
  (`tmux start-server ; set-option -g exit-empty off`).
- farmd's output goes to the journal: `journalctl -fu horizon-farm`. There is
  no `farm-daemon` session to attach to any more.
- `ExecStartPre=/opt/horizon/farm/run.sh prepare` does the venv, pip and the
  capture worker's `npm ci` (hence `TimeoutStartSec=600`), and stops a
  `farm-daemon` session left by the old unit. `Restart=on-failure` restarts a
  crashed farmd after 5 s.
- `./farm/run.sh fg` still runs farmd by hand. `./farm/run.sh` with no
  argument is the old tmux mode, kept only so a release restarted under the
  old unit still works; it prints a deprecation line.

Still open, for a follow-up item: an agent session's own `tmux new-session`
line and its pane's `env K=V …` line still carry `agent_env()` values for the
moment they run, and the tmux server still inherits farmd's whole environment
(as it did under the old unit), which `_env_prefix()` then filters per pane.

### Install (the owner, or someone with the owner's OK, at a quiet time)

```bash
# 1. farm.env must read the same under EnvironmentFile: no `export`, no
#    `$` expansion. Prints line numbers and names only; expect no output.
sudo grep -nE '^[[:space:]]*export |\$' /etc/horizon/farm.env | cut -d= -f1
sudo stat -c '%a %U' /etc/horizon/farm.env    # expect 600 ubuntu

# 2. Stop under the old unit: its ExecStop ends farm-daemon; agent sessions live on.
sudo systemctl stop horizon-farm

# 3. Install the new unit and start it.
sudo install -m 644 /opt/horizon/infra/host/horizon-farm.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl start horizon-farm
```

If step 2 is skipped, `run.sh prepare` still ends the old `farm-daemon`
session before farmd binds `:4100`.

### Verify (success metrics 4 and 5)

```bash
# farmd holds every farm.env name. Prints the name only.
sudo cat /proc/"$(systemctl show -p MainPID --value horizon-farm)"/environ | tr '\0' '\n' | cut -d= -f1 | grep -x PARVATI_GITHUB_TOKEN

# No farm.env value (8+ chars) on any process's command line. Prints names
# only; expect no output once step 4 below has replaced the old tmux server.
# Matched with the bash builtin, so no value is ever a command's argument.
sudo bash -c 'args="$(ps -eo args)"; while IFS="=" read -r name value; do
  case "$name" in "" | \#* | \;*) continue ;; esac
  q="$(printf "\047")"; value="${value%[\"$q]}"; value="${value#[\"$q]}"
  [ "${#value}" -ge 8 ] && [[ $args == *"$value"* ]] && echo "on a command line: $name"
done </etc/horizon/farm.env'

# farmd's start-up lines, live.
journalctl -fu horizon-farm
```

Then restart `horizon-farm` while a `farm-run-*` session runs: the session
keeps running and the journal shows `farmd: adopted …` for it.

### 4. Replace the old tmux server, then rotate the exposed secrets

The tmux server the old unit started still holds `CLAUDE_CODE_OAUTH_TOKEN`,
`FARM_SHARED_SECRET` and `WA_APPROVAL_SECRET` on its argv, until it exits.
`tmux kill-server` ends **every** session on it — step agents, jobs, the
concierge — so do it only when none is live:

```bash
tmux ls -F '#{session_name}' | grep -E '^farm-(run|job|pm|concierge|agent)-'
# Expect no output. A farm-concierge-* session may be acceptable to lose:
# farmd relaunches it when FARM_WA_ENABLED=1. farm-agent-_shared is safe to
# lose: farmd relaunches it at every start (HZ-1055).
tmux kill-server
sudo systemctl restart horizon-farm    # farmd starts a clean server
```

Then rotate the three secrets (they were readable by any local user) and
restart what reads them:

- `CLAUDE_CODE_OAUTH_TOKEN`: a new token (`claude setup-token`) in
  `/etc/horizon/farm.env`.
- `FARM_SHARED_SECRET`: one new value in both `/etc/horizon/server.env` and
  `/etc/horizon/farm.env`.
- `WA_APPROVAL_SECRET`: one new value in `server.env`, `farm.env` and the
  bridge's env (§2b, §2d).
- `FARM_AGENT_SECRET` (HZ-1055) is in no file: restarting `horizon-farm`
  mints a new one.

Then restart `horizon-server`, `horizon-farm` and the bridge.

Tested by `infra/host/test/horizon-farm-service.test.sh` (the unit and
`run.sh`) and `farm/tests/test_farmd_systemd_start.py` (farmd's output and
the tmux server's argv).

## 2n. Repo checks on a new host: E2E prerequisites

The farm runs each repo's checks (Admin → repo → Install, Test, Lint, E2E)
on this host, in the item's workspace, at "Specialist agent implements", on
fix rounds, on conflict resolution and at pre-merge. Horizon's own E2E
command is `npm run test:e2e`. The suite isolates itself: a private temp
DB, temp farm home and its own ports (`e2e/playwright.config.js`). It never
touches the live data, but it does need the host set up as below. Nothing
installs any of this; a new host needs each step once by hand.

1. **Node and npx.** Node 22 (this host: v22.23.2) on the `ubuntu` user's
   PATH, as the farm runs as `ubuntu` (`horizon-farm.service`).
2. **Chromium's system libraries.** `test:e2e` downloads Playwright's
   Chromium itself (into `~/.cache/ms-playwright`), but not the shared
   libraries it links against. Without them every E2E run fails at browser
   launch. Install them once:

   ```bash
   cd /opt/horizon && npm --prefix e2e install --no-audit --no-fund
   sudo "$(command -v npx)" --prefix e2e playwright install-deps chromium
   ```

3. **The test-login env file**, `/etc/horizon/horizon-e2e.env`, owned
   `root:ubuntu`, mode `640`. It holds one line, `SCREENSHOT_LOGIN_KEY=`
   followed by a random 32-character key (e.g. `openssl rand -hex 16`).
   - The farm sends it to the Test and E2E commands and to logged-in
     screenshots, never to Install or Lint, and redacts it from output.
   - A test server with `HORIZON_TEST_HOOKS=1` accepts it as the admin
     user (`server/src/testEnvLogin.js`).
   - Never put the key in `/etc/horizon/server.env`. Production ignores the
     header anyway, as it runs without test hooks.
   - A missing or unreadable file fails the check, naming the path, and
     nothing runs.
4. **The repo settings** (Admin → the repo; stored in `project_repo`, so a
   restored DB keeps them):
   - **E2E:** `npm run test:e2e --silent`
   - **Test credentials env file:** `/etc/horizon/horizon-e2e.env`

   Leave E2E blank and the farm falls back to detecting `test:e2e` in
   `package.json`, and that fallback **silently skips** E2E when Chromium is
   not downloaded (`farm/checks.py`, the `test:e2e` detection). So set the
   command explicitly, and a broken setup fails loudly instead.

### Verify

```bash
cd /opt/horizon && sudo -u ubuntu nice npm run test:e2e --silent
```

It runs the whole suite (several minutes, and heavy: run it at a quiet
time). Then check that the next item's "Specialist agent implements" output
names the `e2e` slot as passed.

Only the "fails on main" check (`farm/base_check.py`) re-runs a single
failing test line, never the whole suite. Nothing runs E2E on `main`
after a merge; the deploy runs only the smoke check (`e2e/smoke/check.mjs`,
see "Deep verification beyond the health check").

## 2o. sl repo and item links (HO-879)

The server builds every repo and item link the UI shows, per backend
(`server/src/links.js`). GitHub links need no setting: they stay
`https://github.com/<repo>` and `https://github.com/<repo>/issues/<n>`. An
`sl` repo's links come from two templates on the host. No `sl` or internal
address is committed to the repo. Names only: the values live on the host.

| File | Var | Notes |
|---|---|---|
| `/etc/horizon/server.env` | `HORIZON_SL_REPO_URL_TEMPLATE` | an `sl` repo's web link. `{repo}` is replaced by the repo name. Unset ⇒ an `sl` repo's name shows as plain text, never a guessed link |
| `/etc/horizon/server.env` | `HORIZON_SL_ISSUE_URL_TEMPLATE` | an `sl` item's web link. `{repo}` is replaced by the repo name and `{n}` by the item's number. Unset, or no `{n}` ⇒ an `sl` item shows no link |

Both are read when the server starts, so restart `horizon-server` after you
change one. To check: `GET /api/projects` lists each `sl` repo with its `url`
built from the template, and each project's `repoLinks` entry for that repo
carries the `issueUrlTemplate`.

## 2p. sl items as Tasks through farmd (HO-875)

An `sl` repo's items are Tasks. The server never talks to the Task service:
its `sl` tracker (`server/src/backends/slTracker.js`) calls farmd's
`/api/farm/tasks` routes (`farm/farmd.py`), and farmd calls a Task driver
(`farm/task_driver.py`). Each new item, a Plan-filed child included, makes one
Task create; the Task's number is stored in `work_item.task_id`, `issue` stays
empty, and the item's id is `<prefix>-<n>` from the prefix's own sequence
(`tracker_sequence`). Comments, the final-gate close (with a summary) and the
abandon close go to the Task. `server.js` polls every `sl` repo's Tasks on
the `POLL_INTERVAL_MS` cadence (the `sl` tracker's `pollOnce`): a Task closed
or reopened outside Horizon closes or reopens its item, and a comment on it
becomes feedback. With `FARM_URL` unset or no repo on `sl`, the poll sends
nothing.

| File | Var | Notes |
|---|---|---|
| `/etc/horizon/farm.env` | `TASK_DRIVER` | the driver farmd's Task routes use. `tasks` (HO-883) files real Meta Tasks through the `meta` CLI (`farm/task_driver_meta.py`). `stub` is an in-memory driver that forgets every Task when farmd restarts. Unset (the default) ⇒ every Task route answers **503** `task_driver_not_configured`, and an `sl` item create answers **502** `Task create failed: task_driver_not_configured` with nothing written |

- **Auth.** The server sends the existing `FARM_SHARED_SECRET` (already in
  both env files) as `x-farm-secret`; farmd refuses any Task call without it
  (**401**), because agent sessions share this host. No Task-service
  credential goes in `server.env`, and neither process logs the secret.
- **Meta Tasks sign-in (`TASK_DRIVER=tasks`).** farmd runs `meta tasks.*`
  as its own host user, using ambient sign-in the way `sl` and Eden do. There
  is no token and no credential ref to set. The `meta` child gets only `PATH`,
  `HOME`, `USER`, `LOGNAME`, the locale and `TMPDIR` from farmd's env. The
  farmd user must be able to run `meta tasks.task list --owner-is-me`.
  farmd records the Tasks it filed, their labels and its comment cursor in
  `$FARM_HOME/state/tasks_driver.json`. A Task missing from that file is
  unknown to its repo, so keep the file across restarts. Close reasons map to
  `--outcome`: `completed` → `resolved`, `not_planned` → `unresolved`. The
  close summary is the `--outcome-comment`.
- **Item codes in titles (HZ-1066).** Right after filing, the server renames
  each issue or Task it filed to `<id>: <title>`: a title-only `PATCH` on
  GitHub, and `POST /api/farm/tasks/{n}/title` on Tasks, which the Meta driver
  runs as `meta tasks.task edit --task=T<n> --title=…`. That verb was not
  checked against a live `meta` CLI; if it is refused, the Task keeps its plain
  title and the server retries it at most every 30 minutes. Only records filed
  after this change are renamed (`work_item.title_code_pending`). On a rollback,
  renamed issues keep their code, and the old server syncs it into the item's
  title, so its new PR titles read `<id>: <id>: …` until the issues are renamed back.
- **No farm, no `sl` items.** With `FARM_URL` unset, creating an item on an
  `sl` repo answers **400** `backend_unsupported`, and nothing is sent.
- **Do not switch a real repo to `sl` yet.** The `sl` PR, land and release
  steps are later items. Until they land, an `sl` item past Plan acts like a
  demo item: the release and PR steps skip because it has no GitHub issue, so
  it can look shipped when nothing shipped. Use `sl` only for test repos (`TASK_DRIVER=stub`, or `tasks`
  against scratch Tasks).

## 2q. Optional features (HZ-1021)

Each optional feature is one entry in `domain/features.json`: its switch, the
one file that switch lives in, and what the box does while the feature is off.
Farm health's **Features** card shows one read-only row per entry: on or off,
why, the switch's name and its file. It never shows a value, and it has no
control: to change a feature, set its switch in the file named and restart the
service that reads it (`horizon-farm` for `farm.env`, `horizon-server` for
`server.env`).

**Each switch lives in exactly one home.** farmd reads and detects the
`farm.env` switches, the server the `server.env` ones; never set a switch in
both files. With none of these switches set, the box behaves exactly as it did
before the registry.

| Home | Switch | Unset ⇒ | Off-state |
|---|---|---|---|
| `/etc/horizon/farm.env` | `FARM_DESIGN_BACKEND` | the waterfall: Claude Design when its probe passed in the last 7 days, else Meta Studio when `meta` is installed, else Horizon pages (HZ-1033); set `claude`, `studio` or `html` to pin one tool | `fallback`: a tool that cannot run here is skipped, or a pinned one draws Horizon pages |
| `/etc/horizon/farm.env` | `FARM_MUSE_BIN` | `muse`, looked up on `PATH` | `message`: a step that needs Muse fails before it starts, with a reason naming `FARM_MUSE_BIN`; never rerouted (HZ-1022) |

Detection runs in the background with a 2 s limit per check, so it never holds
up startup. A check that fails or runs slow reads off with a reason. While
farmd is down, its rows read off, "farmd did not answer".

### Default provider (HZ-1023)

`HORIZON_DEFAULT_PROVIDER=muse` moves every **new** step's default provider to
Muse, `providerLocked` steps included (deploy, implement with no choice, the
conflict resolver). `domain/providers.json` is not edited and its `default`
stays `claude`. A step already running keeps the provider it started on.
Claude Design rounds and their probe pin Claude in code and stay on it, so
farmd's boot check still checks the Claude login too.

Unlike the switches above, this one lives in **both** files: farmd dispatches
the steps, and the server picks the usage-limit chain's first model.

```bash
# 0. Muse must actually run here first. Sandboxed Muse shell calls fail on
#    this host under AppArmor (user namespaces); every step would fail.
# 1. The same line in both files.
echo 'HORIZON_DEFAULT_PROVIDER=muse' | sudo tee -a /etc/horizon/farm.env /etc/horizon/server.env >/dev/null
# 2. Restart both.
sudo systemctl restart horizon-farm horizon-server
```

- **Muse off.** If the feature registry reads Muse off (its `FARM_MUSE_BIN`
  does not resolve), steps run on Claude and Farm health says why, naming
  `HORIZON_DEFAULT_PROVIDER`.
- **Unknown value.** Any value that is not a provider in `domain/providers.json`
  (matched exactly, after trimming) runs Claude. farmd and the server each log
  one line naming the variable, never its value, and Farm health shows it.
- **Drift.** When farmd and the server resolve different defaults, Farm
  health goes amber with a mismatch warning. Fix the file that is wrong and
  restart its service.
- **`FARM_PROVIDER` is unchanged.** Set, it still wins on unlocked steps. A
  locked step still refuses a bare `FARM_PROVIDER` that differs from the
  resolved default, so with this variable set leave `FARM_PROVIDER` unset or
  equal to it.
- **Web guidance repos.** Muse cannot load the Modern Web Guidance skills
  (HZ-930), so a marked repo's implement step is refused on Muse, as it is
  today when Muse is picked for it. Pick Claude for that step in Runs on.
- **Rollback.** Remove the line from both files and restart both services.
  Every new step is back on Claude; nothing in the database changes.

## 2r. Skip providers this box can't run (HZ-1024)

Two env variables stop steps spending retries on a provider the box can never
run (Muse with no binary, say). They are not `domain/features.json` switches:
unlike those, **both** live in **both** homes.

| Variable | Meaning |
|---|---|
| `HORIZON_PROVIDERS_OFF` | Comma list of provider names this box can't run, e.g. `muse`. Trimmed, case-insensitive; an unknown name is ignored. A provider not listed is on. |
| `HORIZON_CHAIN_SKIP_UNAVAILABLE` | Turns the skip on. **Any non-empty value enables it, `0` included.** Unset or empty: nothing changes. |

With the skip on, the server's step chain (the owner's "Runs on" choice, then
`fallbackChain`) drops every listed provider before it picks a model, and the
farm's model-unavailable fallback never retries on one. Each skip is one log
line naming the provider and `listed in HORIZON_PROVIDERS_OFF` —
`journalctl -u horizon-server` (`chain skip: …`) and the agent log
(`model unavailable: skipped …`). Nothing shows on screen. When every provider
a step may use is off — or a provider-locked step's one provider is — the item
pauses, "No provider this box can run", and no attempt is used; it never
switches to another provider.

**Set both variables in `/etc/horizon/server.env` and `/etc/horizon/farm.env`
together, or in neither.** With only one unit set, the server and the farm
choose providers differently. Ship with both unset, then set both and restart
`horizon-server` and `horizon-farm`. Off switch: unset
`HORIZON_CHAIN_SKIP_UNAVAILABLE` in both files and restart both; an item paused
for no provider resumes once a provider is on.

## 2r. Ask review provider (HZ-1025)

Each open ask is reviewed on one provider (`server/src/askReview.js`). A
project's own `ask_review_provider` column wins; when it is NULL, the box
default below is used. Name only: the value lives on the host.

| File | Var | Notes |
|---|---|---|
| `/etc/horizon/server.env` | `HORIZON_REVIEW_DEFAULT_PROVIDER` | the ask review provider for a project with no `ask_review_provider`. Unset or blank ⇒ `muse`, as before. A declared provider name (`claude`, `muse`; case does not matter), or `off`. `off` turns ask review off: each ask shows "Ask review is off: HORIZON_REVIEW_DEFAULT_PROVIDER is off." under "Not reviewed yet", no provider runs, and **File it** stays blocked. Any other value waits with "not a declared provider" |

Read when the server starts, so restart `horizon-server` after you change it.
A change to a project's `ask_review_provider` needs no restart: the next sweep,
within 60 s, picks it up.

## 3. Confirm the repo is pull-only

`/opt/horizon` must be able to `git fetch`/`checkout` from `origin`, but must
**not** hold any push credential (no GitHub-held SSH key, no token with
`contents:write` in its remote URL) — deploys are pull-only by design.

```
cd /opt/horizon && git remote -v
```

If `origin` is an `https://github.com/...` URL with no embedded token, or an
SSH remote using a read-only deploy key, you're good.

## 4. Add the Releases event to the webhook

In the `FinTekkers/horizon` repo settings → Webhooks, edit the webhook already
pointed at `https://shoreward.ai/horizon/api/webhooks/github` (it already
verifies `issues`/`issue_comment`/`pull_request` events with
`GITHUB_WEBHOOK_SECRET`) and add the **Releases** event. No new secret needed.

## 5. Verify end to end

1. Publish a test release (or just wait for the next work item's Deploy
   step — it publishes one automatically).
2. Confirm `~/.horizon/horizon/self-deploy.log` on the box shows a line like:
   ```
   DEPLOY OK tag=refs/tags/<tag> commit=<sha>
   ```
   (each target logs to its own `~/.horizon/<stateKey>/self-deploy.log`, per
   its `deploy_target` row.)
3. **Restart-survival check** — this is the part that can't be verified any
   other way than on the live box: watch that `deploy-horizon.sh` actually
   survives the `systemctl restart horizon-server` it triggers partway
   through its own run, rather than being killed along with the process that
   spawned it. `journalctl -u horizon-server -f` in one terminal while a
   release publishes should show the restart happen, and `self-deploy.log`
   should still get a `DEPLOY OK` (or a clearly logged `DEPLOY FAILED:
   health-check ...`) after it — not silence, because the script died
   mid-run.

The gRPC targets (`deploy-grpc-service.sh`, run by `deploy-ledger-service.sh`,
`deploy-valuation-service.sh`, `deploy-broker-service.sh` and
`deploy-price-service.sh`) roll back automatically: when the health check
fails after the restart, the script checks out the `last-good-tag` commit
detached (no fetch), rebuilds, restarts and health-checks it once, with the
same timeout and still holding the deploy lock. `self-deploy.log` gets the
`DEPLOY FAILED: health-check ... ; rolling back to <ref>` line, then
`ROLLBACK OK tag=<last good> after <failed>` or `ROLLBACK FAILED (<stage>)`.
With no `last-good-tag` (first deploy) it logs `ROLLBACK SKIPPED: no
last-good-tag`. The deploy still fails (exit 1), `last-good-tag` keeps the old
tag, and a failure before the restart (fetch, checkout, build) never rolls
back. A rollback holds the lock for one more build plus one health timeout
(ledger: a gradle build plus 180s), so a deploy queued behind it can wait out
its 300s lock timeout and log `DEPLOY FAILED: lock`; publish it again.

Other targets (`horizon`, `ui-service`) still do not auto-rollback: if one
fails its health check the bad code is already live; redeploy the last good
tag by hand, using the target's own script and state directory (the same
command works for a gRPC target whose rollback failed):

```
infra/host/deploy-horizon.sh "$(cat ~/.horizon/horizon/last-good-tag | cut -d: -f1 | sed 's#refs/tags/##')"
```

**Before rolling Horizon back past HZ-635, copy the database aside.** An
older build only lets `ALLOWED_LOGIN_EMAILS` sign in with Google, so paying
customers lose access. Its boot-time `reconcileGoogleUsers` also acts on every
`google`-auth row that is not on the list, paid or not. A build from HZ-654 on
disables the row, and its sessions stay refused after a later re-enable. A
build from before HZ-654 deletes the row, which can wipe a paid user and what
they own. Copy the database first:

```
sqlite3 /opt/horizon/server/data/horizon.db ".backup '/opt/horizon/server/data/horizon.db.pre-rollback'"
```

To have a manual run drain running checks first (below), as a webhook deploy
does, give it the drain URL and the farm secret:

```
HORIZON_DEPLOY_DRAIN_URL=http://127.0.0.1:3001/api/farm/deploy-drain \
FARM_SHARED_SECRET="$(sudo sh -c '. /etc/horizon/server.env; printf %s "$FARM_SHARED_SECRET"')" \
  infra/host/deploy-horizon.sh "<tag>"
```

## Drain before restart (HZ-250)

`systemctl restart horizon-server` used to strand another item's running
pre-merge checks: the checker is spawned detached and `KillMode=process`
leaves it alive with nobody to read its result, and its `gate_action` row
sat `running` until its lease ran out. `deploy-horizon.sh` now has a `drain`
stage, inside its `flock`, just before `restart`:

1. It asks the server (`POST /api/farm/deploy-drain`, loopback only, farm
   secret) to refuse new runs. Accept, WhatsApp approve, the approval poll and
   Resolve-conflicts then answer **409** `deploy in progress, try again in a
   few minutes`; auto-resolve logs `skipped (deploy in progress)` and starts
   nothing.
2. It waits for every running `premerge`/`resolve` run, polling, up to
   `HORIZON_DEPLOY_DRAIN_TIMEOUT_S` (default **1500** = 25 min; `0` = don't
   wait). `self-deploy.log` gets a `DRAIN waiting …` line naming each item and
   kind, then `DRAIN finished: <item> <kind>` or `DRAIN timed out: <item>
   <kind> — interrupted (server restarted for deploy)`.
3. Runs still going when the wait ends are marked `interrupted`, reason
   `server restarted for deploy`, and each pre-merge checker's process group
   is stopped (SIGTERM, then SIGKILL) before the restart.

The block lives in the server's memory: the restart clears it, a failed
deploy's `ERR` trap clears it (`DRAIN released`), and it expires by itself
after the longer of the two waits (HZ-321, below) + both interrupt bounds +
10 min (never more than `DEPLOY_BLOCK_MAX_TTL_S`, default 2 h, in
`server.env`). No DB edit is ever needed.

The drain never stops a deploy: a server that is down, hung or erroring is
logged as `DRAIN skipped: …` and the restart goes ahead. Each request has its
own bound (`HORIZON_DEPLOY_DRAIN_REQUEST_TIMEOUT_S`, default 10 s; the
interrupt `HORIZON_DEPLOY_DRAIN_INTERRUPT_TIMEOUT_S`, default 60 s). The
server sets `HORIZON_DEPLOY_DRAIN_URL` for the `horizon` target only — the
`ui-service` deploy is unchanged — and a deploy started by a server older
than HZ-250 has no drain stage. Off switch: set
`HORIZON_DEPLOY_DRAIN_TIMEOUT_S=0` in `server.env`.

Known gap (HZ-256): an interrupted `resolve` run's resolver is not stopped
here — it runs inside farmd, which this script restarts right after
`horizon-server`. farmd will not re-launch it: `/conflicts/resolve` runs
inline in a thread and writes no task file (`farm/farmd.py`
`conflicts_resolve`), and `_adopt_existing()` only re-adopts step runs from
`queue/runs/active/*.json`.

### Running agent steps (HZ-321)

The same deploy also restarts the farm (an `extraServices` entry of the
`horizon` target), which ends every running agent step's tmux session. The
drain now waits for those steps too, so a deploy no longer throws their work
away:

1. While the block is on, the server starts no new agent step. A dispatch
   asked for meanwhile is held, not dropped. This covers every project,
   including `ui-service` deploy steps.
2. The drain waits for every running agent step, polling in the same loop as
   the gate runs, up to `HORIZON_DEPLOY_DRAIN_STEP_TIMEOUT_S` (default
   **1500** = 25 min; `0` = don't wait). `self-deploy.log` gets
   `DRAIN waiting up to <n>s for <k> agent step(s): <item> <step>, …`, then per
   step `DRAIN finished: <item> <step>` or `DRAIN timed out: <item> <step> —
   checkpointed, requeued after deploy`. `<step>` is the step label as one
   word, e.g. `specialist-agent-implements`.
3. A step still going when its wait ends is stopped with a checkpoint. The
   farm SIGTERMs the step agent, which commits its whole working tree as one
   WIP commit (`cause: deploy`). `.gitignore` is honoured and secret-looking
   files are left out. The agent pushes that commit to `horizon/<item>` only,
   as a plain fast-forward: never forced, never rewriting a commit. The run
   is closed as deploy-interrupted. Its feedback goes back undelivered, and
   after the restart the server dispatches the step again **at the same
   attempt and auto-retry count**. The next attempt starts from the
   checkpoint commit.
4. A checkpoint that fails or does not answer in time logs
   `DRAIN checkpoint failed: <item> <step> (<why>)`, and the restart goes
   ahead. A failed push leaves the commit in the item's worktree, and the
   next attempt resumes from it. The checkpoint wait is
   `min(HZ_PAUSE_CHECKPOINT_TIMEOUT_S, 40)` s, so the server's answer always
   lands inside the 60 s interrupt bound.

Bound: the drain ends within `max(HORIZON_DEPLOY_DRAIN_TIMEOUT_S,
HORIZON_DEPLOY_DRAIN_STEP_TIMEOUT_S)` + one begin and one status request +
two interrupt requests. With the defaults that is 1500 + 10 + 10 + 2 × 60 =
**1640 s**. Off switch for steps: `HORIZON_DEPLOY_DRAIN_STEP_TIMEOUT_S=0`,
which checkpoints at once and does not wait.

Notes:

- **The deploy step is not drained.** Its own run published the release
  being deployed, and it waits for that deploy to go live, so waiting for it
  would wait on itself. It still ends when the farm restarts, as before.
- **`drain release` resumes items.** When a deploy fails before the restart,
  the `ERR` trap's release (or the block's TTL running out) dispatches the
  held and deploy-stopped steps on the server that is still running.
- **First rollout.** The deploy that ships HZ-321 runs the new helper
  against the old server, which lists no `steps`. Steps are drained from the
  next deploy on.
- **Re-adopt.** A farm restart on its own (farmd only) already re-adopts a
  live `farm-run-*` session. `systemctl restart horizon-farm` ends the
  sessions, which is why the drain checkpoints them first. The systemd units
  and the sudoers file are unchanged.

### Steps that survive a restart (HZ-469)

The drain waits only for steps a restart would lose. `RESTART_SURVIVAL` in
`server/src/deployDrain.js` says, for each step kind (`runsIn`), whether a
running step of that kind still finishes and reports after the server and
the farm restart. `farm/tests/test_step_survives_restart.py` decides it: it
holds one step of each kind on a throwaway instance (its own DB, `FARM_HOME`
and tmux server, never `systemctl`), kills and reboots the server and
farmd, and fails if the result differs from the table.

| Kind | Restart result | Drained |
| --- | --- | --- |
| `job` | survives: farmd keeps the result until the server takes it (HZ-408) | no, and never listed |
| `farm` | lost: a result that comes back while the server is down is dropped, and the step runs again | yes |
| `pm` | lost, the same way as `farm` | yes |
| `server` | lost: it runs inside the server process | yes |

A kind not in the table counts as lost and is drained. Each step the drain
routes list carries `kind` and `survives`. The helper waits for every step
whose `survives` is not `true`, so an older server's steps are all waited
for. A surviving step is logged once as `DRAIN not waiting for <k> step(s)
that survive a restart: <item> <step>, …`, and it is never checkpointed. The
waits, the checkpoint, rollback and health checks are unchanged.

**Today this narrows nothing.** Only `job` survives, and the drain already
left jobs out. Once a `farm` or `pm` result survives the server being down,
the restart test fails, and flipping that kind's row in the table stops the
drain waiting for it.

### Test-results uploads (HZ-570)

An implement step's per-test results reach the server a few seconds after
its result, in their own `/test-runs` post. A restart in that gap used to
lose them, and review then failed the item for missing evidence. Now:

1. `/complete` says how many rows are coming (`test_runs_expected`), and the
   server marks the run's upload pending. The drain routes list those runs
   in `uploads` and the requests being served in `uploadsInFlight`.
2. The drain waits for them, up to `HORIZON_DEPLOY_DRAIN_UPLOAD_TIMEOUT_S`
   (default **300** = 5 min; `0` = don't wait). The wait starts when the
   first upload is seen, so a step that finishes during the drain is covered.
   `self-deploy.log` gets `DRAIN waiting up to <n>s for <k> test-results
   upload(s): <item> run <id>, …`, then `DRAIN upload stored: <item> run
   <id>`. An upload is never interrupted. When the limit is hit the log says
   `DRAIN upload limit hit after <n>s: <k> upload(s) not stored — restarting
   anyway` and the deploy goes ahead.
3. farmd spools each upload under `~/.horizon-farm/state/test-runs-outbox/`
   and keeps it until the server confirms the rows are stored. It retries
   after 2, 4, 8 and 16 s, then every 30 s, for up to
   `FARM_TEST_RUNS_RETRY_MAX_S` (default 900), across a server or farmd
   restart. A retry replaces the run's rows, so they are stored exactly once.
4. Review waits while farmd can still deliver. If a restart did lose the
   results, review's input says "results lost to a server restart", the
   item goes back to implement to re-run the checks, and its review cycle
   count is unchanged (at most 3 times per item; after that review runs with
   that input). A run that stored no results for any other reason is
   reviewed as before.

This adds the upload wait to the drain's bound: with the defaults
1640 + 300 = **1940 s**.

## Deploy queue: one release per batch (HZ-333)

Step 14 no longer publishes a release per item. An item joins its deploy
target's queue (`server/src/deployQueue.js`, rows in `deploy_batch` and
`deploy_queue_entry`) and records its PR's merge commit. Library targets
(`registry-publish`) and items with no PR keep the per-item release.

- **Window.** `HORIZON_DEPLOY_BATCH_S` in `server.env` (default `900`; `0`
  means no window) counts from the first join. When it has passed and nothing
  is deploying on that target, Horizon reads main's head and publishes **one**
  release pinned to it. The webhook deploys it as before. Targets are
  independent; one target runs one deploy at a time.
- **Express (HZ-469).** When an open item (not closed, not abandoned)
  depends on an item queued in the open batch, the window closes on the next
  queue tick and the batch publishes then. The batch's `window_closes_at` is
  set to that moment, and the queued item's history records the time it
  replaced. A running job in the repo still holds the batch, as before.
  If another item in the repo is at Accept the code or in its premerge check
  (HZ-783), the window stays open for that merge instead, but closes at most
  `HORIZON_DEPLOY_WAITED_ON_CAP_S` (default `600`) after the dependent is
  first seen; it closes as soon as nothing is coming. The cap is never
  extended by later merges, and the member's history records the hold and its
  latest close time. A failed coming-to-deploy check closes the window at
  once. `0` restores the close-at-once behaviour.
- **Tag.** `deploy-<target>-<yyyymmdd>-b<batch id>`, e.g.
  `deploy-horizon-20261007-b7`. It is saved before the GitHub call and looked
  up first on every retry or restart, so a batch never publishes a second
  release and never a `-2` tag. Rollback is unchanged: re-run the script with
  the tag from `last-good-tag`.
- **Live.** Once `last-good-tag` names the batch's tag, each queued item
  whose merge commit is an ancestor of the deployed commit runs its smoke
  check against that release; one merged after main was read waits for the
  next batch. `HORIZON_DEPLOY_WAIT_MS` counts from the batch's deploy start.
- **Failure.** `DEPLOY FAILED` for the tag in `self-deploy.log`, or no live
  deploy within `HORIZON_DEPLOY_WAIT_MS`, fails step 14 for every item in the
  batch, naming the tag and the items. Resuming an item re-queues it.
- **Hold.** A batch stays `verifying` until its items' smoke checks end, so
  the next batch cannot move `last-good-tag` under them. That holds the next
  batch for at most `FARM_STEP_TIMEOUT_MS + HORIZON_DEPLOY_WAIT_MS` after the
  batch went live.
- **Restart.** All state is in the database; the server resumes each batch
  where it stopped at boot. A Horizon batch is one release, one deploy and one
  drain.

## Deploys wait for a running Execute job (HZ-408)

A Task's Execute job runs for its whole budget, so a deploy of the job's repo
(the item's `repo`) waits for it instead of cutting it short.

- **Held.** A published release of a repo with a running Execute job is not
  spawned. `runDeploy()` writes a `deploy_hold` row instead
  (`server/src/deployHold.js`) and logs `self-deploy: held <tag> for <key>`.
  The job's item gets a `release <tag> of <repo> is held …` event. A due
  deploy-queue batch of that repo stays `open` until the job ends.
- **Released.** The deploy queue's tick (every 5 s) spawns the held release
  once the job ends (succeeded, failed or stopped), with `release_reason =
  job_ended`. A hung job is bounded: at `deadline_at` (the job's budget end
  plus `HORIZON_DEPLOY_HOLD_GRACE_S`, default `300`) the release deploys
  anyway, with `release_reason = deadline`. The job's item gets an event that
  names the reason.
- **Order.** Releases of one repo stay in order. A release behind a held one
  is held too. Each goes only once the one before it is live or failed, or
  after `HORIZON_DEPLOY_WAIT_MS`. Rows are never deleted or merged.
- **Batches.** Time a batch's release spends held does not count toward
  `HORIZON_DEPLOY_WAIT_MS`.
- **Other repos** deploy and drain as before. The drain never waits for a job.
- **Restart.** Holds are rows in the database, so the server releases them
  after a restart. farmd restarts (a Horizon deploy restarts
  `horizon-farm`, `KillMode=process`) leave the job's tmux session running.
  The new farmd re-adopts it and reports its result once. A result the server
  did not answer, or answered with a 5xx, is kept and retried.
- **Stop while the farm is down.** Stop still closes the run and releases the
  hold (`job_ended`), but the tmux session may still be running.
- **Manual script runs bypass holds.** Running a `deploy-*.sh` by hand on the
  host deploys at once, as before.

Read the held releases on the host:

```bash
sqlite3 /opt/horizon/server/data/horizon.db \
  "SELECT id, target, tag, job_run_id, held_at, deadline_at FROM deploy_hold WHERE status='held'"
```

To deploy one now, re-run the target's script with the row's `tag`, as for a
manual rollback. The row then stays `held` until its job ends, and the tick
deploys the tag again.

## Task clone for Horizon Tasks (HZ-440)

A Task's Execute commands run in its repo's deploy-target `repoDir`, and
never inside `/opt/horizon`, the live checkout (HZ-415). So a Task on
`FinTekkers/horizon` needs its own clone, named by the target's optional
**Task dir** (`taskDir`). Task jobs (Run plan and Execute) use `taskDir` when
it is set; deploys always use `repoDir`. `deploy.js`, `deploy-horizon.sh` and
the sudoers file never read `taskDir`.

One-time setup, as the farm user (the user `horizon-farm` runs as):

```bash
sudo install -d -o "$USER" -g "$USER" /opt/horizon-tasks
git clone https://github.com/FinTekkers/horizon.git /opt/horizon-tasks   # on main
python3 -m venv /opt/horizon-tasks/.venv   # only if plans need Python deps
```

Then, in Admin → Deploy target overrides, edit `horizon`, set **Task dir
(optional)** to `/opt/horizon-tasks` and save with the gate PIN. A task dir
equal to or inside any target's repo dir, or already used by another target,
is refused. `venvDir` is relative to the task dir when one is set.

- **Fast-forward only.** Before each Execute job's first command, the runner
  runs `git fetch origin main` and `git merge --ff-only origin/main` in the
  clone and logs `task clone HEAD: <sha>`. It never resets, cleans or checks
  out. A Resume after a passed command keeps the same `HEAD`.
- **When it can't.** A clone off `main`, with local commits or with changes
  that block the merge refuses the job with zero commands run (`task clone is
  not on main`, `task clone cannot fast-forward`, `task clone fetch failed`
  or `task clone has commits that are not on origin/main`). Fix the clone by
  hand (for example `git -C /opt/horizon-tasks checkout main` and
  `git -C /opt/horizon-tasks reset --hard origin/main` once you've kept
  anything worth keeping), then Resume.
- **Keep plans on `cwd: "."`.** farmd checks the plan's cwd and reads its
  `.env` before the runner fast-forwards, so a cwd or `.env` that exists
  only on the new `origin/main` is not seen on that first start.
- **Roll back** by clearing Task dir on the target: Task jobs go back to
  `repoDir`.

## Quant resource store (HZ-972)

FinTekkers' quant personas read a private store at `/opt/quant-resources`: a
checkout of the private repo `FinTekkers/quant-library` (pinned libraries as
git submodules, papers with `SHA256SUMS.txt`, a venv lock and its own
`sync.sh`). Horizon holds only the metadata,
`farm/projects/fintekkers/quant_resources.json`, whose `store.sha` pins the
commit. No third-party code or paper is committed to Horizon.

- **Set up, or re-sync after a pin bump**, as the farm user:
  ```bash
  sudo install -d -o ubuntu -m 0750 /opt/quant-resources   # once, if missing
  infra/host/install-quant-resources.sh
  ```
  It clones the repo if needed, checks out `store.sha`, runs `./sync.sh` and
  makes `libs/` and `venv/` read-only and the store unreadable to other
  users. Re-running it changes nothing.
- **Bump a pin** in quant-library first, then change `store.sha` (and the
  entry) in `quant_resources.json` in a reviewed PR, deploy, and re-run the
  script. The drift test in `server/test/quant-resources.test.mjs` compares
  the registry with the store's `RESOURCES.json`, `papers/MANIFEST.md` and
  `papers/SHA256SUMS.txt`; set `HORIZON_REQUIRE_QUANT_STORE=1` in the box's
  check environment so a missing store fails it instead of skipping.
- **Who sees it:** a step agent whose persona the registry lists in `readers`
  (`quant`, `rust_quant`) gets the registry folder and the store as read-only
  folders; a FinTekkers task container mounts the store read-only. Every
  rehearsal sandbox masks it with an empty read-only directory
  (`$FARM_HOME/rehearsal-store-mask`), though it mounts `/opt`.
- **Papers are indexed** by the knowledge library (HZ-537) as
  `{repo: "FinTekkers/quant-library", path: "papers/<file>.pdf"}` sources, so
  farmd's git credentials must be able to read the private repo.
- **Roll back** by reverting the PR; the store can stay or be removed with
  `rm -rf /opt/quant-resources`.

## Modern Web Guidance skills (HZ-930)

A repo marked **Web guidance** (Admin → the repo's marks, or
`"webGuidance": { "repos": [...] }` in its project's `steps.json`) runs its
Eng implement step with Google's
[Modern Web Guidance](https://developer.chrome.com/docs/modern-web-guidance/get-started)
plugin loaded through `claude --plugin-dir`. No other step and no unmarked
repo sees it. The farm loads it from one fixed, pinned folder and never
fetches it during a run:

```
/usr/local/share/horizon/plugins/modern-web-guidance/
  1.0.1/      the unpacked npm package of that version
  current ->  1.0.1
```

The path is fixed in `farm/config.py` (`WEB_GUIDANCE_DIR`), not read from
`FARM_HOME`, so a tenant run user resolves the same folder farmd does.

**Install once (pin a version).** Use the npm tarball. It holds the
`.claude-plugin/plugin.json` manifest, the skill and its offline CLI
(`skills/modern-web-guidance/modern-web.mjs`). The GitHub tag holds no CLI.
Upstream's `npx modern-web-guidance@latest install` is an interactive wizard
that writes into an agent's own user config, so don't use it here.

```bash
V=1.0.1
D=/usr/local/share/horizon/plugins/modern-web-guidance
sudo install -d -m 0755 "$D/$V"
cd "$(mktemp -d)" && npm pack "modern-web-guidance@$V"
sudo tar -xzf "modern-web-guidance-$V.tgz" -C "$D/$V" --strip-components=1 --no-same-owner
sudo chmod -R a+rX "$D/$V"
sudo ln -sfn "$V" "$D/current"
```

- **Root-owned and world-readable.** The farm user and every tenant run user
  (`hz-tenants`) must read it, and no agent may write to it. A marked run
  that can't read the folder fails with `web guidance: the pinned Modern Web
  Guidance plugin at … cannot be loaded`.
- **Skills only.** v1.0.0 and v1.0.1 ship no `hooks/`, no `.mcp.json` and no
  hooks or MCP servers in `plugin.json`. The farm refuses a folder that has
  any of them (`… not skills only — refusing to load it`), so check a new
  version before you point `current` at it.
- **Never enable it globally.** Do not run `/plugin marketplace add` or
  `/plugin install` (or `claude plugin install`) for this plugin as the farm
  user. That turns it on at user scope for every run, marked or not.
- **No fetch during a run.** The skill's own text tells the agent to run
  `npx -y modern-web-guidance@latest`. A marked run denies `npx`, `pnpx`,
  `npm exec` and `npm install` of `modern-web-guidance`. Its role note points
  the agent at `node <current>/skills/modern-web-guidance/modern-web.mjs`
  instead. That CLI needs Node 22 or later, which this host already has.

**Verify.**

```bash
D=/usr/local/share/horizon/plugins/modern-web-guidance
ls "$D/current/.claude-plugin/plugin.json"
ls -d "$D/current/hooks" "$D/current/.mcp.json" 2>/dev/null   # expect no output
node "$D/current/skills/modern-web-guidance/modern-web.mjs" search "light dismiss dialog" | head -3
```

**Upgrade.** Install the new version next to the old one (the block above
with the new `V`), check it with **Verify**, then repoint `current`. The next
marked implement run picks it up. Runs already started keep the folder they
loaded.

**Roll back** by repointing `current` at the previous folder
(`sudo ln -sfn 1.0.0 "$D/current"`). To stop loading the skills for a repo,
clear its **Web guidance** mark in Admin, or remove it from `steps.json`. If
the folder is missing, every marked implement run fails before it touches the
branch, and unmarked repos are unaffected.

## Every metric line has a proof (HZ-770)

No host setup. A Run plan's `proof` map may now mark a line `manual` (an
owner check), and a new Run plan reply fails unless every metric line has a
proof or a manual mark. Impact review can send a plan back to Run plan for a
circular proof, at most twice (`IMPACT_SENDBACK_CAP` in
`server/src/config.js`); then a human decides at **Approve the run**. Tasks
already past Run plan are not re-checked.

- **Roll back** by redeploying the last good tag. Then re-run Run plan on
  every Task waiting at **Approve the run**: the older code reads a plan with
  a `manual` proof as no plan, so its card shows "not found" and Approve is
  refused until the plan is rewritten.

## Preflight before Approve the run (HO-837)

No host setup. A new Task step, **Preflight** (`task.preflight`), runs
between Impact review and **Approve the run**. It is farm code, not a model:
it checks the run plan's prerequisites on the real runner, as the run user
(tools, `env` names, files, cwd, login env, container image, held locks,
upstream artifacts, a running deploy of the target). It only reads. The card
lists each unmet item by name, and the gate refuses the PIN
(`preflight_missing`, `preflight_unmet`, `preflight_stale`) until the newest
Preflight passed for the plan on record. **Re-run preflight** on the card
runs it again after a host fix. Execute keeps its own refusals as before.

- **Deploy** only when no Task sits between Impact review and Execute.
  The first boot runs `pipeline_v4_preflight_shift`: every stored step
  position at or after Preflight (index 23) moves up by one — `cursor`,
  `notified_step`, every `step_index` and `gate_index` column, the keys of
  `work_item.provider_choices_json` and `project.provider_defaults_json`,
  and each `anchor` in `work_item.substeps_json`. An item already at
  **Approve the run** then has no Preflight, so its PIN is refused
  (`preflight_missing`): click **Re-run preflight** on it. There is no
  bypass.
- A project definition file (`farm/projects/<slug>/`) whose sub-step audit
  anchors on Execute must change `anchor` 24 to 25; the old value now fails
  validation, and the definition is refused, not misapplied.
- Preflight blocks a `row_exists` or `account_exists` precondition: it never
  runs a `check`, so it cannot see one. Send the plan back to Run plan.
- **Roll back.** The shift is one-way: run this under the deploy lock
  (`~/.horizon/horizon/deploy.lock`) with the server stopped, then redeploy
  the last good tag. `23` is Preflight's position. Set `HORIZON_DB` to the
  server's database file first (2c above shows how to find it).

```bash
sqlite3 "$HORIZON_DB" <<'SQL'
BEGIN;
DELETE FROM step_run WHERE step_index = 23;
UPDATE step_run SET step_index = step_index - 1 WHERE step_index >= 24;
UPDATE gate_decision SET step_index = step_index - 1 WHERE step_index >= 24;
UPDATE gate_notice SET step_index = step_index - 1 WHERE step_index >= 24;
UPDATE gate_poll SET step_index = step_index - 1 WHERE step_index >= 24;
UPDATE ask SET step_index = step_index - 1 WHERE step_index >= 24;
UPDATE held_accept SET step_index = step_index - 1 WHERE step_index >= 24;
UPDATE caretaker_eval SET gate_index = gate_index - 1 WHERE gate_index >= 24;
UPDATE caretaker_action SET gate_index = gate_index - 1 WHERE gate_index >= 24;
UPDATE caretaker_ruling SET gate_index = gate_index - 1 WHERE gate_index >= 24;
UPDATE caretaker_ask_action SET gate_index = gate_index - 1 WHERE gate_index >= 24;
UPDATE work_item SET cursor = cursor - 1 WHERE cursor >= 24;
UPDATE work_item SET notified_step = notified_step - 1 WHERE notified_step >= 24;
DELETE FROM setting WHERE key = 'pipeline_v4_preflight_shift';
COMMIT;
SQL
# The JSON keys and sub-step anchors, lowered by one from 24. Standalone:
# importing src/db.js would boot it and re-run the shift.
cd /opt/horizon/server && node --input-type=module -e "
import Database from 'better-sqlite3'
const db = new Database(process.env.HORIZON_DB)
const down = (n) => (n >= 24 ? n - 1 : n)
const keys = (json) => JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(json)).map(([k, v]) => [/^[0-9]+$/.test(k) ? String(down(Number(k))) : k, v])))
const anchors = (json) => JSON.stringify(JSON.parse(json).map((s) => (Number.isInteger(s?.anchor) ? { ...s, anchor: down(s.anchor) } : s)))
db.transaction(() => {
  for (const [table, column, fix] of [['work_item', 'provider_choices_json', keys], ['project', 'provider_defaults_json', keys], ['work_item', 'substeps_json', anchors]]) {
    for (const row of db.prepare('SELECT rowid AS rid, ' + column + ' AS json FROM ' + table + ' WHERE ' + column + ' IS NOT NULL').all()) {
      db.prepare('UPDATE ' + table + ' SET ' + column + ' = ? WHERE rowid = ?').run(fix(row.json), row.rid)
    }
  }
})()
"
```

  An item sitting at Preflight (23) lands on the old **Approve the run** (23)
  and needs a fresh approval.
  The two `step_run` columns (`plan_hash`, `preflight_json`) are additive;
  the old code ignores them.

## Rehearsal before Approve the run (HO-839)

Once Preflight passes, the same step asks farmd to **rehearse** the plan's
`rehearsal` block. Rootless Podman (the section below) must already work for
the farm user. Approve the run is offered only when the current plan
rehearsed clean. The server refuses every approver otherwise
(`rehearsal_not_clean`): the card, WhatsApp and the caretaker.

The sandbox:
- `--network=none`, a read-only image, and the checkout mounted read-only
  with each `.env` masked;
- a 256 MB tmpfs `/tmp` as the only writable place;
- for a `host` plan, the host's `/usr`, `/bin`, `/lib`, `/lib64` and `/opt`
  (each that is a real directory, not a symlink) and the venv, mounted
  read-only;
- the Postgres socket dir mounted read-only when the plan has `ro_env` names.

Only the plan's `ro_env` names are passed in, never its `env` names.
`PGOPTIONS` sets `default_transaction_read_only=on`. Before any command runs,
the farm refuses an `ro_env` connection whose role can write. The step then
runs, in order:
1. the dry run;
2. each precondition `check`;
3. each sampled proof command.

It also checks that `git status --porcelain` and the `db_changes` row counts
do not change. A failure sends the plan back to Run plan with a `feedback`
row of source `rehearsal`. It shares Impact review's send-back cap (2). At
the cap the item reaches the gate with Approve hidden. The rehearsal is
capped at 210 s, timed after any image pull (600 s cap). A timeout is a
failure, never skipped. A sandbox that cannot start fails the step. Nothing
ever runs unsandboxed.

- **`FARM_REHEARSAL_IMAGE`** (farm.env): the image a `host` plan and a
  tenant Task rehearse in. The host's tool dirs are mounted over it, so it
  only supplies `/etc` and the loader layout. Pin it by digest, for example
  `docker.io/library/python@sha256:<digest>`. Pre-pull it once as the farm
  user: `podman pull <image>`. Unset, it is `docker.io/library/python:3.12-slim`.
  A `container` plan rehearses in its own pinned image.
- **`FARM_PG_SOCKET_DIR`** (farm.env): the Postgres socket dir a rehearsal
  may reach. The default is `/var/run/postgresql` when it exists. An
  `ro_env` DSN must be a socket DSN to a database on this host, for a
  SELECT-only role. A TCP DSN cannot connect under `--network=none`. A
  remote database is not reachable yet.
- **Image pre-pull**: saving a deploy target in Admin with a new container
  image asks farmd (`POST /images/pull`) to pull it in the background.
- **Tenant Tasks** rehearse proofs on samples only. The tenant's clone
  belongs to its run user, so farmd mounts nothing of it. Each sampled proof
  command must parse. No dry run runs. The card says so.
- **Gate host checks**: run `FARM_REQUIRE_REAL_SANDBOX=1 python -m pytest
  farm/tests/test_rehearsal.py` once after installing. With the flag set, a
  missing Podman, image or Postgres image (`HORIZON_TEST_PG_IMAGE`, default
  `docker.io/library/postgres:16-alpine`) fails the run instead of skipping.
- **Release note**: an item already at **Approve the run** has no rehearsal
  on record, so Approve is hidden. Click **Re-run preflight** on it, or
  send it back to Run plan. Items already approved are not affected.
- **Roll back**: redeploy the last good tag. The `step_run.rehearsal_json`
  column is additive, and the old code ignores it. Keep the plan field.

## Rehearsal egress proxy: GET and HEAD only (HO-840)

A plan may list the hosts its rehearsal reads in `rehearsal.services`
(`[{"host": "api.github.com"}, {"host": "hooks.example.com", "reads":
"refuse"}]`). With none, nothing below starts and the sandbox keeps
`--network=none`. With some, the rehearsal starts, inside its 210 s cap:
- a one-day CA made with `openssl` (its key stays in the farm's tmp dir,
  mode 0700, never mounted), whose nameConstraints allow only the declared
  names, and one leaf certificate per host;
- an `--internal --disable-dns` Podman network, the sandbox's only one: no
  route and no DNS out;
- the proxy, `farm/egress_proxy.py`, in a sidecar on that network and one
  outbound network, with no port published to the host.

The sandbox gets `HTTP(S)_PROXY` and the CA (`SSL_CERT_FILE`,
`REQUESTS_CA_BUNDLE`, `NODE_EXTRA_CA_CERTS`, `CURL_CA_BUNDLE`). The proxy
passes GET and HEAD, with no body, to a declared host (exact name, port 80,
or `CONNECT` to 443, which it decrypts to read the request; it never relays
a raw tunnel). `reads: refuse` refuses GET and HEAD to that host too. It
refuses every other verb and host, a method-override header, a name that
resolves to a private address, and any request it cannot read. It never
follows a redirect. Each refusal fails the step as `rehearsal_write_refused`.
farmd's log gets one line per refusal, `farmd: rehearsal egress
rehearsal_write_refused method=<M> host=<H>`. It never logs a header, body,
path or reply. The proxy and both networks are removed after each rehearsal.
farmd removes any left over when it starts.

Prerequisites on the farm host (farmd logs any missing one at boot as
`farmd: rehearsal egress proxy unavailable on this host: ...`, and a
rehearsal with services then fails closed, never on a weaker network):
- **netavark** as Podman's network backend: `podman info --format
  '{{.Host.NetworkBackend}}'` prints `netavark`.
- **`openssl`** on the farm user's `PATH`.
- **The proxy image, pre-pulled.** It runs with `--pull=never`, so a pull
  never eats the cap. A missing image fails the step (`sandbox_unavailable`).
  It is `FARM_EGRESS_PROXY_IMAGE` (farm.env) when set, else the
  `FARM_REHEARSAL_IMAGE` above. It needs `python3` (3.11 or later). Pin it
  by digest and pull it once as the farm user: `podman pull <image>`.
- **Gate host check**: run `FARM_REQUIRE_REAL_SANDBOX=1 python -m pytest
  farm/tests/test_rehearsal_proxy.py` once after installing. It must pass
  with zero skips.
- **Roll back**: redeploy the last good tag. Plans without
  `rehearsal.services` are unaffected. One with it reads as an invalid plan
  on the old code. Remove the field to run it there.

## Patch one command with per-command re-approval (HO-843)

No host setup. Approve the run now stores one hash per command
(`work_item.approved_command_hashes_json`) and a frame hash over the rest
of the plan (`approved_frame_hash`), beside `approved_plan_hash`. An owner
can **Patch** the first command that did not pass on a stopped Execute
card. The Task goes back to Run plan, where the farm re-checks the patched
plan's `requires` with no agent and hands it back byte for byte. Impact
review and Preflight then run as usual. **Approve the run** shows only that
command's diff and needs the PIN. Every other command keeps its approval,
and Execute skips the commands before it that passed, but only on the same
frame, runner, cwd and task clone HEAD. Any other patch, or any doubt,
clears every hash and needs full approval. A literal secret in a patched
command is refused by shape name.

- **Deploy** the server and the farm in the same release. Mixed versions
  fail closed: an older farm's Run plan rewrites the plan, so the server
  fails the run and full approval follows. An older server sends no
  per-command fields, so the farm runs as before.
- **Release note**: a plan approved before this release has no per-command
  hashes, so patching it needs full re-approval. Nothing is backfilled.
- **Roll back**: redeploy the last good tag. The three `work_item` columns
  (`approved_command_hashes_json`, `approved_frame_hash`,
  `command_patch_json`) and the two `gate_decision` columns (`command_index`,
  `command_hash`) are additive, and the old code ignores them. A patch in
  flight then reads as an ordinary Run plan run that needs full approval.

## Per-command checks of a patched command (HO-845)

No host setup. When a one-command patch reaches **Approve the run**, the
server holds the command's Approve card until the patched command passes
three checks, in order: contract audit, preflight, then rehearsal. Each
check is its own farm job (`POST /commands/check` on farmd). Each runs on a
one-command plan holding only the patched command, and is bound to the sha256
of that command's text. farmd posts each result back to
`/api/farm/command-checks/<id>/result`. A result holds names, access flags
and reason ids only, never a value. Rows live in the new `command_check`
table.

A check that fails, errors, cannot reach the farm, finds no sandbox, or runs
past its timeout (2, 5 and 20 minutes) is a fail. The Task goes back to Run
plan, paused, and names the failed check. The patched command stays
unapproved, every other command keeps its approval, and nothing runs. A
server restart fails any check already past its timeout and re-arms the rest.

- **Deploy** the server and the farm in the same release. Mixed versions
  fail closed. An older farm answers `POST /commands/check` with 404, so
  the check fails and the Task goes back to Run plan. An older server sends
  no checks.
- **Roll back**: redeploy the last good tag. The `command_check` table is
  additive and the old code never reads it. You may leave it, or drop it with
  `DROP TABLE command_check`. A patched command then gets HO-843's card with
  no checks, and that card still needs the PIN.

## Task containers: rootless Podman (HZ-416)

A Task's Execute runs its approved commands in a throwaway rootless Podman
container, as the farm user: one container per run (`podman run -d`), each
command a `podman exec` in it, so an install or a `/tmp` file from one
command is still there for the next. The container is killed and removed
when the run ends, whatever the ending. Rootless Podman has no daemon. Never
install Docker or add the farm user to a `docker` group: Docker's daemon
runs as root, so that group is root. No sudoers entry, no `--privileged`,
no added capability and no Podman socket mount is used or needed.

What the container gets (`farm/container_runner.py`):

| Inside | From the host | Access |
| --- | --- | --- |
| the checkout's own path | the target's `taskDir`, else `repoDir` | read-only; the plan's `cwd` is the workdir |
| `/scratch` | `<farm state>/jobs/<item>.d/scratch` | writable; wiped at every start and when the run ends |
| `/tmp` (also `$HOME`) | `<farm state>/jobs/<item>.d/tmp` | writable; wiped at every start and when the run ends |
| `/state` | `<farm state>/jobs/<item>.d/state` | writable; this job's only, kept across Stop, Resume and restarts |
| `/logs` | `<farm logs>/farm-job-<item>.d` | writable; this job's only, kept |

Everything else, the image's own filesystem and `/opt/horizon` included, is
read-only or absent. The runner's own state file and log are not mounted, so
a command cannot rewrite its own result. Networking is the host's
(`--network=host`), because the services listen on 127.0.0.1 only. The
container sees only the env names the plan declares (`--env NAME` on
`podman run`; the value never appears in argv), and no env file is mounted.
`--userns=keep-id --user <uid>:<gid>` keeps every file it writes owned by
the farm user. The target's `venvDir` is ignored: the image's own Python
runs, and the log's first lines read `env: system` and `container: <image>`.

One-time setup, as the farm user:

```bash
sudo apt-get install -y podman uidmap slirp4netns fuse-overlayfs
grep "^$USER:" /etc/subuid /etc/subgid   # both must list a range; if not:
sudo usermod --add-subuids 100000-165535 --add-subgids 100000-165535 "$USER"
sudo loginctl enable-linger "$USER"       # /run/user/<uid> outlives logins
# CPU and memory limits need those controllers delegated to user sessions:
sudo mkdir -p /etc/systemd/system/user@.service.d
printf '[Service]\nDelegate=cpu cpuset io memory pids\n' | sudo tee /etc/systemd/system/user@.service.d/delegate.conf
sudo systemctl daemon-reload
podman info --format '{{.Host.Security.Rootless}}'   # -> true
cat "/sys/fs/cgroup/user.slice/user-$(id -u).slice/user@$(id -u).service/cgroup.controllers"   # lists cpu and memory
```

farmd's unit must carry `Environment=XDG_RUNTIME_DIR=/run/user/<farm uid>`
if it is a system unit; the runner hands only that, `PATH`, `HOME` and the
locale to the podman client.

**Image and limits.** Each repo pins its image on its deploy target. The
migration pins `market-data-inputs` to
`docker.io/library/python:3.12-slim@sha256:<digest>` (Python 3.12, like its
venv). To pin another repo, or move to a new digest:

```bash
podman pull docker.io/library/python:3.12-slim
podman image inspect --format '{{.Digest}}' docker.io/library/python:3.12-slim
```

Then, in Admin → Deploy target overrides, set **Container image (optional)**
to `docker.io/library/python@sha256:<digest>`, and optionally **Container
CPUs** (default `1`) and **Container memory** (default `1g`, such as `512m`
or `8g`; swap is not added on top). These never affect a deploy:
`checkRunnable()` does not read them. The runner pulls a missing image
itself when Execute starts, in the job's own tmux session, so a slow pull
holds up only that job.

Confirm the confinement on this host — every test must pass with none
skipped (they skip only when Podman is missing or the image cannot be
pulled, and a skip there means NOT verified):

```bash
cd /opt/horizon
HORIZON_TEST_PODMAN_IMAGE=docker.io/library/python:3.12-slim \
  python3 -m pytest -q -rs farm/tests/test_container_runner.py
```

- **Fails closed.** No `podman`, no pinned image, an image that cannot be
  pulled, or a container that will not start (a bad limit, no cgroup
  delegation) ends the job `job_container_unavailable` with zero commands
  run. It never falls back to the host. Fix the host or the target, then
  Resume.
- **Memory.** A command the OOM killer ends fails the run with
  `killed: out of memory — over the container's <limit> memory limit` in
  the log and the Execute artifact.
- **Opting out.** A plan with `"runner": "host"` runs on the host exactly as
  before HZ-416. Approve the run then says "runs on the host, not in a
  container".
- **Stop, restart, reboot.** The container is named after the job's tmux
  session, `farm-job-<item>`. Stop kills the runner's command group, then
  `podman kill` and `podman rm -f` that container and wipes scratch and
  `/tmp`. A farmd restart leaves a running job's container alone (HZ-408);
  at boot farmd removes every `farm-job-*` container whose tmux session is
  gone. `podman ps -a` lists none once a job has ended.
- **Roll back** by reverting the release and restarting `horizon-farm`; the
  three nullable `deploy_target` columns stay harmless. A single plan can
  opt out with `runner: host` without a deploy.

## Build command (HZ-442)

Each deploy target can name its own build in Admin → Deploy target
overrides: **Build command (optional)** (`buildCommand`, column
`build_command`), for example `python build.py --local`. Each repo owns how
it is built; Horizon only knows the command to call.

- **Where it applies.** `deploy.js` passes it to the script as
  `HORIZON_BUILD_COMMAND`, and these scripts run it with `bash -c` in the
  deployed checkout instead of their own build:
  - `deploy-grpc-service.sh` (valuation, price, broker, ledger) — instead of
    the wrapper's `DEPLOY_BUILD`, at both `build` and `rollback-build`;
  - `deploy-ui-service.sh` — instead of `npm ci` and `npm run build`;
  - `deploy-code-only.sh` (market-data-inputs) — instead of
    `scripts/checks/install.sh`, at install and in the restore.
    `DEPLOY_STRIP_ENV` still applies and `test.sh` still runs.

  `deploy-horizon.sh`, `deploy-shoreward.sh` and `deploy-publish-release.sh`
  ignore it, so a build command on those targets does nothing, and nothing
  ever runs in `/opt/horizon`.
- **Empty means unchanged.** With the field empty, `deploy.js` drops any
  `HORIZON_BUILD_COMMAND` from the script's environment and the script runs
  its usual build.
- **The log names what ran.** Before building, each script logs
  `build: <command>` to `~/.horizon/<stateKey>/self-deploy.log`, or its
  default (`build: <DEPLOY_BUILD>`, `build: npm ci && npm run build`,
  `build: scripts/checks/install.sh`).
- **Failure.** A failing command fails the deploy exactly like a failing
  build: `DEPLOY FAILED: build` (or `install` for code-only), with the same
  rollback or restore. A gRPC rollback runs the current command at the
  last-good commit, so the command must work there too.
- **Validation.** One line, no control characters, at most 500 characters,
  not just spaces. It is shown in Admin and written to the deploy log, so it
  must never hold a secret.
- **Roll back** by clearing the field: the next deploy runs the usual build.

## Code-only targets (HZ-353)

A repo with code on this host but no service, such as
`FinTekkers/market-data-inputs` (Python loaders), deploys as code only. Its
row has `health_check_type` `deploy-log` and an empty `service`; nothing
restarts, so there is no sudoers line. It joins the deploy queue like a
service target.

- **Script.** `deploy-market-data-inputs.sh` sets `DEPLOY_NAME`,
  `DEPLOY_REPO_DIR` and `DEPLOY_STRIP_ENV` and execs `deploy-code-only.sh`.
  Under `~/.horizon/<stateKey>/deploy.lock` it fetches, checks out the tag
  (detached), runs the repo's `scripts/checks/install.sh` (which updates the
  venv) and then `scripts/checks/test.sh`, then writes `last-good-tag` and
  logs `DEPLOY OK tag=refs/tags/<tag> commit=<sha>`. It never runs a loader.
- **Failure.** If install or the tests fail, it checks out the
  `last-good-tag` commit again and reruns `install.sh` there, logs
  `RESTORE OK`, `RESTORE FAILED (<stage>)` or `RESTORE SKIPPED`, and then
  `DEPLOY FAILED: <install|test> (tag=...)` as the last line.
  `last-good-tag` never moves to the failed tag.
- **Output (HZ-666).** Each stage's stdout and stderr go to
  `~/.horizon/<stateKey>/deploy-<tag>-<install|test>.out`; the restore's
  install has its own `deploy-<tag>-restore-install.out`. On failure, the
  last 200 lines of the failing stage's file go into `self-deploy.log`
  between `--- <stage> output (tag=...) ---` and `--- end <stage> output ...`
  markers, before the restore lines. Only the newest 20 `deploy-*.out` files
  are kept, by mtime: a passing deploy writes 2, so that is about the last 10
  deploys.
- **Step 14.** No agent and no smoke check: the step passes on `DEPLOY OK`
  for the item's tag ("deployed (code only)") and fails on `DEPLOY FAILED`.
- **Owner: keep the tests offline.** The deploy only unsets the ledger and
  price service variables (and `deploy.js` already passes the script an
  allow-listed env). It cannot stop `test.sh` from loading a `.env` or config
  file in the checkout that points at the ledger or price service: keep
  `test.sh` offline and keep such files out of
  `/opt/fintekkers/market-data-inputs`.
- **Host prerequisite.** `/opt/fintekkers/market-data-inputs` is a clone of
  the repo, `origin` set, owned by the deploy user. Without it the deploy
  logs `DEPLOY FAILED: fetch`.
- **Seed.** The row is added once per database by `seedCodeOnlyTargets()`
  (marker `deploy_target_seed_hz353`), which also clears the repo's
  `no_deploy` flag if it inserted the row and the row passes re-validation.
  An existing Admin-made row is left alone, and its `no_deploy` stays for the
  owner to clear with the PIN. A row deleted in Admin is not recreated.
- **Rollback.** Re-run the script with the tag from `last-good-tag`:
  `infra/host/deploy-market-data-inputs.sh <tag>`. Reverting HZ-353 fails
  closed: without `deploy-log` the row's empty `service` fails re-validation
  and no release deploys. To stop MDI deploys without a revert, delete the
  row in Admin and set `no_deploy` with the PIN.

## Static site target: Shoreward

`FinTekkers/shoreward` is the shoreward.ai site: a Vite build that nginx
serves from `/opt/shoreward/dist`, plus `POST /api/contact`, which nginx
proxies to `shoreward-contact.service` (the repo's `api/contact.js` run by
`infra/host/shoreward-contact.mjs`).

- **Script.** `deploy-shoreward.sh` fetches, checks out the tag (detached),
  runs `npm ci` and `vite build` into `dist.new`, checks that `index.html` and
  `contact.html` were emitted, swaps `dist.new` in with two renames (so nginx
  never serves a half-written build), restarts `shoreward-contact`, and
  health-checks the served page: its `<title>`, the JS bundle it references,
  and the contact service being active.
- **Failure.** A bad build swaps nothing and restarts nothing. A failed health
  check puts the previous `dist` and commit back, restarts the contact
  service on them, and logs `ROLLED BACK`.
- **Not the repo's `scripts/deploy.sh`.** That uploads to S3 + CloudFront,
  which is not where shoreward.ai is served (DNS points at this host).
- **Row.** key `shoreward`, script `deploy-shoreward.sh`, service
  `shoreward-contact`, repo dir `/opt/shoreward`, state key `shoreward`,
  health URL `https://shoreward.ai/`, health check type `static-site`.
- **Tests.** `infra/host/test/deploy-shoreward.test.sh`.

## Deep verification beyond the health check (HZ-22)

Each deploy script's health check proves the process restarted and answered
— it does not always prove the page a user loads actually renders (see
`deploy-horizon.sh`'s health check, which only confirms the API is up, vs.
`deploy-ui-service.sh`'s, which also confirms the SSR shell and its client
bundle really serve). `e2e/smoke/check.mjs` closes that gap for any target:
it loads a URL in a real headless browser and confirms expected content is
actually visible, not just that a response arrived.

```
node e2e/smoke/check.mjs https://shoreward.ai/horizon/ "Horizon" [screenshot.png]
```

Exits `0` with `SMOKE_RESULT=pass` only if the text renders; `1` with
`SMOKE_RESULT=fail: <reason>` otherwise.

This is now a real pipeline gate, not just a manual tool. The Deploy step
(`STEPS[14]` in `lifecycle.js`) is farm-dispatched by default: the JS
orchestrator still owns publishing the GitHub release itself (it holds the
GitHub token the farm doesn't), and only hands the step to the farm's
DevOps agent (`farm/roles/devops.md`) afterwards, for verification. The
agent picks the `url`/`expected_text` to check from the project rules, but
`farm/step_agent.py` — not the agent's own self-reported verdict — is what
actually runs `check.mjs` and reads its real exit code; that's the value
this script sends back as the deploy verdict. A failing verdict pauses the
item for a human rather than silently advancing (`server/src/orchestrator.js`
`finalizeDeployStep`), the same way a failing review verdict does.

### Live-data pages (HZ-789)

A page can render its static text while every live section shows
"unavailable" (US-250, US-298, US-307: an unprovisioned API key went
unnoticed for 13 days). A repo declares its live pages in
`.horizon/smoke.json`; `farm/smoke_config.py` validates the file:

```json
{
  "version": 1,
  "pages": [
    {
      "path": "/free/tips",
      "liveValue": "[data-live-value]",
      "sections": [
        { "name": "price", "selector": "[data-live-section=price]", "emptyText": ["unavailable"] }
      ]
    }
  ]
}
```

- `liveValue` is a CSS selector for elements holding backend numbers or
  rows; each section has a `name`, a CSS `selector` and the `emptyText`
  pieces its unavailable or empty state shows.
- When the checked URL's path matches a declared `path`, `check.mjs` gets
  `--live=<json>` and, after the text check, polls up to 15s. It passes on
  the first visible `liveValue` element whose text is not blank and contains
  no `emptyText` from any section (the union — a placeholder carrying the
  live marker is not a value), naming the selector and value:
  `SMOKE_RESULT=pass — "<text>" rendered at <url>; live value [data-live-value] = "101.23"`.
  It fails as soon as every section shows its `emptyText`, naming them, or
  at the timeout, listing sections `unavailable`, `not resolved` and
  `not found`.
- A page not in the file, or a repo with no file, gets today's static-text
  check, byte for byte. A bad file fails the deploy with
  `SMOKE_RESULT=fail: smoke: .horizon/smoke.json <field>: <problem>`; the
  line names the field, never its value.
- Matching uses the URL's path alone: host, query and a trailing `/` are
  ignored, so a declared path applies to whatever host the DevOps agent
  checks.
- The file is read from the item's worktree: the `checkout_sha` commit when
  the server sends one, otherwise the item branch head — not necessarily
  the released commit.
- Markers are data only. Selectors with a Playwright engine prefix
  (`xpath=`, `js=`, `text=`, `css=`, …), `//`, `>>` or `internal:` are
  refused (in both `smoke_config.py` and `check.mjs`); `emptyText` is a
  substring match. Nothing is evaluated or passed to a shell.
- A failed live check fails the deploy verdict like any smoke failure. It
  adds no rollback.

## Adding a new target

1. Add a deploy script under `infra/host/` (copy the closest existing one —
   `deploy-horizon.sh` for a Node/systemd service, `deploy-ui-service.sh` for
   an SSR frontend — and adjust its build/health-check stages). A gRPC
   backend needs only a wrapper like `deploy-broker-service.sh`: it sets the
   `DEPLOY_*` variables (checkout, unit, port, build command) and execs
   `deploy-grpc-service.sh`, which health-checks with
   `grpc.health.v1.Health/Check`; give its row `health_check_type`
   `grpc-health`. Keep the unit file next to it (`fintekkers-*.service`).
   A library published by GitHub Actions on a `vX.Y.Z` tag gets a wrapper
   like `deploy-ledger-models.sh` around `deploy-publish-release.sh`: the
   deploy pushes the next patch tag on the release commit and waits for the
   publish workflows. Its row has `health_check_type` `registry-publish` and
   an empty `service` (nothing restarts, so no sudoers line). Code with no
   service gets a wrapper like `deploy-market-data-inputs.sh` around
   `deploy-code-only.sh` and a `deploy-log` row, also with an empty
   `service` (see Code-only targets above).
2. Add a row to the `deploy_target` table: `key`, `repo`, `script`,
   `service`, `repo_dir`, `state_key`, `health_url`, `health_check_type`
   (and `extra_services`, a JSON array).
3. Add an explicit sudoers line for the new service to
   `infra/host/horizon-deploy.sudoers` and re-apply it on the host (step 1
   above) — a row whose service has no sudoers line in the repo is rejected
   when the release resolves, and one missing from the host's installed copy
   fails closed at the `restart` stage (`DEPLOY FAILED: restart`); neither
   deploys with elevated privilege.
4. Add the **Releases** webhook event on the new repo (step 4 above).

Steps 1 and 3 land in a reviewed PR; a row whose script or service they do
not cover is logged and never deployed.
