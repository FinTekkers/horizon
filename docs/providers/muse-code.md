# Meta Muse Code — verified interface notes for HZ-81

Everything below was **run on the Horizon host** against Muse Code
`1.3.0 (1.3.0-R3401.1)` and observed, not taken from documentation. Where a
claim is unverified it says so explicitly.

This exists because HZ-81's options artifact recorded a blocking finding —
*"Meta Muse Code's real interface could not be verified… treat Muse as out of
scope until someone confirms its actual CLI/API"*. This is that confirmation.

## Install and location

```
curl -fsSL https://dev.meta.ai/install.sh | bash
```

Inspected before running. The installer uses **no `sudo`**, installs to
`$HOME/.local/bin`, fetches the launcher from `https://api.meta.ai/muse-launcher.sh`,
and **verifies a SHA256** against the response's `x-content-sha256` header,
aborting on mismatch. `dev.meta.ai` resolves to `star.c10r.facebook.com`.

On this host:

| Path | |
| --- | --- |
| `~/.local/bin/muse` | bash wrapper (symlink-safe: `resolve_self()` loops on `readlink`) |
| `~/.local/bin/muse-bin-1.3.0-R3401.1` | 281 MB binary |
| `/usr/local/bin/muse` | symlink → the wrapper |
| `~/.config/muse/auth.json` | credential written by `muse login` |

**The symlink is load-bearing.** The farm's PATH is
`/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/snap/bin` — it does *not*
include `~/.local/bin`. And `tmux_mgr._farm_env_prefix()` only forwards
`FARM_*`, `WA_*`, `CLAUDE_*` and `HORIZON_URL` into agent sessions, never
`PATH`. Verified `muse` resolves both under the bare farm PATH and from a
fresh tmux session.

## What run_claude needs, and where it comes from

`run_claude()` returns `{"result": <final text>, "session_id": <id>}`.

```bash
muse exec --json '<prompt>'
```

emits **JSONL events on stdout**. The last event carries both halves:

```json
{"payload_type": "run.terminal.completed",
 "payload": {"terminal": "completed", "text": "horizon",
             "command_id": "e93cb8d2-f310-48f0-b698-539a49af55d5"}}
```

- `payload.text` → `result`
- `run.output.delta` events stream the same text incrementally, which
  preserves the live tmux-pane streaming the UI tails today
- observed event sequence: `runtime.command.accepted` → `session.run.linked`
  → `run.model.configured` → `turn.input.user` → `run.lifecycle.started` →
  `task.lifecycle.*` → `run.output.delta` → `run.terminal.completed`

Every event carries `sequence`, `payload_type`, `schema_version` and
`recorded_at`. `muse schema` exports the wire schema as JSON Schema or
TypeScript — prefer generating against that over hand-parsing.

## Session continuity — VERIFIED

`muse resume` is the *interactive* path (picker, or `--last`, or a session
UUID). It is **not** what the farm should use.

Headless continuity is `exec --session-id <UUID>`, and it genuinely carries
context. Verified with two separate processes sharing one id:

```
muse exec --json --session-id $SID 'Remember this number: 4721. Reply with just OK.'
  -> 'OK'
muse exec --json --session-id $SID 'What number did I ask you to remember?'
  -> '4721'
```

This is what `pm_agent.py` and `concierge_agent.py` need. Note the id is
**caller-supplied** — unlike Claude, where a session id is returned and then
echoed back. The farm can generate and own it.

Do not use `command_id` as the session handle: it identifies one run, and
`resume` expects a session UUID or name.

## Cost guardrail — the research was WRONG

There is **no `muse account status` command**. There is no `account`
subcommand at all. HZ-81's plan intended to build the subscription check
around it; that command does not exist.

What exists:

| | |
| --- | --- |
| `muse login` | browser OAuth → subscription; writes `~/.config/muse/auth.json` |
| `muse auth set --api-key-stdin` | stores a **metered** provider API key (read from stdin, never argv) |
| `muse exec --api-key-stdin` | metered key for one run |

So the `assert_subscription_auth()` analogue is **not** "run a status
command". It is: *assert the credential came from `login`, and that no
API-key path is in play*. Structurally the same guarantee as the Anthropic
check, established differently.

**Unverified:** nothing observed reports the subscription tier, remaining
budget, or the concurrent-subagent limit. The claim that
`muse-code account status` prints those does not hold for this CLI. The
concurrent-subagent limit therefore cannot be read at runtime and cannot be
reconciled with `FARM_MAX_EPHEMERAL` (code default 4; the deployed value on
this host is in `/etc/horizon/farm.env` — see `infra/host/DEPLOY.md`) without
vendor docs or empirical testing.

## Flags that matter for the farm

| Flag | Why it matters |
| --- | --- |
| `--json` | machine-readable JSONL; required |
| `--session-id <UUID>` | headless continuity (above) |
| `--output-schema <FILE>` | **shapes the final answer to a JSON schema** (meta provider only) |
| `--max-model-steps <N>` | the `max_turns` analogue |
| `--model <ID>` | per-invocation model selection |
| `--contributor-mode on\|off` | overrides the machine's Muse contributor setting for this run |
| `--reasoning-effort` | `none…ultra`, default `high` |
| `--prompt-file <PATH>` | avoids argv length limits on long prompts |
| `--approval-mode untrusted\|on-request\|never` | default `on-request` — **interactive**; headless runs need `never` |
| `--user-input-auto-resolve` | auto-cancels prompts that would otherwise block a headless run |
| `--disable-sandbox`, `--sandbox-network` | sandbox is **ON** by default; network defaults to `proxy-only` |
| `--trust-workspace` / `--yolo` | workspace trust (see below) |
| `-w, --worktree off\|create\|existing` | Muse can manage its own git worktree |
| `--no-session-log` | suppress on-disk session event logs |

**Contributor mode follows the chosen model (HZ-1135).** Contributor mode lets
Meta train on prompts and replies. With it on in the machine's own Muse
settings, a run on `muse-spark-1.3` actually ran `muse-spark-1.3-contributor`
(seen in the CLI's event log). So the farm always passes the flag: `on` only
for a model id ending in `-contributor`, `off` otherwise — including when no
model is picked. The farm never edits the machine's Muse settings. Muse's
default model (`defaultModel` in `domain/providers.json`, which ask reviews
also run on) is `muse-spark-1.3`, so default runs are not contributor runs.

Two of these are worth more than a table row.

**`--output-schema` may remove a whole class of bug.** Horizon's agents are
asked in prose to emit a JSON envelope, and `extract_json()` repairs what
comes back — HZ-44 exists because that fails on unescaped quotes and control
characters, and it has bitten at least three items. A provider that can
*enforce* the response shape sidesteps it entirely for Muse-run steps.

**Approval and sandbox default to ON.** `--approval-mode` defaults to
`on-request`, which will block a headless agent waiting for a human. Any farm
integration must set `never` (plus `--user-input-auto-resolve`) or runs will
hang rather than fail. Decide deliberately how much sandboxing to disable —
the implement step needs filesystem writes in its worktree.

## Workspace trust

Observed on stderr during a run in a scratch directory:

```
muse: workspace root: /tmp/... (cwd default)
muse: Agent delegation: auto unavailable: workspace is untrusted.
```

Muse has a workspace trust model, and an untrusted workspace loses agent
delegation. The farm runs agents in `~/.horizon-farm/workspaces/...`, so this
must be resolved — via `--trust-workspace`, `--workspace <PATH>`, or
persistent trust — before the implement step depends on subagents.

## Tool allowlist — ignored

Muse ignores the farm's tool allowlist. `farm/providers/muse.py` accepts
`allowed_tools` (every provider has the same signature) and drops it: the CLI
has no `--allowedTools` equivalent (see the flag table above).

Since HZ-369 the owner can pick Muse, per item, for "QA reviews the test
plan" (step 8), "Specialist agent implements" (step 11) and "Automated review
(code + QA)" (step 12). On 11 and 12 the farm's limits come from that
allowlist — `IMPLEMENT_TOOLS` for implement, `PLANNER_TOOLS` for review, which
is how HZ-30 keeps review read-only. On Muse neither limit applies, so a Muse
review can edit the workspace. The item page says so under the step 11 and
step 12 "Runs on" dropdowns.

Since HZ-387 the farm enforces read-only itself, after the call, for every
provider: steps 4, 6, 7 and 8, and each of step 12's two review passes
(`farm/read_only_guard.py`). It records HEAD, the branch, the tracked index
and worktree content and every untracked file before the call. If any of it
changed, it puts the worktree back — the branch to the recorded HEAD, earlier
edits and untracked files as they were, new files deleted by path, no `git
clean` and no push — and fails the step with reason `read_only_violated`,
which pauses the item. The pause names the provider; its details list every
changed file. If the rollback itself fails, the step still fails and the item
still pauses. Claude's `--allowedTools` is unchanged: this is an extra layer.

Known gaps: gitignored files are not checked, and a branch or tag the agent
made elsewhere stays (only the item's own branch is moved back).

What still holds for a Muse build, exactly as for a Claude one:

- the repo's checks run after implement, by the script, before any commit;
- both review passes (code and QA) run, and `downgrade_unproven_findings`
  judges their findings;
- every human gate, including "Accept the code", still has to be approved.

Step 12 never calls `finalize_branch`, so a stray edit made during review is
not committed or pushed by that step; the next run's `prepare_branch` scrubs
it.

Steps 8, 11 and 12 follow only the owner's choice. A persona's provider or a
bare `FARM_PROVIDER` never moves them, and implement with no choice stays
locked to Claude (HZ-117). Deploy (step 14) can never run on Muse.

## HZ-489: live agent output

`farm/providers/muse.py` reads `muse exec --json` stdout line by line
(`_stream`) and prints each event the moment it arrives, as Claude steps do.
tmux pipe-pane copies the lines into `farm-run-<item>-s<n>-a<n>.log`, so the
item page's **See agent output ↗** view shows a Muse run as it happens.
`farm/providers/muse_stream.py` renders the lines:

| Muse 1.4.9 event | Log line |
| --- | --- |
| `run.output.delta` | `[HH:MM:SS] <text>`, one per finished line (fragments are buffered) |
| `tool.result`, tool `bash` | `[HH:MM:SS] ⏺ Bash({"command": …, "description": …})` |
| `tool.result`, tool `read_file` | `[HH:MM:SS] ⏺ Read({"file_path": …})` |
| `tool.result`, tool `search` | `[HH:MM:SS] ⏺ Search({"result": <first hit>})` |
| `run.terminal.*` | `[HH:MM:SS] ── result: <n> turn(s) in <s>s ──` |

Differences from a Claude step:

- **A tool line prints when the tool finishes, not when it starts.** Muse's
  stream doesn't send a tool's input before the tool runs. `tool.result` is
  the first event that names the tool and carries the text the input is read
  back from.
- **Search shows its first hit, not its query.** Muse's search result holds
  only the hits.
- **Muse has one search tool, logged as `Search`.** A Claude step logs `Grep`
  or `Glob`.
- A turn is one model call (`task_kind` `model.*`), the unit
  `--max-model-steps` counts.

Text still waiting for a newline is logged when a tool line or the result
line prints, and when the run fails or is killed at its time budget.
`_stream` returns the whole stdout and stderr, so `_parse_events`, the HZ-422
usage-limit check and the time-budget salvage work as before.

## HZ-489: the sandbox can't run a shell on this host

LM-337's implement ran on Muse three times on 15 Oct. It never ran
`./compile.sh` and reported a "shell outage". The outage is real, and it hits
**every** sandboxed shell command Muse runs here, not only `compile.sh`.

Observed with Muse 1.4.9 on 15 Oct, using the farm's own flags:

- Every `bash` tool call fails before the command starts, with
  `bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted`. Muse's
  session logs on this host show this error in most Muse runs from 14–15 Oct.
  Not one shell call in those runs exited 0.
- Muse's trace shows the sandbox it prepared: `filesystem_policy="restricted"`
  `network_policy="restricted"` (or `"proxy_only"`), backend `linux_embedded`
  (an embedded bubblewrap).
- The kernel log shows the cause. The host sets
  `kernel.apparmor_restrict_unprivileged_userns=1` (the Ubuntu default), so
  the user namespace that `muse-bin-*` creates is moved to AppArmor's
  `unprivileged_userns` profile. That profile denies `net_admin` and
  `setpcap`, so bubblewrap can't bring up loopback in its network namespace:

  ```
  apparmor="DENIED" operation="capable" profile="unprivileged_userns" comm="exe" capname="net_admin"
  ```

What Muse's own settings can and can't change:

| Setting tried | Result |
| --- | --- |
| default (network `restricted`) | every shell call fails: `RTM_NEWADDR` |
| `--sandbox-network proxy-only` | same failure |
| `--sandbox-network enabled` (unrestricted, forbidden; tried once in a scratch dir to locate the fault) | fails earlier: `bwrap: setting up uid map: Permission denied`, then `tool denied: unsandboxed execution requires human approval` |
| `-c permissions=…` named profiles (`filesystem` path→`read`/`write`/`deny` map, `network.targets` host map, parents `:read-only`, `:ask-me`, `:auto-review`) | read and network grants exist, but they apply inside the same bubblewrap, which can't start |

So no Muse sandbox setting gives the agent a working shell on this host.
Only `--disable-sandbox` or `--yolo` would, and the farm never passes either
(HZ-102). Path and registry-host grants for `compile.sh` are therefore
**not added**: they would sit inside a sandbox that can't run, and nothing
here could test them. The farm's Muse command is unchanged, and
`farm/tests/test_providers_muse_stream.py` pins it: no sandbox flag, no `-c`
setting, no permission profile.

What would unblock it is a host change. It needs a human decision and is
not made here:

- **Option 1.** An AppArmor profile that allows `userns` for the Muse binary.
  This is how Ubuntu ships profiles for its own userns tools, such as
  `/etc/apparmor.d/podman` and `/etc/apparmor.d/chrome`. The sandbox stays
  on and starts working. But the binary lives in user-writable
  `~/.local/bin/muse-bin-*`, and it is replaced on every Muse update, so the
  profile would grant `userns` to whatever sits at that path.
- **Option 2.** A Muse release whose sandbox works without a network
  namespace under this AppArmor restriction.

Once the shell works, the toolchain paths and hosts `compile.sh` needs can be
measured and granted through a `permissions` profile. Those are `~/.cargo/bin`
and `~/.cargo/registry`, `~/.rustup`, `~/.gradle/caches`, `~/.gradle/wrapper`,
`~/.m2/repository`, `~/.npm`, `~/.cache/pip`, and the crates.io, Maven,
Gradle, npm and PyPI hosts. The grants must exclude credential files:
`~/.cargo/credentials*`, `~/.npmrc`, `~/.m2/settings.xml` and
`~/.gradle/gradle.properties`.

## HZ-1047: session usage log

`muse exec` prints no token usage on stdout, but it writes one usage record
per model call into the session's own log. Observed on this host on
2026-12-18 with Muse Code `1.5.0 (1.5.0-R11039.1)`, across ~5,000 session
logs from Sep–Dec 2026 (versions 1.3.0 onwards).

- **Where:** `$XDG_DATA_HOME/muse/sessions/<YYYY>/<MM>/<DD>/<session id>/session.jsonl`,
  with `XDG_DATA_HOME` defaulting to `~/.local/share`. The day folder is the
  day the session was created. The folder name is the `--session-id` the farm
  passes. That Muse moves with `XDG_DATA_HOME` is assumed from the XDG default
  location, not tested; `FARM_MUSE_SESSIONS_DIR` overrides the folder.
- **Format:** JSONL, one event per line. A resumed session appends to the
  same file, so one log holds many runs. The same file also holds prompt and
  reply text: the farm reads only the usage records below and copies only
  their numbers and run ids.
- **Usage record:** `payload_type` `runtime.session`, with
  `payload.event.kind` `goal_usage_attribution`. Numbers-only sample (ids
  shortened):

```json
{"payload_type": "runtime.session",
 "payload": {"kind": "run", "run_id": "01a285af-21fa-…",
  "event": {"kind": "goal_usage_attribution",
   "record": {"schema_version": 1, "usage_family": "provider",
    "usage_id": "usage-6ffae58f-…",
    "owner": {"owner_type": "main_root", "owner_id": "main-root",
              "requester_kind": "main", "run_id": "01a285af-21fa-…",
              "session_id": "01a285af-1fef-…"},
    "quantity": {"input_tokens": 21086, "cached_tokens": 0,
                 "output_tokens": 13, "reasoning_tokens": 5,
                 "main_llm_steps": 1, "reported": true, "unit": "tokens"}}}}}
```

- `owner.run_id` is the run's id: the same id as `command_id` in that run's
  `run.terminal.completed` event (checked on every log with usage records).
- `owner.owner_type` is `main_root` for the main run's calls; children were
  seen as `reminder_child` (their `owner.session_id` is the child's own).
  Every owner's record is a real model call and counts toward tokens.
- `input_tokens` includes `cached_tokens` (cached never exceeded input).
  `output_tokens` includes `reasoning_tokens`. There is no cache-write
  figure, so the farm records `0`.
- `main_llm_steps` is `1` on each main-run model call and `0` on children, so
  the main run's sum is the step count `--max-model-steps` caps.
- `reported: false` records follow tool effects, not model output; every one
  seen had all figures `0`.
- Muse publishes no price, so the farm's `cost_usd` for these calls is
  `None`.

The farm reads this in `farm/providers/muse_usage.py`. A missing log, no
record for the run or any malformed record gives unknown usage, never a
partial sum.

## What is still unverified

- subscription tier / remaining budget / concurrent subagent limit
- how exhaustion is reported (the `--max-model-steps` analogue of
  `error_max_turns`); HZ-81's retry classification depends on telling
  exhaustion from a real error, and no exhausting run was observed
- behaviour when the subscription is expired or the credential is revoked
- whether `--output-schema` failures are recoverable or terminal
- non-zero exit codes and their meanings; only `exit=0` was observed

## HZ-102: proving the wiring, end to end

HZ-83 built this provider and the seam; nothing routed a real step to it
until HZ-102. What HZ-102 adds:

- **Routing.** A persona can map to the Muse provider via
  `farm/personas.py`'s `PERSONA_PROVIDERS`. `farm/step_agent.py` only honors
  that mapping on the pure-planning steps ("Plan options & trade-offs",
  "Draft implementation plan", "Architecture review") — never implement or
  deploy, enforced in code via `domain/py/steps.py`'s
  `provider_override_eligible()` — which reads each step's
  `providerOverrideEligible` flag in `domain/steps.json`, the single place a
  step is declared (HZ-128) — not just by convention on the persona.
  `PERSONA_PROVIDERS` ships **empty** (HZ-121): every real persona in
  `PERSONAS` — all four agent buckets of it, since HZ-125 — is absent from it,
  so Claude stays the default for all real work. Its keys are namespaced
  `<agent>.<persona>` (`eng.python`, not `python`), because an id is only
  unique within its agent. The mechanism itself is proven by a
  test-registered fixture persona (`farm/tests/conftest.py`'s
  `muse_smoke_test_persona`), not a shipped one — deciding which real
  persona, if any, should route to Muse needs evidence about provider
  capability that doesn't exist yet, and is deliberately left for a future
  item rather than invented here. The override reaches `run_agent()` as an
  explicit `provider=` argument, not an env var — it can't leak into a later
  call in the same process. That the never-on-implement/deploy/QA guardrails
  actually bite was proven by mutation: each was deliberately broken and the
  resulting test failure captured in
  [`hz-121-verification-evidence.log`](./hz-121-verification-evidence.log),
  which also records that implement and deploy are guarded by three
  independent layers (the eligibility flag, a dispatch path that never
  threads `provider=`, and `providerLocked` inside `run_agent()`).
- **Provenance.** `_parse_events` now returns `command_id` alongside
  `result`/`session_id`, and raises loudly if a `run.terminal.completed`
  event is missing it — provenance a caller can't record is treated as a
  failure, not an empty artifact. `run_agent()` stamps `provider` onto every
  reply. For the muse-routed planning step, `step_agent.py` writes both into
  the step's `artifacts`, which `server/src/orchestrator.js` persists on the
  new `step_run.provider` / `step_run.command_id` columns and folds into the
  step's summary line, so a human reads it in the activity feed without
  inspecting config.
- **Sandbox — nothing was relaxed.** Muse's sandbox network defaults to
  proxy-only (see the flags table above), but that only governs network
  calls made from *inside* Muse's own sandbox. The call to the Horizon
  server happens outside it: `farm/step_agent.py`'s process posts the result
  over HTTP after the `muse` subprocess has already exited. `--disable-sandbox`
  and `--sandbox-network` are never passed by this provider — the minimum
  needed for a headless run to reach the Horizon server was nothing.
- **Tests.** `farm/tests/test_providers_muse.py` covers command_id
  extraction/failure and a recorded-fixture JSONL parse (mocked subprocess —
  runs in CI). `farm/tests/test_step_agent.py` covers persona-based dispatch
  through `run_agent()` (never a direct call into this module) and the
  implement/deploy exclusion. `farm/tests/test_e2e_muse.py` is the opt-in
  counterpart that needs a real, authenticated `muse` CLI — see its
  docstring for the exact command; it is not part of the CI-gating suite. Its
  provenance test also asserts wall-clock duration against the step's
  configured timeout budget (half of it, as a healthy-run margin, not just
  "didn't hit the OS-level timeout") — a run that only barely finishes is
  treated as a failure here even though it would return normally.
- **Verified live**, not just mocked: with `muse` installed and authenticated
  on this host, `FARM_MUSE_E2E=1 python3 -m pytest farm/tests/test_e2e_muse.py
  -v -s` passed all 3 tests (73.20s total) — session continuity across two
  separate `muse exec` processes, the terminal-event parse against a live
  reply, and one real planning step dispatched through
  `step_agent.execute()` that recorded `provider=muse` and a real
  `command_id` (`372480e2-073c-42c4-8ad0-dc9eec05a836`) well inside its
  1140s budget. Raw terminal output is attached at
  [`muse-e2e-evidence.log`](./muse-e2e-evidence.log) — not a number typed
  into this doc.

## Reproducing these checks

```bash
export PATH="$HOME/.local/bin:$PATH"
muse --version
muse exec --json 'Reply with exactly the word: horizon' > out.jsonl
python3 - <<'PY'
import json
evs=[json.loads(l) for l in open('out.jsonl') if l.strip()]
term=[e for e in evs if e['payload_type']=='run.terminal.completed'][0]
print(term['payload']['text'], term['payload']['command_id'])
PY
```
