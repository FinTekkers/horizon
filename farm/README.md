# farm/ — the Horizon agent farm

Python plumbing that runs the real agents. See `PLAN.md` for the full design;
the short version: the Node server (`server/`) stays the only sequencer, and
farmd executes exactly one step when asked.

## Running (local dev)

```
./farm/run.sh fg         # creates farm/.venv (python3.13) on first run,
                         # then runs farmd in the foreground on :4100
FARM_URL=http://localhost:4100 npm run dev   # in server/ — enables real agents
```

With `FARM_URL` unset the server uses the built-in mock agents (demo mode).

## What runs where

- farmd (FastAPI, port 4100) — in prod the `horizon-farm` systemd service
  (HZ-714; logs: `journalctl -fu horizon-farm`), by hand `./farm/run.sh fg`.
  A `farm-daemon` tmux session is the legacy layout (`./farm/run.sh` with no
  argument), kept only until the new unit is installed
- `farm-run-<item>-s<step>-a<attempt>` tmux sessions — one per step, PM
  steps included (HZ-212), each logging to `~/.horizon-farm/logs/<session>.log`
- `farm-concierge-_shared` tmux session — the one WhatsApp concierge for
  every enabled project (HZ-209; only with `FARM_WA_ENABLED=1`; see below)
- `~/.horizon-farm/` — task queue, state, logs, workspaces

## Current scope (phases 1–3)

- **PM steps** (`farm/step_agent.py` with the PM logic in `farm/pm_steps.py`,
  one tmux session per step, one at a time, never resumed — HZ-212, HZ-371):
  steps 0, 1, 2 and 9. Their only memory of other items is the
  project-context block in the prompt (HZ-204).
- **Ephemeral agents** (one tmux session per step, max `FARM_MAX_EPHEMERAL`
  concurrent — code default 4, set explicitly on this host in
  `/etc/horizon/farm.env`; the number of check suites they may run at once is
  capped separately by `FARM_MAX_CONCURRENT_CHECKS`): Ensemble options (4),
  impl plan (6), architecture review (7),
  QA test plan (8) — planners read the repo workspace and produce markdown
  artifacts (stored on the step_run, posted to the issue) — and the
  **implement step (10)**: the Eng agent edits real code in the workspace on
  branch `horizon/<item-id>`; the *script* commits and pushes, the Node
  server opens the PR. Tool access is allowlisted per role (planners
  read-only; implement gets edit+bash inside the workspace).
- **Deploy (12)** deliberately stays script-driven on the Node side
  (release → workflow), no model in the loop.

Farm start/stop is wired to project switching; a watchdog revives dead agent
sessions; queued work survives on disk.

## Config (env)

| Var | Default | |
|---|---|---|
| `FARM_PORT` | 4100 | farmd port |
| `HORIZON_URL` | http://localhost:3001 | Node server for result callbacks |
| `FARM_SHARED_SECRET` | dev-secret | must match the Node server's value. **farmd only** (HZ-140): `tmux_mgr.py` refuses to forward it into any agent session, and unsets it in the session's own command, so a step/PM/concierge agent can't read it out of its environment |
| `FARM_HOME` | ~/.horizon-farm | queue/state/logs/workspaces |
| `FARM_CLAUDE_BIN` | claude | override with tests/fake_claude in tests |
| `FARM_MODEL_OVERRIDE` | (unset) | **emergency only** (HZ-192): a model id declared in `domain/providers.json` that replaces the model of EVERY call on the provider that declares it — PM, steps, conflict resolution and the concierge — over the owner's per-step choice too (HZ-398). A Claude id never reaches Muse, nor the reverse. An id the catalogue does not declare fails each call rather than reaching the CLI |
| `FARM_STEP_TIMEOUT_S` | 900 | per-claude-invocation timeout |
| `FARM_CHECK_CMD` | (auto-detect) | guardrail check command run before push (via `sh -c`) |
| `FARM_CHECK_TIMEOUT_S` | 600 | how long the checks may **run**. Never includes time spent queueing for a capacity slot — see below |
| `FARM_CHECK_TERM_GRACE_S` | 5 | seconds a timed-out check's process group gets between `SIGTERM` and `SIGKILL`, so runners can flush their reports. Taken out of the time limit (at most 10% of it), never added; `0` kills at once |
| `FARM_MAX_EPHEMERAL` | 4 | how many ephemeral agent steps run at once. The code default is deliberately conservative; the value this host runs is set in `/etc/horizon/farm.env` (`infra/host/DEPLOY.md`). Never forwarded into an agent session |
| `FARM_MAX_CONCURRENT_CHECKS` | 2 | how many check suites may run at once, independently of the agent cap. `<=0` disables the limiter entirely (the rollback lever) |
| `FARM_CHECK_SLOT_WAIT_MAX_S` | 1200 | how long a run waits for a capacity slot before proceeding **without** one, loudly. `<=0` waits forever |
| `FARM_CHECK_METRICS_PHASE` | (unlabelled) | tags check-metric records with a measurement-window name, e.g. `cap6-limit2` |
| `FARM_DEP_CACHE` | 1 | per-repo dependency cache for the install check (HZ-249). `0` turns it off with no cache I/O at all — exactly the old install path |
| `FARM_DEP_CACHE_MAX_ENTRIES` | 3 | cache entries kept per repo (one per lockfile/toolchain key), least recently used pruned first |
| `FARM_DEP_CACHE_MAX_GB` | 5 | cache size cap per repo; also the largest tree that is ever saved |
| `FARM_DEP_CACHE_MIN_FREE_GB` | 3 | a new entry is not written if it would leave less free disk than this |
| `FARM_AGENT_DRAIN_LIMIT_S` | 600 | how long farmd waits for the project agent's in-flight turn after a deploy changed its code (HZ-1056, below). Past it farmd stops the agent, fails that turn and relaunches; `0` relaunches at once (the rollback lever) |

No env var selects a model. Every agent's default model, and any per-step or
per-persona override, is declared in `domain/personas.json`'s `models` block
(HZ-192); `run_agent()` resolves it per call. HZ-398: the owner may pick a
model per step, per item or as a project default, from the models
`domain/providers.json` declares; Muse's default is pinned there too. Edit `/etc/horizon/farm.env` on
the host for `FARM_MODEL_OVERRIDE`.

Node side: `FARM_URL`, `FARM_SHARED_SECRET`, `FARM_STEP_INDEXES` (default
`0,1,2`). Two independent watchdogs (HZ-57): `FARM_QUEUE_TIMEOUT_MS` (default
10 min) bounds how long a step may sit queued before the farm claims it;
`FARM_STEP_TIMEOUT_MS` (default 20 min, floored at 50 min for the implement
step) only starts once farmd confirms a launch via `POST
.../steps/:runId/started`.

## WhatsApp concierge (HZ-7, item creation & gate approval in HZ-15)

Chat with the farm from WhatsApp: create work items, reprioritize them,
leave feedback (also mirrored as a GitHub issue comment), approve gates, and
ask questions about items and their plan/review artifacts.

- `[New Item] <title>` starts a short wizard (outcome, success metric,
  guardrails, priority, then create/edit/cancel) that ends with a link to
  the item in the web UI and, once GitHub is connected, its issue link.
- Gate approval is also a **native poll** (HZ-142): every gate notification
  carries ✅ Approve / ↩️ Send back, and a tap is resolved by the Node server
  with no model anywhere on the path — the concierge process is not involved
  at all. The numbered-reply flow below is unchanged and still works; whichever
  decides the gate first wins, and the other is refused because the cursor has
  moved. See `infra/host/DEPLOY.md` §2d.
- Gate approval is WhatsApp's numbered-reply proxy for a radio button: when
  the concierge lists items AWAITING HUMAN APPROVAL it also offers a
  numbered choice, and a bare `1`-`9` reply approves that gate — resolved
  deterministically by the script, never by the model. Rejecting, merging,
  and deploying directly still require the human gate key in the UI.
- Both flows are deterministic state machines (`farm/wizard.py`), not model
  turns — a message is claimed (persisted) before its item is created or its
  gate approved, the same at-most-once discipline as the plain
  feedback/priority actions below, and state is keyed per `(chat, sender)`
  pair so two people in one group chat can never read or advance each
  other's wizard or approval choice.
- `autopilot off <project>` (HZ-274) is the Autopilot kill switch, handled by
  `farm/autopilot_command.py` with no model call. The server accepts it only
  from **the owner — the first `WA_APPROVER_JIDS` entry** — and records
  `Owner via WhatsApp` on the audit row; any other approver gets "Refused…".
  `autopilot on|shadow <project>` is always refused: Admin and the PIN only.
  The owner is also pinged once per gate arrival when the caretaker needs a
  human (a `needs_human` row in `caretaker_ping`; `WA_NOTIFY_ENABLED=0` stops
  it).
- Everything else the model can do is capped by a two-entry action
  whitelist (`set_priority`, `feedback`) the concierge script enforces
  before anything touches the farm.

Setup (Option A — the local [whatsapp-mcp](https://github.com/lharries/whatsapp-mcp)
bridge; **pin the bridge commit you paired with** — its SQLite schema is
unversioned, and `BridgeTransport` fails loudly with `SchemaMismatch` if it
drifts):

**Since HZ-142 the bridge is a FORK.** Gate approval from a WhatsApp poll
needs `POST /api/send-poll` and a vote forwarder, neither of which upstream
has. The patch lives in this repo at `infra/whatsapp-bridge/` — stdlib-only
Go, tested by `npm test`, with the four additions to the fork's `main.go`
written out in its README. Record **two** commits when you re-pin: the
upstream one you forked from, and the fork's own. Upstream pin verified
against: `lharries/whatsapp-mcp@7d6a06d`, `whatsmeow
v0.0.0-20260730092514-662ad1dc6900` (see `infra/whatsapp-bridge/PROBE.md`).

Running the unforked bridge is a supported, degraded state: every poll fails
with a 404 and is retried, every text notification still arrives, and the
free-text approval below still works. Set `WA_POLL_ENABLED=0` on the server
to stop attaching polls entirely.

1. Run the bridge's `whatsapp-bridge` Go process and pair via QR.
2. Set the env (all read by farmd/the concierge at launch):

| Var | Default | |
|---|---|---|
| `FARM_WA_ENABLED` | 0 | master switch; concierge launches only when `1` |
| `FARM_WA_ALLOWED_JIDS` | (empty = **deny all**) | comma-separated allowed sender numbers, e.g. `15550001111` |
| `FARM_WA_GROUP_JIDS` | (empty = no groups) | comma-separated group jids (`...@g.us`) the concierge serves; group messages need the group listed here AND an allowlisted sender |
| `WA_DB_PATH` | (required) | the bridge's `store/messages.db` |
| `WA_BRIDGE_URL` | http://localhost:8080 | the bridge's REST endpoint |
| `FARM_WA_POLL_S` | 5 | WhatsApp poll interval only; the web project agent reads Agent-screen turns every 0.5 s (HZ-1062) |
| `FARM_PROJECT_AGENT_CAP` | 3 | most model calls the farm's agents run at once, WhatsApp concierge plus web project agent; one lane per project runs one turn at a time. `1` serialises every call |
| `FARM_WA_TRANSPORT` | mcp_bridge | `cloud_api` arrives with the Option B cutover |
| `FARM_UI_URL` | http://localhost:5173 | web UI base, for deep links texted back on item creation |
| `FARM_WA_SENDER_NAMES` | `{}` | JSON jid->name map, e.g. `{"15551112222":"David"}` — every wizard/approval reply names whose turn it is |
| `FARM_WA_WIZARD_TTL_S` | 1800 | item-wizard conversation expiry (seconds) |
| `FARM_WA_CHOICE_TTL_S` | 600 | offered gate-approval choice expiry (seconds) |
| `WA_APPROVAL_SECRET` | (empty = **approvals refuse**) | HZ-140: the only credential that can approve a gate. Must match the Node server's value. Reaches the `farm-concierge-*` session only — never a step or PM agent |

Gate approval is also gated **server-side** by `WA_APPROVER_JIDS` (set in the
Node server's env, not here): a sender the server doesn't recognise gets a
403 and the gate is untouched, whatever the farm sent. `FARM_WA_ALLOWED_JIDS`
above stays as the farm's own first pass — defence in depth, with the server
list as the authority.

Symptoms when the two are out of step: a sender missing from
`FARM_WA_ALLOWED_JIDS` is dropped **silently** (log line only, no reply); a
sender missing from `WA_APPROVER_JIDS` gets a visible "isn't on Horizon's
approver list" reply.

To check no live agent session is holding a credential it was **not granted**:

```
farm/.venv/bin/python -m farm.tools.check_session_env
```

It prints variable names only, never values, and exits non-zero on a find.
A session started *before* this change keeps the environment it was launched
with, so restart farmd (which tears its sessions down) after upgrading.

Read its output precisely. `LEAK` is a finding and sets the exit status.
`GRANT` is not: the concierge session legitimately holds `WA_APPROVAL_SECRET`,
and the tool prints that on its own line rather than passing over it, so
"clean" is never mistaken for "nothing running here can approve a gate."
Something running here can — that is what the concierge *is*.

**What HZ-140 closes, and what it doesn't.** A step or PM agent no longer
holds any credential that can approve a gate: not in its own environment, not
inherited from the tmux server, and `FARM_SHARED_SECRET` is no longer
accepted by the approval route at all.

The concierge is the one session granted `WA_APPROVAL_SECRET`, and it runs a
model over WhatsApp text a stranger can write, so the model itself is kept
away from the credential on both spawn paths:

- `concierge_agent.main()` calls `credentials.drop_from_process_environ()`
  before any model runs, so the `claude` process it spawns starts from an
  environment that never held the name. This is the leg that matters, because
  the default SDK runner builds its child env as `{**os.environ, **options.env}`
  — `options.env` can override a name but cannot remove one.
- Both providers pass an explicit `env=` (`credentials.without_gate_credentials()`)
  to `subprocess.run`, covering the `FARM_RUNNER=subprocess` rollback lever and
  every step and PM agent as well.

What remains open, stated rather than implied closed: every farm session runs
as the **same OS user**, so an agent with `Bash` can still read
`/proc/<concierge_pid>/environ` or `ps` the concierge's argv, and the
concierge's own model subprocess can read its parent's. Inheritance is closed;
read-out is not. Closing read-out needs a separate uid for farmd + the
concierge, which is host configuration rather than code here, and is
deliberately out of this item's scope. The server-side `WA_APPROVER_JIDS`
check is the part that holds regardless: a forged call still has to come from
an allowlisted number.

3. Restart farmd (`sudo systemctl restart horizon-farm` in prod,
   `./farm/run.sh fg` by hand); the concierge appears as
   `farm-concierge-_shared` and its log lands in
   `~/.horizon-farm/logs/concierge-_shared.log`. One session serves every
   enabled project (HZ-209): a message naming an item key (`HZ-12`, `US-12`)
   or a project name is answered from that project only, and one naming
   neither, with two or more projects enabled, gets "which project?" back.
   farmd retires any older per-project `farm-concierge-<slug>` session, and
   the shared concierge copies that slug's cursor and pending state once.

Messages from senders not on the allowlist are consumed silently (no reply
that would confirm the bot exists). Side effects are at-most-once: each
message id is claimed (persisted) before its actions execute, so crashes or
failed sends never duplicate a GitHub comment. Note that feedback on an item
whose step is running supersedes and re-runs that step — the concierge warns
you in its reply when that happens.

End-to-end check against the real bridge (CI runs the FakeTransport round
trip instead; this one needs your phone):

```
FARM_WA_E2E=1 FARM_WA_ALLOWED_JIDS=<your number> \
WA_DB_PATH=~/Dev/whatsapp-mcp/whatsapp-bridge/store/messages.db \
FARM_CLAUDE_BIN=$(which claude) \
farm/.venv/bin/python -m pytest farm/tests/test_e2e_whatsapp.py -s
```

**Cutover to the official Cloud API (Option B):** implement
`farm/whatsapp/cloud_api.py` against the `Transport` protocol, make it pass
the contract suite in `tests/test_whatsapp_transport.py`, and set
`FARM_WA_TRANSPORT=cloud_api`. The concierge loop, role prompt, action
executor and every test above the transport carry over unchanged.

### Deploys relaunch the agent (HZ-1056)

Every deploy restarts farmd, but `KillMode=process` leaves the agents' tmux
sessions running on the code they loaded: the web project agent
(`farm-agent-_shared`) and, with WhatsApp on, the WhatsApp concierge
(`farm-concierge-_shared`). Each follows the same rule. At start-up it writes
`$FARM_HOME/state/agent-code/<key>-version.json` (`agent` or `concierge`) —
its pid, the commit it started on, and the sha256 of every repo module it
imported — and farmd compares those hashes with the checkout when it boots:

- **Unchanged:** the process keeps its pid. Farm health shows it on the
  deployed commit (`commit` is the deployed one; `started_commit` stays).
  The web agent also records its `FARM_AGENT_SECRET` hashed (never the
  value); farmd keeps accepting that older boot's credential from it until
  it is relaunched, so it can still propose change sets.
- **Changed:** farmd writes `state/agent-code/<key>-drain` naming its pid.
  It finishes its current turn, claims no new WhatsApp message or
  Agent-screen turn, and exits; farmd relaunches it at once. Turns queued
  meanwhile stay pending and run on the new code.
- **Past `FARM_AGENT_DRAIN_LIMIT_S`:** farmd kills that session's process
  tree (its model call too) and only that session, fails the turns that
  process had claimed, and relaunches. A failed turn never runs again. A
  WhatsApp message being handled at that moment gets no reply (it is
  already claimed); farmd logs the stop.

The two 600 s limits overlap: an Agent-screen turn already reads failed to
the owner once `PENDING_LIMIT_S` (600 s from when it was queued) passes, so
a turn that runs into the drain limit has usually shown as failed already.

**First deploy of HZ-1056:** the agents running then predate it — no
version record, and they never read a drain file — so farmd waits out the
whole limit once and then stops them. Ship it in a quiet period with
`FARM_AGENT_DRAIN_LIMIT_S=60` in `/etc/horizon/farm.env` for that deploy.

## Guardrail checks (implement step)

After the Eng agent finishes editing and **before** anything is committed or
pushed, the script runs the target repo's own checks — `FARM_CHECK_CMD` if
set, otherwise auto-detected (`npm test`/`npm run lint` from a root
package.json, pytest from pytest.ini/pyproject/tests). A failing check fails
the run (item pauses with the output tail); agent claims of green tests
don't count.

Detection is root-level only, so this repo carries a root `pytest.ini`
(→ `farm/tests`) and a root `package.json` whose `test` script fans out to
the `server` and `ui` suites — that wiring is what makes the guardrail gate
actually run all three. No linters are configured anywhere in the repo yet,
so the "linters must pass" guardrail is currently vacuous.

### Dependency cache (HZ-249)

The install command (the Admin `install` slot, or the auto-detected
`npm install`) is the only check the cache wraps. Before it runs in a
workspace with no `node_modules`, `farm/dep_cache.py` looks up
`$FARM_HOME/dep-cache/<owner>__<repo>/<key>/` — the key hashes the lockfile,
`package.json`, the package manager and its version, `node --version`,
OS/arch and the install command — and on a hit extracts a **private copy** of
the saved tree into the workspace. The install command then runs unchanged;
on a matching tree it has nothing to fetch. On a miss, the freshly installed
tree is tarred into the cache straight after the install (before tests can
write into it) and the repo's cache is pruned to its caps.

- Each check-metrics record carries `install` (`cache` = hit / miss / corrupt
  / present / off / error, `duration_s`, `restore_s`, `save_s`,
  `lockfile_drift`, `cache_repo_bytes`), and each run logs one
  `checks: dep-cache <repo> …; repo cache <size> (<n> entries)` line.
  `python -m farm.tools.report_check_metrics` prints each repo's hits, misses,
  median install time and cache size.
- A missing, corrupt or unreadable entry, or any cache error, falls back to a
  full install. If the install rewrites the lockfile, that tree is not cached.
- A restored tree is a real copy on this host's ext4 (no reflinks): each
  workspace's `node_modules` costs its full size on top of the cache entry.
- To wipe it: `rm -rf ~/.horizon-farm/dep-cache` (or one repo's directory)
  while no check is running. To turn it off: `FARM_DEP_CACHE=0` in
  `/etc/horizon/farm.env`, then restart farmd.

### How many check suites run at once (HZ-144)

An agent step is cheap while it waits on the model API and expensive only
here: `npm test`, pytest, a Vite build and Playwright driving Chromium are
the one genuinely CPU-bound part of a step. So the agent cap and the check
cap are tuned **separately** — `FARM_MAX_EPHEMERAL` for queue throughput,
`FARM_MAX_CONCURRENT_CHECKS` for CPU headroom. Raising the first without the
second is the failure this exists to prevent: on 30 Sept 2026, six
unthrottled agents on this 2-vCPU host drove the load to ~8 and the
Playwright suite failed its own 85s `globalTimeout`.

`farm/check_slots.py` implements the limit as `flock` on
`$FARM_HOME/locks/checks/slot-N`. A filesystem lock, not a Python one: every
step is its own OS process in its own tmux session, so nothing in-process
could cap them. Three properties are worth knowing:

- **Queueing for a slot never counts against `FARM_CHECK_TIMEOUT_S`.** The
  slot is taken before any command starts, so the 600s budget always covers
  running the checks, never waiting for a turn.
- **A killed agent cannot wedge a slot.** The kernel drops an `flock` when
  the holder dies; nothing needs reaping.
- **Nested acquisition is a no-op.** The repo the farm checks is Horizon,
  whose own suite calls `run_checks()`. `farm/checks.py` marks the check
  subprocess with `FARM_IN_CHECKS=1`, and an inner call sees it and passes
  straight through instead of waiting for a slot its own parent holds.

Past `FARM_CHECK_SLOT_WAIT_MAX_S` a run proceeds *without* a slot and logs a
warning. Fail-open on purpose: checks run before commit/push, so failing
would discard a whole attempt's work, and an unbounded wait can outlive the
server's step watchdog and resurface as a mystery `never_picked_up`. A
repeated warning there means the farm is over its check capacity — a number
to report, not a timeout to raise.

That escape hatch is only safe while it stays rare, since past it the cap
genuinely stops applying. So the 1200s default is derived, not round: above
the worst *legitimate* queue (the 6th arrival at cap 6 / limit 2 waits two
waves of a measured p95 suite ≈ 906s) and below the implement step's 50-minute
watchdog once the agent's own budget and the check budget are subtracted. The
derivation lives next to `DEFAULT_WAIT_CEILING_S` in `farm/check_slots.py` and
is enforced by two tests. The reporter has an `Unthrottled` column so a run
that took that path shows up as a number rather than a line in a session log.

**Capacity slots (HZ-592).** Logs, failure messages, the item page and Farm
health call these slots **capacity slots**: the limit protects the box's
capacity, not checks as such. Config, API and lock names keep their old
"check" names, so nothing breaks: `FARM_MAX_CONCURRENT_CHECKS`,
`FARM_CHECK_SLOT_WAIT_MAX_S`, `/farm/status`'s `checks` block, the
`HORIZON_EVENT {"check_slot": …}` events and `$FARM_HOME/locks/checks/slot-N`.
Every wait names what the slot is for, from its caller
(`WAIT_PURPOSES` in `farm/check_slots.py`):

| Caller | Message |
| --- | --- |
| `step_agent` (build-step checks) | waiting for a capacity slot to run checks |
| `premerge` (Accept) | waiting for a capacity slot to run pre-merge checks (main + PR) |
| `conflict_resolver` | waiting for a capacity slot to re-check after rebasing |
| `screenshots` | waiting for a capacity slot to capture screenshots |
| `validate` (Validate project) | waiting for a capacity slot to run checks on main |
| `base_check` (HZ-590) | waiting for a capacity slot to re-run the failing tests, or the failing slot command, on main |

A new caller adds its purpose there; a test fails any `caller=` under
`farm/` that has none. `/farm/status` gives each slot waiter its message as
`checks.waiting[].reason`.

`GET /farm/status` reports both limits (`agents`, `checks`) including who is
currently queued for a slot, and (HZ-574, `checks.holders`) who holds each
slot: item, run, caller, the slot label it is running (never the command
line) and when it took the slot. Holder records live in
`$FARM_HOME/locks/checks/holders/`; one whose pid is dead is pruned on read.

### Measuring it

Every check run appends one JSONL record to
`$FARM_HOME/logs/check-metrics.jsonl` (`farm/check_metrics.py`): slot wait,
per-command duration, host-wide `MemAvailable` low-water mark, load average
at both ends, and a classified outcome (`pass`, `timeout`, `oom`,
`contention`, `leakage`, `other`). Read it back with:

```
farm/.venv/bin/python -m farm.tools.report_check_metrics [--markdown]
```

The pre-limiter baseline is recoverable without waiting for it: every run
before this existed still timestamped its check commands into its session log,
so `farm/tools/backfill_check_metrics.py` reconstructs those records and feeds
them to the same reporter.

```
farm/.venv/bin/python -m farm.tools.backfill_check_metrics --last 40 -o /tmp/base.jsonl
farm/.venv/bin/python -m farm.tools.report_check_metrics --path /tmp/base.jsonl
```

See `docs/hz-144-check-concurrency-measurement.md` for the measurement
protocol and the recorded numbers.

### Capacity settings never reach the checked repo's tests

`FARM_MAX_EPHEMERAL` is stripped at the tmux seam (`farm/tmux_mgr.py`'s
`AGENT_NEVER_NEEDS`, enforced with `env -u`), and both it and
`FARM_MAX_CONCURRENT_CHECKS` are stripped at the check subprocess
(`farm/checks.py`'s `_check_env()`). The reason is specific: the repo under
check is Horizon, whose suite asserts these defaults, so on 30 Sept 2026
`FARM_MAX_EPHEMERAL=6` in `farm.env` failed every implement run's pytest on
`assert farmd.MAX_EPHEMERAL == 4`. The asymmetry is deliberate —
`FARM_MAX_CONCURRENT_CHECKS` must survive *into* the agent session, because
`run_checks()` runs there and reads it; it is scrubbed one layer deeper
instead. Both denylists are explicit names, never "drop every `FARM_*`":
the inner suite needs `FARM_HOME` and `FARM_CLAUDE_BIN` to work at all.

## Pre-merge check (Accept the code, HZ-183)

A PR green against the main it branched from can still turn main red once it
lands next to another PR. So approving **Accept the code** first runs the same
checks on a test-merge: the server (`server/src/premerge.js`) reads the PR head
and the base branch tip from GitHub, then runs
`python -m farm.premerge <repo> <item> <head-sha> --base <base-sha>`
(`farm/premerge.py`). That makes a scratch worktree off the repo hub at
`~/.horizon-farm/workspaces/<owner>__<repo>__premerge/<item>/` — never
`/opt/horizon` or the running checkout — merges the head into the base there,
runs `run_checks()`, and always reaps the worktree. Every removal re-checks
that the path is `<repo>__premerge/<item>`, so cleanup can never touch an item
worktree under `<repo>__items/`. The PR's own suites run with `FARM_HOME` set
to a throwaway directory made for that run, never the farm's.

- **Green:** the server re-reads the base tip; if it moved, the merge is
  blocked and the human clicks Accept again. Otherwise it merges with the
  tested head as `sha`, so GitHub refuses if the head moved too. The merge is
  a squash, so the tested merge commit itself is never pushed: the head pin
  and the base re-check together are what make the squash the tested tree.
- **Anything else** — a red check, a conflict, a timeout, no checks detected,
  no hub, a crash — leaves the gate open and the PR unmerged, and the item's
  activity names the failing check and the last 40 lines of its output.
- `PREMERGE_CHECK_TIMEOUT_MS` (server env, default 20 minutes) bounds the
  run's time after it gets a capacity slot (HZ-598): time queued for a slot or
  for memory does not count. A queued run is still bounded (HZ-585): by
  `PREMERGE_QUEUE_TIMEOUT_MS` (server env, default 60 minutes, counted from
  the click). It never runs without a slot: past that wait it ends
  `slot_wait_expired` with nothing run. The server and the farm must
  share `FARM_HOME` (both default to `~/.horizon-farm` for the `ubuntu` user).

Measure it on an idle host with
`HORIZON_PREMERGE_LIVE=1 python3 -m pytest -s farm/tests/test_premerge_live.py`.
It clones the repo into a throwaway `FARM_HOME` under pytest's `tmp_path` and
never touches `~/.horizon-farm`.

## The `sl` backend (HO-876)

`farm/vcs/sl.py` checks out, submits, tracks and lands an item for a project
on Sapling and Phabricator. It spawns `sl`, `eden` and `jf` only: never `git`
or `gh`, and `workspaces.ensure()` is never the way in.

- **Ambient auth only.** No token is taken, stored or put in a URL. Each spawn
  gets the farm's environment minus every `*TOKEN*`, `*SECRET*` and
  `*PASSWORD*` variable. A clone source with `user:secret@` is refused. After
  checkout, `.sl/config`, `.hg/hgrc` and `sl paths` are scanned, and a
  checkout holding a credential is removed.
- **Checkouts** live at `$FARM_HOME/sl/<repo>/items/<item>`, outside
  `WORKSPACES_DIR`, so the git worktree sweep never sees them. `eden clone`
  is used when `eden` is on `PATH` and `FARM_SL_USE_EDEN` is not `0`;
  otherwise `sl clone`. Nothing sweeps them yet: `sl.reap()` removes one.
- **One diff per item.** The item is one draft commit. `jf submit` writes its
  `Differential Revision: D<n>` line, and a resubmit amends the same commit,
  so `jf` updates the same diff. That line is the only record of the diff
  number. No line the farm writes is a `Reviewed By` line.
- **Routes** (loopback only, farm running, `"backend": "sl"`, under the item's
  `sl:` lock): `POST /vcs/submit`, `POST /vcs/review-status` and
  `POST /vcs/land`. Nothing in the server calls them yet.
- **Land order.** `sl pull`. If the diff is already on `remote/master`, return
  that commit and push nothing. If it is not Accepted, answer 409
  `not_accepted` and push nothing. Then `jf sync`, strip any `Reviewed By`
  line it added, rebase onto `remote/master` and run the repo's checks, then
  `sl push -r . --to master`. All of it runs in the item's own checkout,
  because the post-sync commit exists only there.
- **Checks on `sl`** run with `branch_gate=False`, no per-test or flake
  recording and no dependency cache, because each of those runs `git` in the
  workspace. The HZ-349/HZ-406 branch run of changed `scripts/checks/` files
  does not happen for `sl` items.
- **Host prerequisites:** `sl`, `jf` and (optionally) `eden` on `PATH`, plus
  Tasks/Phabricator access for the farm user. Without them, only the mocked
  tests run. `/vcs/land`'s `timeout_s` (default 1800) bounds the checks only.
  The pull, rebase and push have their own timeouts (900 s each).

## The `asks` field (HZ-728)

A step that finds follow-up or prerequisite work returns it as data, not as
prose telling the human to file something. Its reply may carry a top-level
`asks` list next to `artifact_md`. Each ask is a complete draft item:

```json
{"kind": "blocking", "title": "…", "repo": "owner/name", "outcome": "…",
 "metric": "1. …\n2. …\n3. …", "guardrails": "1. …",
 "why": "Architecture review: 'the quoted artifact line'"}
```

- `kind` is `blocking` or `soft`. `metric` has 3–5 non-blank lines. `why` is
  one line naming the step by its name, never by number.
- `repo` must be connected to the item's project.
- Ask text may become a public issue body later: plan text only. An ask
  carrying a host path or a token is refused.
- The farm passes `asks` through untouched (`step_agent._reply_asks`) on every
  reply path: the generic agent steps (Architecture review, Assess, Impact
  review, …), both passes of the automated review (code pass first) and the PM
  steps (`pm_steps.finish`). Anything but a list is dropped.
- The server validates each ask (`server/src/asks.js`) and stores the valid
  ones in the `ask` table, linked to the item and the step run. A refused ask
  never fails the run: the artifact gains a `## Asks` section naming the field
  that failed, and the item gets one event per refusal.
- A PM `split` is unchanged and still filed at its gate. The server also
  records it as an ask of kind `split`. Never repeat a split in `asks`.
- A re-run of the same step supersedes that step's earlier open asks.
- Nothing is filed and no gate changes: the item page lists the open asks,
  read-only. Design: ADR 0001, `docs/adr/0001-agent-asks.md`.

## Tests

Create the venv first — `run.sh` builds it with Python 3.13 unless
`FARM_PYTHON` names another interpreter — then install the dev
dependencies into it and run the suite with its interpreter, never
the system `python3`:

```
./farm/run.sh prepare                        # if python3.13 is unavailable, prefix with FARM_PYTHON=python3
farm/.venv/bin/pip install -r farm/requirements-dev.txt
farm/.venv/bin/python -m pytest farm/tests  # from the repo root
```

The suite drives the real step-agent code against `tests/fake_claude` (an
instant, deterministic stand-in for the CLI) — including a full implement-step
run that pushes a branch to a local bare "origin". Server-side tests:
`npm test` in `server/`.

## Failure semantics

Agent/step failure → step_run closed (`FAILED: …` in output), item paused
with an explanatory event; resume the item to retry. Farm unreachable at
dispatch → same. Farm down at boot → farm status `error` in the UI snapshot;
agents don't run until it's back (`sudo systemctl restart horizon-farm`, or
`./farm/run.sh fg` by hand).
