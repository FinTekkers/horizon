"""The WhatsApp concierge loop. Runs inside tmux session farm-concierge-_shared.

A deliberate *script* around the model, same shape as step_agent.py: it polls
the WhatsApp transport, maps each allowed inbound message to one resumed
Claude call, validates the reply against a two-action whitelist
(set_priority, feedback), executes the survivors against the Node server's
HTTP API, and texts the reply back. It can never approve gates, merge or
deploy through a model-emitted action — those routes demand either the
human gate key or, via the deterministic wizard.py state machines below, a
bare numeric reply the *script* resolves against a list the model can only
offer, never act on directly.

HZ-274: `autopilot off|on|shadow <project>` bypasses the model too, handled
by autopilot_command.py — only 'off' ever reaches the server.

Two more turns bypass the model entirely, handled by wizard.py before any Claude
call: `[New Item] <title>` starts the item-creation wizard, and a bare 1-9
reply resolves a previously offered gate-approval choice (WhatsApp's
numbered-reply proxy for a radio button). Both are deterministic on purpose
— a shared Claude session across two humans in one group chat is exactly the
kind of cross-talk that could confuse David and Evan, or make the bot
appear to reply to itself.

Delivery semantics: at-most-once side effects. A message is *claimed*
(msg_id persisted, cursor advanced) after the model call but before any
action executes, so a crash mid-execution or a failed send never replays
actions — duplicate GitHub comments were the architecture review's headline
risk. The cursor is the transport's rowid-style position, not a timestamp,
so equal-timestamp messages can't be skipped or double-read. wizard.py's
state machines follow the identical claim-before-side-effect ordering so a
crash can never create a duplicate work item or gate approval either.

HZ-209: one concierge serves every enabled project.
concierge_routing.py decides — in code, before any model call — which
project a message is about; a message that names none, with two or more
enabled, gets a question back instead of a guess.

HZ-992: each project has its own agent session (concierge-session-_p<id>),
in this same process. A turn sees only its project: the snapshot is scoped
to it, a read of another project's item, Plan or repo is refused before the
model runs (scoped_context), and the model's tools are fenced to the
project's own repo worktrees (tool_fence). Its one write is
propose_change_set, which only stores a change set for the owner to apply
with a PIN (HZ-990); a piece for another project is stored held and handed
to that project's session through project_agent_inbox. The inbox also
carries the owner's Agent-screen messages.

HZ-1055: this process serves WhatsApp only. The inbox is drained by the web
project agent (farm/project_agent.py, session farm-agent-_shared), which runs
process_turn below with no WhatsApp credential: a web turn proposes, and only
the owner's click acts.

HZ-1062: the web project agent serves the inbox through one lane per project
(ProjectLanes). A dispatcher thread reads it every DISPATCH_TICK_S; each
project runs one turn at a time, in queue order, on a small worker pool. A
slow turn in one project never delays another project's turn. Every model
call on the farm — WhatsApp here, web there — takes one of agent_cap()
slots, shared by both processes (model_slot).
"""

import argparse
import fcntl
import json
import os
import re
import shutil
import sys
import threading
import time
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path
from urllib.parse import quote

import httpx

from domain.py import priorities
from domain.py.personas import CONCIERGE_MODEL_AGENT

from . import agent_reply_stats
from . import agent_version
from . import autopilot_command
from . import concierge_routing
from . import config
from . import credentials
from . import project_agent_inbox
from . import project_agent_session
from . import wizard
from . import workspaces
from .agent_runner import REPAIR_NOTES, AgentError, AgentExhaustedError, enforces_deny_rules, parse_agent_reply, run_agent
from .config import FARM_PORT, HORIZON_URL, STATE_DIR, ensure_dirs, slugify
from .whatsapp.transport import Inbound, Transport, TransportError

# farmd's loopback API, same as step_agent.py's. HZ-140: the concierge holds
# no FARM_SHARED_SECRET, so its one authenticated read goes through farmd.
FARMD = f"http://127.0.0.1:{FARM_PORT}"

ROLE_PATH = Path(__file__).parent / "roles" / "concierge.md"
ROLE_PROMPT = ROLE_PATH.read_text()
# HZ-1058: the shape every reply must follow, handed to the provider as
# structured output. validate_reply below still applies the business rules.
REPLY_SCHEMA = json.loads((Path(__file__).resolve().parent.parent / "domain" / "agentReply.schema.json").read_text())
# HZ-135: one declaration, in domain/priorities.json. This tuple used to be a
# hand-typed copy that had to agree with the API enum it POSTs into — and with
# wizard.py's, one file over.
PRIORITIES = priorities.PRIORITIES
# HZ-992: propose_change_set is the project agent's one write. It only
# proposes: a stored set does nothing until the owner applies it with a PIN.
ALLOWED_ACTIONS = ("set_priority", "feedback", "propose_change_set")
# HZ-1063: a project turn's read-only reads of its own project — an item's
# attempts, checks and failing tests, event log, and a run's log tail. A
# reply that asks for reads is answered with their results in the same
# session (_ask_model), and is never executed: the reads go through farmd to
# the server, which scopes each by the turn's project.
READ_ACTIONS = ("read_attempts", "read_checks", "read_events", "read_run_log")
WRITE_ACTIONS = ("propose_change_set",)
# The project agent's registered tools: every read, and its one write.
PROJECT_AGENT_TOOLS = {**{name: "read" for name in READ_ACTIONS}, **{name: "write" for name in WRITE_ACTIONS}}
# What a project turn's reply may carry: its reads as well as the actions a
# WhatsApp message may, which a web turn only proposes (HZ-1055).
PROJECT_TURN_ACTIONS = ALLOWED_ACTIONS + READ_ACTIONS
READ_PATHS = {"read_attempts": "attempts", "read_checks": "checks", "read_events": "events"}
MAX_READ_ROUNDS = 2
MAX_READS_PER_ROUND = 4
READ_RESULTS_MAX_CHARS = 24000
ITEM_ID_MAX = 40
CHANGE_SET_FIELDS = ("outcome", "metric", "guardrails")
CHANGE_SET_FIELD_MAX = 20000
# How much of each Plan field a project turn's prompt shows.
PLAN_PROMPT_CHARS = 2000
# HZ-1055: the actions a web turn proposes instead of running. Each comes
# back on the turn as data the Agent screen shows as one button; only the
# owner's click acts, through the item's own owner route.
PROPOSED_ACTIONS = ("set_priority", "feedback")
# Tools a project turn may never use. With no Bash the model cannot reach
# farmd's all-projects snapshot; with no write tool it cannot change a repo.
FENCE_DENIED_TOOLS = ("Bash", "Edit", "Write", "NotebookEdit", "WebFetch", "WebSearch")
FENCE_READ_TOOLS = ("Read", "Grep", "Glob")
REPO_RE = re.compile(r"(?<![\w./-])([A-Za-z0-9][\w.-]*/[\w.-]+)")
PROCESSED_KEEP = 500  # msg_id dedupe window persisted across restarts
MAX_ACTIONS = 3
MAX_GATE_OPTIONS = 9
# HZ-1058: proposed owner actions (HZ-1055) are only returned, never run.
# Their fields come from the reply schema, so what the model is held to and
# what owner_actions_of keeps are the same shape.
_OWNER_ACTION_SCHEMA = REPLY_SCHEMA["properties"]["proposed_owner_actions"]
MAX_OWNER_ACTIONS = _OWNER_ACTION_SCHEMA["maxItems"]
OWNER_ACTION_FIELDS = tuple(_OWNER_ACTION_SCHEMA["items"]["properties"])
OWNER_ACTION_REQUIRED = tuple(_OWNER_ACTION_SCHEMA["items"]["required"])
OWNER_ACTION_FIELD_MAX = 200
MAX_PROPOSALS = MAX_ACTIONS + MAX_GATE_OPTIONS
# HZ-709: a step key, as domain/steps.json declares it (e.g. change.accept-code).
STEP_KEY_SHAPE = re.compile(r"^[a-z]+\.[a-z0-9-]+$")
# HZ-209: the one concierge's state-file key, whatever the active project.
# A leading "_" is something slugify() never emits, so no project slug can
# collide with it.
CONCIERGE_KEY = "_shared"
# The per-slug state files an older, per-project concierge kept.
LEGACY_STATE_FILES = (
    "concierge-cursor-{}.txt",
    "concierge-processed-{}.json",
    "concierge-session-{}.txt",
    "concierge-wizard-{}.json",
    "concierge-choice-{}.json",
)
# HZ-1056: this process's agent_version key and the commit it started on,
# set by main() here or in farm/project_agent.py. Each inbox turn's claim
# records the commit with the pid, so a turn says which code ran it.
RUNNING = {"key": None, "commit": None}


def draining() -> bool:
    """HZ-1056: farmd asked this process to stop for a code update. Checked
    before each message or turn is claimed, never in the middle of one."""
    return RUNNING["key"] is not None and agent_version.drain_requested(RUNNING["key"], os.getpid())


# HZ-1054: line 1 of every turn prompt names its channel, so the role file
# can branch on it. Only the builder that runs picks it — never message text.
# HZ-1060: the channel also picks a project's session file.
CHANNEL_WHATSAPP = "whatsapp"
CHANNEL_WEB = "web"
# HZ-1062: how often the web agent's dispatcher reads the inbox — apart from
# config.FARM_WA_POLL_S, so a web turn starts within a second or so.
DISPATCH_TICK_S = 0.5
DISPATCH_THREAD = "farm-agent-dispatch"
LANE_THREAD_PREFIX = "farm-agent-lane"


def agent_cap() -> int:
    """HZ-1062: the one reader of FARM_PROJECT_AGENT_CAP, at call time — the
    most model calls the farm runs at once, WhatsApp and web together. A bad
    value falls back to the default; anything below 1 is 1."""
    try:
        cap = int(os.environ.get("FARM_PROJECT_AGENT_CAP", "") or config.PROJECT_AGENT_CAP_DEFAULT)
    except ValueError:
        cap = config.PROJECT_AGENT_CAP_DEFAULT
    return max(1, cap)


# Every run_agent call holds one slot (_ask_model). Slot n is an flock on
# MODEL_SLOTS_DIR/<n>.lock, so the cap binds the WhatsApp concierge and the
# web project agent together, and the kernel frees a dead process's slot.
# Each process's main() sizes it from agent_cap(); tests resize it.
MODEL_SLOTS_DIR = STATE_DIR / "agent-slots"
SLOT_WAIT_S = 0.05
_slot_count = config.PROJECT_AGENT_CAP_DEFAULT


def configure_model_slots(cap: int) -> None:
    global _slot_count
    _slot_count = max(1, int(cap))


@contextmanager
def model_slot():
    """Holds one of the farm's model-call slots for the with-block, waiting
    for one to free up. flock is per open file, so it bounds this process's
    threads and the other process's alike."""
    MODEL_SLOTS_DIR.mkdir(parents=True, exist_ok=True)
    while True:
        for n in range(_slot_count):
            fd = os.open(MODEL_SLOTS_DIR / f"{n}.lock", os.O_CREAT | os.O_RDWR, 0o600)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                os.close(fd)
                continue
            try:
                yield
            finally:
                os.close(fd)  # closing the file drops the lock
            return
        time.sleep(SLOT_WAIT_S)


def log(msg: str) -> None:
    print(f"[{datetime.now().strftime('%H:%M:%S')}] {msg}", flush=True)


def normalize_jid(jid: str) -> str:
    """'15551234567:12@s.whatsapp.net' -> '15551234567' (device suffix and
    server part are routing detail, not identity)."""
    return jid.split("@")[0].split(":")[0].strip().lower()


def sender_allowed(sender_jid: str) -> bool:
    """Hard allowlist — an empty FARM_WA_ALLOWED_JIDS means deny-all."""
    allowed = {normalize_jid(j) for j in config.FARM_WA_ALLOWED_JIDS}
    return bool(allowed) and normalize_jid(sender_jid) in allowed


def chat_allowed(chat_jid: str) -> bool:
    """Group chats are opt-in: only groups in FARM_WA_GROUP_JIDS are served.
    Direct/self chats pass through (the sender allowlist governs those)."""
    if not (chat_jid or "").endswith("@g.us"):
        return True
    return normalize_jid(chat_jid) in {normalize_jid(g) for g in config.FARM_WA_GROUP_JIDS}


class ConciergeState:
    """Cursor + processed-msg_id persistence (survives restarts).

    A missing cursor file baselines to the transport's latest position so a
    first run never replays the whole chat history as fresh commands. With
    no transport (the web project agent, HZ-1055) the cursor stays 0 and
    unwritten, so a later first WhatsApp start still baselines.
    """

    def __init__(self, slug: str, transport: Transport | None):
        self.cursor_path = STATE_DIR / f"concierge-cursor-{slug}.txt"
        self.processed_path = STATE_DIR / f"concierge-processed-{slug}.json"
        self.session_path = STATE_DIR / f"concierge-session-{slug}.txt"
        # Per-(chat,sender) state for the item wizard and gate-choice
        # resolver (HZ-15) — same slug-scoped file family as the state above.
        self.wizard_store = wizard.WizardStore(slug)
        self.choice_store = wizard.PendingChoiceStore(slug)
        if self.cursor_path.exists():
            self.cursor = int(self.cursor_path.read_text().strip() or 0)
        elif transport is None:
            self.cursor = 0
        else:
            self.cursor = transport.latest_cursor()
            self.cursor_path.write_text(str(self.cursor))
        try:
            self.processed = list(json.loads(self.processed_path.read_text()))
        except (OSError, json.JSONDecodeError):
            self.processed = []

    def is_processed(self, msg_id: str) -> bool:
        return msg_id in self.processed

    def claim(self, msg: Inbound) -> None:
        """Persist BEFORE side effects: after this, the message never
        re-executes, even across a crash."""
        if msg.msg_id not in self.processed:
            self.processed.append(msg.msg_id)
            del self.processed[:-PROCESSED_KEEP]
            self.processed_path.write_text(json.dumps(self.processed))
        self.cursor = max(self.cursor, msg.cursor)
        self.cursor_path.write_text(str(self.cursor))

    def project_session_path(self, project_id: int | None, channel: str = CHANNEL_WHATSAPP) -> Path:
        """HZ-992: a project's own session file; None is the shared one. A
        leading "_" keeps `_p<id>` clear of every project slug. HZ-1060: the
        web channel (Agent screen and hand-offs) has its own file, so its
        "New conversation" and rollover never reset WhatsApp's session."""
        if project_id is None:
            return self.session_path
        if channel == CHANNEL_WEB:
            return project_agent_session.web_session_path(project_id)
        return STATE_DIR / f"concierge-session-_p{int(project_id)}.txt"

    def session_id(self, project_id: int | None = None, channel: str = CHANNEL_WHATSAPP) -> str | None:
        path = self.project_session_path(project_id, channel)
        return path.read_text().strip() if path.exists() else None

    def save_session(self, session_id: str | None, project_id: int | None = None, channel: str = CHANNEL_WHATSAPP) -> None:
        if session_id:
            self.project_session_path(project_id, channel).write_text(session_id)


def migrate_legacy_state(legacy_slug: str | None) -> list[Path]:
    """HZ-209: copies a per-project concierge's state (cursor, processed ids,
    session, wizard drafts, offered choices) to the shared key, once — only
    while the shared cursor does not exist yet, so it can never overwrite
    state the shared concierge already has. Copies, never moves: the old
    files stay for a rollback. Returns the files written."""
    if not legacy_slug or (STATE_DIR / LEGACY_STATE_FILES[0].format(CONCIERGE_KEY)).exists():
        return []
    copied = []
    for pattern in LEGACY_STATE_FILES:
        src = STATE_DIR / pattern.format(legacy_slug)
        if src.exists():
            dst = STATE_DIR / pattern.format(CONCIERGE_KEY)
            shutil.copyfile(src, dst)
            copied.append(dst)
    return copied


# ---- prompt ----


def fetch_snapshot(farmd_url: str = FARMD) -> dict:
    # Through farmd, not straight to the server. The concierge is a daemon
    # with no browser session, and HZ-21 put /api/items behind the login gate,
    # so this read has to go to /api/farm/snapshot — which needs
    # FARM_SHARED_SECRET. HZ-140 took that credential away from every agent
    # session, this one included, so farmd (which does hold it) makes the call
    # and the concierge asks farmd over loopback with no credential at all.
    #
    # HZ-1015: scope=agent is the light snapshot — one status line per open
    # item. scope=enabled carried every item's step outputs (58 MB, up to
    # 31 s on the live server), so turns timed out here. A named item's detail
    # comes from with_named_details.
    res = httpx.get(f"{farmd_url}/internal/snapshot", params={"scope": "agent"}, timeout=15)
    res.raise_for_status()
    return res.json()


def _fetch_item_detail(farmd_url: str, project_id: int | None, item_id: str) -> dict | None:
    """One item's detail through farmd; None when the server refuses it
    (another project's item, or no such item) or is down. One request, no
    retry: a failed read leaves the turn with the item's list line."""
    path = f"/internal/unowned-items/{item_id}" if project_id is None else f"/internal/projects/{project_id}/items/{item_id}"
    try:
        res = httpx.get(f"{farmd_url}{path}", timeout=15)
    except httpx.HTTPError as exc:
        log(f"detail read for {item_id} errored: {exc}")
        return None
    if res.status_code != 200:
        log(f"detail read for {item_id} -> {res.status_code}")
        return None
    return res.json()


def named_item_ids(text: str, snapshot: dict, project_id: int | None) -> list[str]:
    """The items a message names, at most 3 — exactly the ones _prompt then
    shows detail for. First each listed item whose id is in the text, in
    list order (the _prompt rule); then, in text order, each other item key
    with a connected prefix (a closed or abandoned item the light list leaves
    out), which with_named_details appends after the listed ones. A key of
    another project is left out: scoped_context refuses it."""
    lowered = text.lower()
    candidates = [str(it["id"]) for it in snapshot.get("items") or [] if it.get("id") and str(it["id"]).lower() in lowered]
    seen = {c.upper() for c in candidates}
    prefixes = concierge_routing.prefix_map(snapshot)
    for match in concierge_routing.KEY_RE.finditer(text):
        key = f"{match.group(1).upper()}-{match.group(2)}"
        if match.group(1).upper() in prefixes and key not in seen:
            seen.add(key)
            candidates.append(key)
    named = []
    for key in candidates:
        owner = concierge_routing.owner_of(key, snapshot)
        if project_id is not None and owner is not None and owner != project_id:
            continue
        named.append(key)
    return named[:3]


def with_named_details(snapshot: dict, text: str, project_id: int | None, farmd_url: str = FARMD) -> dict:
    """HZ-1015: the snapshot the prompt is built from, with each named item's
    detail (outcome, metric, PR, release, stepOutputs) merged into its item.
    A named item the light list leaves out (closed or abandoned) is appended,
    so it still gets detail. Returns a new dict; `snapshot` is not changed."""
    items = list(snapshot.get("items") or [])
    index = {str(it.get("id", "")).upper(): i for i, it in enumerate(items)}
    for key in named_item_ids(text, snapshot, project_id):
        detail = _fetch_item_detail(farmd_url, project_id, key)
        if not detail or not detail.get("id"):
            continue
        at = index.get(str(detail["id"]).upper())
        if at is None:
            index[str(detail["id"]).upper()] = len(items)
            items.append(detail)
        else:
            items[at] = {**items[at], **detail}
    return {**snapshot, "items": items}


def _item_line(item: dict) -> str:
    step = item.get("currentStep") or {}
    label = step.get("label")
    # Abandoned items keep their cursor, so one abandoned at a gate still has a
    # gate as its current step. It is not waiting on anyone: say so first, or
    # the concierge offers dead items as approvals (seen 2026-10-01).
    if item.get("abandoned_at"):
        return f"- {item['id']} [{item.get('priority')}] {item.get('title')} — abandoned"
    if item.get("activeRun"):
        status = f'agent working on "{label}"' if label else "step running now"
    elif item.get("paused"):
        status = f'paused at "{label}"' if label else "paused"
    elif step.get("kind") == "done":
        status = "closed"
    elif step.get("gate"):
        status = f'AWAITING HUMAN APPROVAL at gate "{label}"'
        if item.get("pr"):
            conflicts = ", has merge conflicts" if item.get("pr_mergeable") is False else ""
            status += f" (PR #{item['pr']}{conflicts})"
        # step_key feeds gate_options — the only way the model can tell the
        # script *which* step a later numbered approval reply resolves to.
        # HZ-709: by key; a server from before keys sends only the index.
        if step.get("key"):
            status += f" (step_key {step['key']})"
        else:
            status += f" (step_index {step.get('index')})"
    else:
        status = f'queued at "{label}"' if label else "waiting"
    return f"- {item['id']} [{item.get('priority')}] {item.get('title')} — {status}"


def build_prompt(msg: Inbound, snapshot: dict, extra: list[str] | None = None) -> str:
    sender = f"{wizard.sender_label(msg.sender_jid)} ({msg.sender_jid})"
    return _prompt(f'WhatsApp message from {sender}: "{msg.text}"', msg.text, snapshot, extra, channel=CHANNEL_WHATSAPP)


def build_turn_prompt(turn: dict, project: dict, snapshot: dict, extra: list[str] | None = None) -> str:
    """HZ-992: the prompt for an inbox turn — the owner's Agent-screen
    message, or a hand-off from another project's agent."""
    name = project.get("name", "?")
    if turn["source"] == "handoff":
        header = f"Hand-off for project {name} from another project's agent (acknowledge it; no action runs this turn): {turn['text']}"
    else:
        header = f'Message from the owner on the Agent screen for project {name}: "{turn["text"]}"'
    if turn.get("history") is not None:
        extra = history_lines(turn["history"], turn.get("historyOmitted", 0)) + (extra or [])
    return _prompt(header, turn["text"], snapshot, extra, channel=CHANNEL_WEB)


NO_REPLY_YET = "(no reply yet)"


def history_lines(history: list[dict], omitted: int = 0) -> list[str]:
    """HZ-1061: the Agent-screen thread so far, as Horizon stores it, oldest
    first — every entry, in order. A web turn that carries it runs in a fresh
    session, so this is the agent's whole memory of the conversation.
    HZ-1060: the thread starts at the owner's latest "New conversation";
    `omitted` oldest turns were left out to keep under the rollover size."""
    if not history and not omitted:
        return ["Conversation so far on the Agent screen: (none; this is the first message)"]
    lines = [f"Conversation so far on the Agent screen ({len(history)} earlier turns, oldest first):"]
    if omitted:
        lines.append(f"({omitted} older turns were left out: the conversation passed its size limit.)")
    for n, entry in enumerate(history, start=1):
        if entry.get("status") == "done":
            answer = entry.get("reply") or ""
        elif entry.get("status") == "failed":
            answer = f"(no reply: {entry.get('error') or 'the agent did not answer'})"
        else:
            answer = NO_REPLY_YET
        lines.append(f"{n}. Owner: " + str(entry.get("text", "")).replace("\n", "\n   "))
        lines.append("   Agent: " + answer.replace("\n", "\n   "))
    return lines


def _prompt(header: str, text: str, snapshot: dict, extra: list[str] | None, *, channel: str) -> str:
    """HZ-1060: the item list is the light snapshot's own lines (HZ-1015,
    scope=agent) plus any item the text names — never another title."""
    if channel not in (CHANNEL_WHATSAPP, CHANNEL_WEB):
        raise ValueError(f"unknown channel {channel!r}")
    items = snapshot.get("items") or []
    lines = [
        f"Channel: {channel}",
        header,
        "",
        "Current work items:",
    ]
    lines += [_item_line(it) for it in items] or ["(none)"]
    # Detail (outcome, progress, artifacts) only for items the message
    # names — the full snapshot would drown the model.
    named = [it for it in items if it["id"].lower() in text.lower()]
    for it in named[:3]:
        lines += [
            "",
            f"Details for {it['id']}:",
            f"  outcome: {it.get('desc') or '(empty)'}",
            f"  success metric: {it.get('metric') or '(empty)'}",
        ]
        if it.get("pr"):
            lines.append(f"  PR: #{it['pr']} {it.get('pr_url') or ''}".rstrip())
        if it.get("release_tag"):
            lines.append(f"  release: {it['release_tag']} {it.get('release_url') or ''}".rstrip())
        outputs = sorted((it.get("stepOutputs") or {}).items(), key=lambda kv: int(kv[0]))
        if outputs:
            lines.append("  completed steps:")
            for step_index, out in outputs:
                name = out.get("label") or f"step {step_index}"
                summary = (out.get("output") or "").replace("\n", " ")[:300]
                lines.append(f'    {step_index}. "{name}" (attempt {out.get("attempt")}): {summary}')
        for step_index, out in outputs:
            if out.get("artifact"):
                name = out.get("label") or f"step {step_index}"
                lines.append(f'  artifact from step {step_index} "{name}":')
                lines.append("    " + out["artifact"][:4000].replace("\n", "\n    "))
    if extra:
        lines += ["", *extra]
    lines += ["", "Respond with ONLY the JSON object described in your role instructions."]
    return "\n".join(lines)


def _project_name(snapshot: dict, project_id: int | None) -> str:
    for project in concierge_routing.listed_projects(snapshot):
        if project.get("id") == project_id:
            return str(project.get("name") or "?")
    return "?"


def tool_fence(project_id: int | None, snapshot: dict) -> dict:
    """HZ-992: the run_agent tool kwargs for a turn. A project turn reads its
    own project's repo worktrees only (cwd plus add_dirs, read-only tools),
    with every other project's worktrees and the farm's state dir denied —
    deny rules win in the provider, and run_agent refuses a provider that
    cannot enforce them. A project with no worktree on this host gets no
    file tool at all.

    The shared session (None) answers only about unowned items from its
    prompt: it gets no worktree and no file, shell or web tool, so it cannot
    read any project's worktree or curl the all-projects snapshot. On a
    provider that cannot enforce deny rules it runs as before, with no
    worktree, rather than refusing every WhatsApp turn about those items."""
    if project_id is None:
        if not enforces_deny_rules(None):
            return {}
        return {"disallowed_tools": ",".join(FENCE_DENIED_TOOLS + FENCE_READ_TOOLS)}
    own: list[str] = []
    other: list[str] = []
    for project in concierge_routing.listed_projects(snapshot):
        hubs = [str(workspaces.hub_path(r["repo"])) for r in project.get("repos") or [] if r.get("repo")]
        (own if project.get("id") == project_id else other).extend(hubs)
    readable = [h for h in own if Path(h).is_dir()]
    denied = list(FENCE_DENIED_TOOLS)
    if not readable:
        return {"disallowed_tools": ",".join(denied + list(FENCE_READ_TOOLS))}
    for path in [*other, str(STATE_DIR)]:
        denied += [f"{tool}({path}/**)" for tool in FENCE_READ_TOOLS]
    return {
        "cwd": readable[0],
        "add_dirs": readable[1:],
        "allowed_tools": ",".join(FENCE_READ_TOOLS),
        "disallowed_tools": ",".join(denied),
    }


def _fetch_plan(farmd_url: str, project_id: int, item_id: str) -> dict | None:
    """A Plan of the project through farmd; None when the server refuses it
    (another project's item, no such item, or not a Plan) or is down."""
    try:
        res = httpx.get(f"{farmd_url}/internal/projects/{project_id}/items/{item_id}/plan", timeout=15)
    except httpx.HTTPError as exc:
        log(f"plan read for {item_id} errored: {exc}")
        return None
    return res.json() if res.status_code == 200 else None


def _plan_lines(found: dict) -> list[str]:
    plan = found.get("plan") or {}
    draft = (found.get("draft") or {}).get("doc") or {}
    lines = [
        f"Plan {found['itemId']} as it stands:",
        f"  outcome: {(plan.get('outcome') or '(empty)')[:PLAN_PROMPT_CHARS]}",
        f"  success metric: {(plan.get('metric') or '(empty)')[:PLAN_PROMPT_CHARS]}",
        f"  guardrails: {(plan.get('guardrails') or '(empty)')[:PLAN_PROMPT_CHARS]}",
    ]
    for d in (draft.get("items") or [])[:20]:
        revises = f" (revises {d['revises']})" if d.get("revises") else ""
        lines.append(f"  draft {d.get('id')}: {d.get('title')} — repo {d.get('repo')}{revises}")
    return lines


def scoped_context(project_id: int | None, text: str, snapshot: dict, farmd_url: str = FARMD) -> tuple[list[str], list[str]]:
    """HZ-992: (extra prompt lines, refusal notes) for a turn in a project's
    session. An item key or `owner/repo` the text names that belongs to
    another project is refused by name — no title, Plan or path of it is
    read. A named item of this project gets its Plan, read through farmd's
    project-scoped route, when it is one."""
    if project_id is None:
        return [], []
    own_name = _project_name(snapshot, project_id)
    lines: list[str] = []
    refusals: list[str] = []
    seen: set[str] = set()
    plans = 0
    for match in concierge_routing.KEY_RE.finditer(text):
        key = f"{match.group(1).upper()}-{match.group(2)}"
        if key in seen:
            continue
        seen.add(key)
        owner = concierge_routing.owner_of(key, snapshot)
        if owner is not None and owner != project_id:
            refusals.append(f"{key} belongs to another project; I can only read {own_name}.")
            continue
        if owner == project_id and plans < 2:
            found = _fetch_plan(farmd_url, project_id, key)
            if found:
                plans += 1
                lines += _plan_lines(found)
    for match in REPO_RE.finditer(text):
        repo = match.group(1).rstrip(".")
        owner = concierge_routing.owner_of(repo, snapshot)
        if owner is not None and owner != project_id and repo.lower() not in seen:
            seen.add(repo.lower())
            refusals.append(f"{repo} belongs to another project; I can only read {own_name}.")
    if refusals:
        lines += ["Refused before your turn (another project's — do not answer about them):", *(f"  {r}" for r in refusals)]
    return lines, refusals


# ---- reply validation & action execution ----


def _run_id(value) -> int | None:
    """A run id the model passed, as a positive int; None for anything else."""
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value if value > 0 else None
    if isinstance(value, str) and value.strip().isdigit():
        return int(value.strip()) or None
    return None


def _validate_read(a_type: str, action: dict, notes: list[str]) -> dict | None:
    if a_type == "read_run_log":
        run_id = _run_id(action.get("run_id"))
        if run_id is None:
            notes.append(f"(dropped {a_type}: run_id must be a run number)")
            return None
        return {"type": a_type, "run_id": run_id}
    item_id = str(action.get("item_id", "")).strip()
    if not item_id or len(item_id) > ITEM_ID_MAX:
        notes.append(f"(dropped {a_type}: it needs an item id)")
        return None
    return {"type": a_type, "item_id": item_id}


def validate_reply(parsed: dict, allowed: tuple[str, ...] = ALLOWED_ACTIONS) -> tuple[str, list[dict], list[str], list[dict]]:
    """Returns (reply, executable actions, notes about dropped ones, gate_options).

    `allowed` is ALLOWED_ACTIONS for a WhatsApp message, where a read action
    is dropped as unsupported; a project turn passes PROJECT_TURN_ACTIONS,
    and its reads come back in `actions` for _ask_model to run.

    gate_options is a sibling field to actions, not part of it: the model can
    only *offer* a numbered list of gates awaiting approval when it lists
    them (see roles/concierge.md); it never emits an approve_gate action
    itself. wizard.try_handle_gate_choice is what turns a later bare number
    into an actual approval, deterministically, outside the model."""
    reply = str(parsed.get("reply", "")).strip()
    if not reply:
        raise AgentError("concierge reply missing 'reply'")
    actions: list[dict] = []
    notes: list[str] = []
    proposed = False
    reads = 0
    reads_allowed = any(a in READ_ACTIONS for a in allowed)
    raw = parsed.get("actions")
    limit = MAX_ACTIONS + (MAX_READS_PER_ROUND if reads_allowed else 0)
    for action in (raw if isinstance(raw, list) else [])[:limit]:
        if not isinstance(action, dict):
            continue
        a_type = str(action.get("type", ""))
        item_id = str(action.get("item_id", "")).strip()
        if a_type in READ_ACTIONS and a_type in allowed:
            if reads >= MAX_READS_PER_ROUND:
                notes.append(f"(dropped {a_type} — at most {MAX_READS_PER_ROUND} reads at a time)")
                continue
            read = _validate_read(a_type, action, notes)
            if read:
                reads += 1
                actions.append(read)
            continue
        if len(actions) - reads >= MAX_ACTIONS:
            continue
        if a_type not in allowed:
            # The prompt-injection / gate-bypass line of defense: nothing
            # outside the whitelist ever reaches the farm.
            notes.append(f"(dropped unsupported action '{a_type or 'unknown'}' — gates and merges need the Horizon UI)")
            continue
        if not item_id:
            notes.append(f"(dropped a {a_type} action with no item id)")
            continue
        if a_type == "set_priority":
            priority = str(action.get("priority", ""))
            if priority not in PRIORITIES:
                notes.append(f"(dropped set_priority for {item_id}: '{priority}' is not one of {'/'.join(PRIORITIES)})")
                continue
            actions.append({"type": a_type, "item_id": item_id, "priority": priority})
        elif a_type == "propose_change_set":
            # HZ-992: at most one set per turn, so a turn stores one row.
            if proposed:
                notes.append(f"(dropped a second propose_change_set for {item_id} — one change set per turn)")
                continue
            fields = {name: action[name] for name in CHANGE_SET_FIELDS if name in action}
            if any(not isinstance(v, str) or not v.strip() or len(v) > CHANGE_SET_FIELD_MAX for v in fields.values()):
                notes.append(f"(dropped propose_change_set for {item_id}: outcome, metric and guardrails must be non-empty text)")
                continue
            proposed = True
            actions.append({"type": a_type, "item_id": item_id, **fields})
        else:
            message = str(action.get("message", "")).strip()[:2000]
            if not message:
                notes.append(f"(dropped an empty feedback action for {item_id})")
                continue
            actions.append({"type": a_type, "item_id": item_id, "message": message})

    gate_options: list[dict] = []
    raw_gates = parsed.get("gate_options")
    for opt in (raw_gates if isinstance(raw_gates, list) else [])[:MAX_GATE_OPTIONS]:
        item_id = str(opt.get("item_id", "")).strip() if isinstance(opt, dict) else ""
        label = str(opt.get("label", "")).strip() if isinstance(opt, dict) else ""
        # HZ-709: a step_key names the gate; a step_index is the form from
        # before keys, still read so a snapshot without keys keeps working.
        step_key = opt.get("step_key") if isinstance(opt, dict) else None
        step_index = opt.get("step_index") if isinstance(opt, dict) else None
        has_key = isinstance(step_key, str) and STEP_KEY_SHAPE.fullmatch(step_key) is not None
        has_index = isinstance(step_index, int) and not isinstance(step_index, bool) and step_index >= 0
        if not item_id or not label or not (has_key or has_index):
            notes.append("(dropped a malformed gate_options entry)")
            continue
        step = {"step_key": step_key} if has_key else {"step_index": step_index}
        gate_options.append({"item_id": item_id, **step, "label": label[:200]})

    return reply[:1500], actions, notes, gate_options


def owner_actions_of(parsed: dict) -> list[dict]:
    """HZ-1058: the reply's proposed_owner_actions, for HZ-1055's one-click
    approval. Each is a suggestion the owner may take; nothing here or after
    runs one. Well-formed entries only (a type and an item_id), at most
    MAX_OWNER_ACTIONS, each text field cut to OWNER_ACTION_FIELD_MAX. A
    malformed list is dropped, never a reason to retry the reply."""
    raw = parsed.get("proposed_owner_actions") if isinstance(parsed, dict) else None
    out: list[dict] = []
    for entry in raw if isinstance(raw, list) else []:
        if len(out) == MAX_OWNER_ACTIONS:
            break
        if not isinstance(entry, dict):
            continue
        fields = {
            name: entry[name].strip()[:OWNER_ACTION_FIELD_MAX]
            for name in OWNER_ACTION_FIELDS
            if isinstance(entry.get(name), str) and entry[name].strip()
        }
        if all(name in fields for name in OWNER_ACTION_REQUIRED):
            out.append(fields)
    return out


def _running_agent_step(item: dict | None) -> str | None:
    """The step key when the snapshot shows this item's agent step running —
    not paused, not abandoned — else None. Only then does a note go to
    retry-via-whatsapp; every other state keeps the /feedback call."""
    if not item or not item.get("activeRun") or item.get("paused") or item.get("abandoned_at"):
        return None
    step = item.get("currentStep") or {}
    if step.get("kind") != "agent" or not step.get("key"):
        return None
    return step["key"]


def _retry_via_whatsapp(base_url: str, item_id: str, step_key: str, note: str, sender: str, sender_jid: str) -> str:
    """HZ-786: re-runs a running agent step with the note, through the server's
    moveByHuman Retry — the path the UI's /move Retry takes. The concierge has
    no session or gate PIN for /move, so it proves itself the way
    wizard._approve_gate does. Returns one reply line; every failure is a ✗
    naming the item, so no note is dropped without the sender knowing."""
    if not config.WA_APPROVAL_SECRET:
        return f"✗ note for {item_id} not sent (the approval credential isn't configured on this host)"
    try:
        res = httpx.post(
            f"{base_url}/api/items/{item_id}/retry-via-whatsapp",
            json={"senderJid": sender_jid, "sender": sender[:120], "from": step_key, "note": note},
            headers={"x-wa-approval-secret": config.WA_APPROVAL_SECRET},
            timeout=15,
        )
    except httpx.HTTPError as exc:
        log(f"retry-via-whatsapp for {item_id} errored: {exc}")
        return f"✗ note for {item_id} failed (Horizon unreachable)"
    if res.status_code == 200:
        return f"✓ re-running {item_id}'s step with your note"
    error = _error_of(res)
    if res.status_code == 409 and error in ("stale_step", "not_running_step"):
        return f"✗ {item_id} moved on before your note landed — nothing was saved; send it again"
    if res.status_code == 403:
        return f"✗ {item_id}: this WhatsApp number isn't on Horizon's approver list"
    return f"✗ note for {item_id} failed ({error})"


def _gate_ref(item: dict | None) -> str | None:
    """The gate the snapshot shows this item parked at — its step key, or the
    index from a server without keys — else None. Only then does a note go to
    note-via-whatsapp. An abandoned item keeps its cursor, so one abandoned at
    a gate is not parked there."""
    if not item or item.get("abandoned_at"):
        return None
    step = item.get("currentStep") or {}
    if not step.get("gate"):
        return None
    if step.get("key"):
        return step["key"]
    index = step.get("index")
    return str(index) if isinstance(index, int) and not isinstance(index, bool) else None


def _post_as_approver(url: str, body: dict) -> httpx.Response:
    """HZ-790: a POST that proves itself the way wizard._approve_gate does —
    WA_APPROVAL_SECRET plus the sender's jid, which the server checks against
    its approver list. Callers check the secret is set first."""
    return httpx.post(url, json=body, headers={"x-wa-approval-secret": config.WA_APPROVAL_SECRET}, timeout=15)


def _note_via_whatsapp(base_url: str, item_id: str, gate: str, note: str, sender: str, sender_jid: str) -> str:
    """HZ-790: saves a note on an item parked at a gate. It only queues for the
    next dispatch; it never approves or moves the gate. `gate` is the step the
    snapshot showed, so a note on an item that has moved on is refused, not
    saved on a later gate. Returns one reply line."""
    if not config.WA_APPROVAL_SECRET:
        return f"✗ note for {item_id} not sent (the approval credential isn't configured on this host)"
    try:
        res = _post_as_approver(
            f"{base_url}/api/items/{item_id}/gates/{gate}/note-via-whatsapp",
            {"message": note, "senderJid": sender_jid, "sender": sender[:120]},
        )
    except httpx.HTTPError as exc:
        log(f"note-via-whatsapp for {item_id} errored: {exc}")
        return f"✗ note for {item_id} failed (Horizon unreachable)"
    if res.status_code == 200:
        return f"✓ note saved on {item_id} at its gate (it does not approve the gate)"
    error = _error_of(res)
    if res.status_code == 409 and error == "not_at_gate":
        return f"✗ {item_id} has moved on from that gate — nothing was saved; send it again"
    if res.status_code == 404:
        return f"✗ couldn't find {item_id}"
    if res.status_code == 403:
        return f"✗ {item_id}: this WhatsApp number isn't on Horizon's approver list"
    return f"✗ note for {item_id} failed ({error})"


def _priority_via_whatsapp(base_url: str, item_id: str, priority: str, sender: str, sender_jid: str) -> str:
    """HZ-790: /priority needs a login session the concierge does not have, so
    a priority change goes to priority-via-whatsapp. Returns one reply line."""
    if not config.WA_APPROVAL_SECRET:
        return f"✗ priority change for {item_id} failed (WhatsApp actions are not configured on this host)"
    try:
        res = _post_as_approver(
            f"{base_url}/api/items/{item_id}/priority-via-whatsapp",
            {"priority": priority, "senderJid": sender_jid, "sender": sender[:120]},
        )
    except httpx.HTTPError as exc:
        log(f"priority-via-whatsapp for {item_id} errored: {exc}")
        return f"✗ set_priority for {item_id} failed (Horizon unreachable)"
    if res.status_code == 200:
        return f"✓ {item_id} priority set to {priority}"
    if res.status_code == 404:
        return f"✗ couldn't find {item_id}"
    if res.status_code == 403:
        return f"✗ {item_id}: this WhatsApp number isn't on Horizon's approver list"
    return f"✗ priority change for {item_id} failed ({_error_of(res)})"


def _propose_change_set(
    farmd_url: str, project_id: int, action: dict, turn_id: str, snapshot: dict, *, credential: tuple[str, str]
) -> tuple[list[str], int | None]:
    """HZ-992: stores one change set for a Plan of the project, through
    farmd, and hands each held piece to its project's session. Returns the
    reply lines and the set's id. It never applies the set: the owner does,
    with a PIN. The write proves itself with the calling process's own
    credential, a (header, value) pair farmd checks, so no other local
    process can propose: the concierge's WA_APPROVAL_SECRET, or (HZ-1055) the
    web project agent's FARM_AGENT_SECRET. No default: each caller names its
    own, so a web turn can never send the WhatsApp one."""
    plan = action["item_id"]
    header, secret = credential
    if not secret:
        return [f"✗ change set for {plan} not proposed (the agent credential isn't configured on this host)"], None
    body = {name: action[name] for name in CHANGE_SET_FIELDS if name in action}
    body.update(plan=plan, source={"kind": "project-agent", "turnId": turn_id[:80]})
    try:
        res = httpx.post(
            f"{farmd_url}/internal/projects/{project_id}/change-sets",
            json=body,
            headers={header: secret},
            timeout=30,
        )
    except httpx.HTTPError as exc:
        log(f"propose_change_set for {plan} errored: {exc}")
        return [f"✗ change set for {plan} failed (Horizon unreachable)"], None
    if res.status_code == 404:
        return [f"✗ couldn't find {plan} in {_project_name(snapshot, project_id)}"], None
    if res.status_code not in (200, 201):
        return [f"✗ change set for {plan} failed ({_error_of(res)})"], None
    result = res.json()
    set_id = result.get("changeSetId")
    verb = "proposed" if result.get("created") else "already proposed (nothing changed since)"
    lines = [f"✓ change set #{set_id} for {plan} {verb} — waiting for your PIN"]
    by_project: dict[int, list[dict]] = {}
    for piece in result.get("held") or []:
        if isinstance(piece, dict) and isinstance(piece.get("project"), int) and piece["project"] != project_id:
            by_project.setdefault(piece["project"], []).append(piece)
    for other, pieces in by_project.items():
        drafts = ", ".join(f"draft {p.get('draft')} (repo {p.get('repo')})" for p in pieces)
        project_agent_inbox.enqueue(
            other,
            f"Project {_project_name(snapshot, project_id)}'s change set #{set_id} for Plan {plan} holds {drafts} "
            "for your project. It is held: nothing in your project was filed or changed.",
            "handoff",
        )
        lines.append(f"↪ {len(pieces)} piece(s) held for {_project_name(snapshot, other)} and handed to its agent")
    return lines, set_id


def _run_actions(
    actions: list[dict],
    base_url: str,
    farmd_url: str,
    *,
    snapshot: dict,
    project_id: int | None,
    turn_id: str,
    sender: str = "",
    sender_jid: str = "",
) -> tuple[list[str], int | None]:
    """execute_actions for the WhatsApp actions, then the turn's one
    propose_change_set. Returns the reply lines and the stored set's id."""
    proposals = [a for a in actions if a["type"] == "propose_change_set"]
    notes = execute_actions(
        [a for a in actions if a["type"] != "propose_change_set"],
        base_url,
        items=snapshot.get("items"),
        sender=sender,
        sender_jid=sender_jid,
    )
    set_id = None
    for action in proposals:
        if project_id is None:
            notes.append(f"✗ change set for {action['item_id']} not proposed — name the project it belongs to")
            continue
        lines, set_id = _propose_change_set(
            farmd_url, project_id, action, turn_id, snapshot, credential=("x-wa-approval-secret", config.WA_APPROVAL_SECRET)
        )
        notes += lines
    return notes, set_id


def _basis(item: dict | None) -> dict | None:
    updated = item.get("updatedAt") if item else None
    return {"updatedAt": updated} if isinstance(updated, str) and updated else None


def build_proposals(actions: list[dict], gate_options: list[dict], scoped: dict) -> tuple[list[dict], list[str]]:
    """HZ-1055: a web turn's set_priority and feedback actions and its gate
    offers, as proposals for the Agent screen — data, never run here. Returns
    the proposals and a note for each one dropped.

    Each is built by the script: the action's own validated fields, the rest
    from the scoped snapshot, and a label of the script's own words, never the
    model's text. Its basis is the item's updatedAt as the snapshot showed it;
    the owner's click sends it back as ifUpdatedAt, and the route refuses an
    item that has changed since. A gate offer is kept only while the snapshot
    shows the item parked at that very gate, by step key: the click opens
    that gate's own /move approval, PIN and all."""
    by_id = {str(it.get("id", "")).upper(): it for it in scoped.get("items") or [] if isinstance(it, dict)}
    proposals: list[dict] = []
    notes: list[str] = []

    def add(proposal: dict) -> None:
        proposals.append({"id": f"p{len(proposals) + 1}", **proposal})

    for action in actions:
        item = by_id.get(action["item_id"].upper())
        basis = _basis(item)
        if basis is None:
            notes.append(f"(dropped {action['type']} for {action['item_id']} — not in this turn's list of items)")
            continue
        common = {"type": action["type"], "itemId": item["id"], "title": str(item.get("title") or ""), "basis": basis}
        if action["type"] == "set_priority":
            add({**common, "priority": action["priority"], "fromPriority": item.get("priority"), "label": f"Set priority {action['priority']}"})
        else:
            add({**common, "message": action["message"], "label": "Send feedback"})
    offered: set[tuple[str, str]] = set()
    for opt in gate_options:
        item = by_id.get(opt["item_id"].upper())
        step_key = opt.get("step_key")
        basis = _basis(item)
        if basis is None or not step_key or _gate_ref(item) != step_key:
            notes.append(f"(dropped the approval offer for {opt['item_id']} — it is not waiting at that gate)")
            continue
        if (item["id"], step_key) in offered:
            continue
        offered.add((item["id"], step_key))
        step = item.get("currentStep") or {}
        add(
            {
                "type": "open_gate",
                "itemId": item["id"],
                "title": str(item.get("title") or ""),
                "stepKey": step_key,
                "gateLabel": str(step.get("label") or step_key),
                "label": "Open approval…",
                "basis": {**basis, "stepKey": step_key},
            }
        )
    return proposals[:MAX_PROPOSALS], notes


def execute_actions(
    actions: list[dict],
    base_url: str = HORIZON_URL,
    *,
    items: list[dict] | None = None,
    sender: str = "",
    sender_jid: str = "",
) -> list[str]:
    """Runs validated actions against the Node server; returns human-readable
    notes for the WhatsApp reply. Never raises — every outcome becomes a note.

    items is the snapshot the message was answered from: a feedback action on
    an item whose agent step is running there goes to retry-via-whatsapp
    (HZ-786), and one on an item parked at a gate to note-via-whatsapp
    (HZ-790), instead of /feedback. A priority change always goes to
    priority-via-whatsapp (HZ-790)."""
    by_id = {it.get("id"): it for it in items or [] if isinstance(it, dict)}
    notes: list[str] = []
    for action in actions:
        item_id = action["item_id"]
        if action["type"] == "set_priority":
            notes.append(_priority_via_whatsapp(base_url, item_id, action["priority"], sender, sender_jid))
            continue
        step_key = _running_agent_step(by_id.get(item_id))
        if step_key:
            notes.append(_retry_via_whatsapp(base_url, item_id, step_key, action["message"], sender, sender_jid))
            continue
        gate = _gate_ref(by_id.get(item_id))
        if gate:
            notes.append(_note_via_whatsapp(base_url, item_id, gate, action["message"], sender, sender_jid))
            continue
        try:
            res = httpx.post(
                f"{base_url}/api/items/{item_id}/feedback",
                json={"message": action["message"]},
                timeout=15,
            )
            if res.status_code == 200:
                body = res.json()
                if body.get("rerun"):
                    # The hidden side effect the architecture review
                    # flagged: feedback superseded an in-flight step.
                    notes.append(f"✓ feedback sent to {item_id} — it superseded the step that was running, which now re-runs with your note")
                else:
                    notes.append(f"✓ feedback queued for {item_id} (and mirrored to its GitHub issue)")
            elif res.status_code == 404:
                notes.append(f"✗ couldn't find {item_id}")
            else:
                notes.append(f"✗ feedback for {item_id} failed ({_error_of(res)})")
        except httpx.HTTPError as exc:
            log(f"action {action['type']} for {item_id} errored: {exc}")
            notes.append(f"✗ {action['type']} for {item_id} failed (Horizon unreachable)")
    return notes


def _error_of(res: httpx.Response) -> str:
    try:
        return str(res.json().get("error", res.status_code))
    except ValueError:
        return str(res.status_code)


# ---- per-message pipeline ----


def _fail(msg: Inbound, transport: Transport, state: ConciergeState, exc: Exception) -> None:
    log(f"message {msg.msg_id}: agent failed — {exc}")
    state.claim(msg)
    _send_safely(transport, msg.chat_jid, "Sorry — I hit an error handling that message. Nothing was changed; please try again.")


class InvalidReplyError(AgentError):
    """HZ-1057: the model answered, but neither its reply nor the one
    lossless retry could be read."""


def _why_invalid(text: str, rejected: list) -> str:
    """HZ-1058: the agent_reply_stats code for a reply the parser could not
    use: empty (no structured output came back), reply_missing (it parsed but
    validate_reply refused it) or not_json. Never the reply's text."""
    if not (text or "").strip():
        return "empty"
    return "reply_missing" if rejected else "not_json"


def run_reads(reads: list[dict], project_id: int, farmd_url: str = FARMD) -> str:
    """HZ-1063: runs a round's read actions through farmd and returns their
    results as one text block, at most READ_RESULTS_MAX_CHARS. Every URL is
    built from the turn's `project_id`; the model's item id is only a quoted
    path segment and its run id only an int, so neither can reach another
    project's route. Only GETs: a read never writes."""
    blocks: list[str] = []
    used = 0
    for read in reads[:MAX_READS_PER_ROUND]:
        a_type = read.get("type")
        if a_type == "read_run_log":
            run_id = read.get("run_id")
            if isinstance(run_id, bool) or not isinstance(run_id, int) or run_id <= 0:
                continue
            target = f"run {run_id}"
            path = f"/internal/projects/{project_id}/runs/{run_id}/log-tail"
        elif a_type in READ_PATHS:
            item_id = str(read.get("item_id", "")).strip()
            if not item_id or len(item_id) > ITEM_ID_MAX:
                continue
            target = item_id
            path = f"/internal/projects/{project_id}/items/{quote(item_id, safe='')}/{READ_PATHS[a_type]}"
        else:
            continue
        try:
            res = httpx.get(f"{farmd_url}{path}", timeout=15)
            body = res.json() if res.status_code == 200 else {"error": f"the read failed ({res.status_code})"}
        except (httpx.HTTPError, ValueError) as exc:
            log(f"{a_type} for {target} errored: {exc}")
            body = {"error": "the read failed (Horizon could not be reached)"}
        block = f"{a_type} {target}: {json.dumps(body, ensure_ascii=False)}"
        room = READ_RESULTS_MAX_CHARS - used
        if room <= 0:
            blocks.append(f"{a_type} {target}: (skipped — the read results limit was reached)")
            continue
        if len(block) > room:
            block = block[:room] + " …(cut at the read results limit)"
        blocks.append(block)
        used += len(block)
    return "\n".join(blocks)


def _keep_session(state: ConciergeState, project_id: int | None, channel: str, started_at: float | None, prompt: str, raw: dict) -> None:
    """Saves the call's session id and, on the web channel, its size
    (HZ-1060). A web turn that started before the owner's latest "New
    conversation" saves neither, so a turn in flight never brings the old
    session back."""
    if channel != CHANNEL_WEB or project_id is None:
        state.save_session(raw.get("session_id"), project_id, channel)
        return
    if started_at is not None and project_agent_inbox.last_reset_at(project_id) > started_at:
        log(f"project {project_id}: a new conversation started during this turn; its session is not kept")
        return
    state.save_session(raw.get("session_id"), project_id, channel)
    project_agent_session.record_call(project_id, raw.get("usage"), raw.get("num_turns"), prompt, str(raw.get("result") or ""))


def _ask_model(
    prompt: str,
    state: ConciergeState,
    project_id: int | None,
    fence: dict,
    channel: str = CHANNEL_WHATSAPP,
    started_at: float | None = None,
    fresh: bool = False,
    *,
    farmd_url: str = FARMD,
    reads: bool = False,
    project: str | None = None,
):
    """One resumed model call in the project's session on `channel` (the
    shared one for None), with one lossless retry. Returns ((reply, actions,
    notes, gate_options), parse_notes, owner_actions); raises when no valid
    reply came back.

    HZ-1061: `fresh` (a web turn carrying Horizon's stored thread) resumes
    no session and saves none, so the project's session file is untouched.

    HZ-1063: with `reads` (a project turn), a reply that asks for read
    actions is answered: they run with the turn's project id and the same
    session is asked again with their results, at most MAX_READ_ROUNDS
    times. A fresh turn's read rounds resume the session its own first call
    started, which is never saved. Each round's reply gets its own lossless
    retry; a read round never spends it. Only the last reply's actions are
    returned, reads removed.

    HZ-1058: every call carries REPLY_SCHEMA. The turn is counted in
    agent_reply_stats under `channel`: each reply that took a retry or
    failed it is one invalid reply. A call that raised before any reply came
    back (usage limit, exhaustion) is no reply and is not counted.

    HZ-1062: each model call holds one of the farm's agent_cap() slots."""

    def session_id():
        return None if fresh else state.session_id(project_id, channel)

    def save(raw: dict, sent: str) -> None:
        if not fresh:
            _keep_session(state, project_id, channel, started_at, sent, raw)

    def call(sent: str, resume: str | None) -> dict:
        with model_slot():
            raw = run_agent(
                sent,
                agent=CONCIERGE_MODEL_AGENT,
                session_id=resume,
                append_system=ROLE_PROMPT,
                cwd=fence.get("cwd"),
                add_dirs=fence.get("add_dirs"),
                allowed_tools=fence.get("allowed_tools"),
                disallowed_tools=fence.get("disallowed_tools"),
                json_schema=REPLY_SCHEMA,
            )
        save(raw, sent)
        return raw

    allowed = PROJECT_TURN_ACTIONS if reads and project_id is not None else ALLOWED_ACTIONS
    parse_notes: list[str] = []
    asked: list[dict] = []
    turn_session = None
    # What the stats need: why each round's reply took its retry, and for the
    # current round each reply validate_reply refused since the last reset
    # and the retried reply.
    whys: list[str] = []
    tries: dict = {"why": None, "retried": None}
    rejected: list[bool] = []
    # HZ-1057: what run_agent raised inside a retry, so it is not read as an
    # invalid reply.
    model_failures: list[Exception] = []

    def validate(parsed):
        try:
            return validate_reply(parsed, allowed), owner_actions_of(parsed)
        except AgentError:
            rejected.append(True)
            raise

    try:
        for round_ in range(MAX_READ_ROUNDS + 1):
            sent = prompt
            resume = session_id()
            if round_ > 0:
                sent = f"Read results:\n{run_reads(asked, project_id, farmd_url)}\n\nAnswer the owner's message from these results."
                resume = turn_session if fresh else resume
            reply_raw = call(sent, resume)
            turn_session = reply_raw.get("session_id")
            tries = {"why": None, "retried": None}
            rejected.clear()

            # The session save stays inside the closure, where it was before the
            # parse path moved into agent_runner — session continuity across the
            # retry is unchanged. validate_reply is handed to the helper rather
            # than called after it so a reply that parses but is missing 'reply'
            # still takes the lossless retry, as it always has.
            def retry_once(retry_prompt: str, sent: str = sent, in_turn: bool = fresh and round_ > 0, first: str = reply_raw["result"]) -> str:
                log("invalid concierge reply; retrying once")
                tries["why"] = _why_invalid(first, rejected)
                whys.append(tries["why"])
                rejected.clear()
                try:
                    with model_slot():
                        retry = run_agent(
                            retry_prompt,
                            agent=CONCIERGE_MODEL_AGENT,
                            session_id=turn_session if in_turn else session_id(),
                            append_system=ROLE_PROMPT,
                            cwd=fence.get("cwd"),
                            add_dirs=fence.get("add_dirs"),
                            allowed_tools=fence.get("allowed_tools"),
                            disallowed_tools=fence.get("disallowed_tools"),
                            json_schema=REPLY_SCHEMA,
                        )
                except Exception as exc:
                    model_failures.append(exc)
                    raise
                save(retry, sent)
                tries["retried"] = retry["result"]
                return retry["result"]

            # HZ-1057: only a reply that will not parse is an InvalidReplyError.
            # A model failure inside the retry propagates unchanged
            # (parse_agent_reply never catches what retry() raises), so it
            # stays a model error.
            try:
                ((reply, actions, notes, gate_options), owner_actions), more = parse_agent_reply(
                    reply_raw["result"], retry_once, validate=validate
                )
            except (AgentError, json.JSONDecodeError) as exc:
                if any(exc is failed for failed in model_failures):
                    raise
                raise InvalidReplyError(str(exc)) from exc
            parse_notes = parse_notes + more
            asked = [a for a in actions if a["type"] in READ_ACTIONS]
            if not asked:
                break
    except Exception as exc:
        # A retried reply broke too — or a call raised after an earlier reply
        # was already invalid. A failure before any retry has no invalid reply.
        if whys:
            broke = tries["retried"] is not None and not isinstance(exc, AgentExhaustedError)
            retry_why = _why_invalid(tries["retried"], rejected) if broke else None
            agent_reply_stats.record_turn(
                channel, project=project, why=whys[0], retry_why=retry_why, failed=True, later_invalid=len(whys) - 1
            )
        raise
    agent_reply_stats.record_turn(channel, project=project, why=whys[0] if whys else None, later_invalid=max(len(whys) - 1, 0))
    left = [a for a in actions if a["type"] in READ_ACTIONS]
    if left:
        notes = notes + [f"(dropped {a['type']} — at most {MAX_READ_ROUNDS} read rounds per turn)" for a in left]
        actions = [a for a in actions if a["type"] not in READ_ACTIONS]
    return (reply, actions, notes, gate_options), parse_notes, owner_actions


def _stats_project(snapshot: dict, project_id: int | None) -> str | None:
    """The project name agent_reply_stats records; None for the shared session."""
    return None if project_id is None else _project_name(snapshot, project_id)


def process_message(
    msg: Inbound,
    transport: Transport,
    state: ConciergeState,
    base_url: str = HORIZON_URL,
    farmd_url: str = FARMD,
) -> None:
    try:
        fetched = fetch_snapshot(farmd_url)
        route = concierge_routing.plan(msg.text, fetched)
    except Exception as exc:
        _fail(msg, transport, state, exc)
        return
    if route.reply is not None:
        # HZ-209: no project named with several enabled, or only a disabled
        # one named. Answered by the script: no model call, no action, no
        # gate choice offered.
        state.claim(msg)
        log(f"message {msg.msg_id}: answered without the model — {route.reply[:80]!r}")
        _send_safely(transport, msg.chat_jid, route.reply)
        return

    try:
        project_id = concierge_routing.session_project_id(route, fetched)
        extra, refusals = scoped_context(project_id, msg.text, fetched, farmd_url)
        # HZ-1015: detail goes into the snapshot the prompt reads, not `fetched`.
        prompt = build_prompt(msg, with_named_details(route.snapshot, msg.text, project_id, farmd_url), extra)
        # HZ-1058: owner actions are for HZ-1055's one-click approval; a turn never runs them.
        (reply, actions, notes, gate_options), parse_notes, _owner_actions = _ask_model(
            prompt, state, project_id, tool_fence(project_id, fetched), CHANNEL_WHATSAPP, project=_stats_project(fetched, project_id)
        )
    except Exception as exc:
        _fail(msg, transport, state, exc)
        return
    notes = refusals + notes
    if route.item_ids is not None:
        # The script picked the project; anything the model emits for an item
        # outside it is dropped, whatever the model inferred.
        actions, gate_options, dropped = concierge_routing.filter_to_items(actions, gate_options, route.item_ids)
        notes = notes + dropped
    if route.note:
        notes = notes + [route.note]

    # Claim before executing: a crash from here on can not replay actions.
    state.claim(msg)
    # HZ-157: a repaired reply is LOGGED as well as texted. The concierge has
    # no run output line and no artifact — the two surfaces the other callers
    # stamp — so without this the session log would show a clean turn for a
    # reply whose bytes the parser had to change. The text below is the note's
    # other surface; neither one alone is enough.
    #
    # Only a note from a repair rung is LABELLED a repair. The other note this
    # channel can carry (FIRST_OBJECT_NOTE) says which lossless attempt parsed
    # the reply and no byte was edited — logging that as "repaired" would claim
    # a byte change that never happened, which is the same kind of misreport as
    # hiding one.
    for note in parse_notes:
        what = "reply was repaired to parse" if note in REPAIR_NOTES else "parser note"
        log(f"message {msg.msg_id}: {what} — {note}")
    # Appended last, after the action results, and a no-op when empty.
    results, _set_id = _run_actions(
        actions,
        base_url,
        farmd_url,
        snapshot=route.snapshot,
        project_id=project_id,
        turn_id=f"wa {msg.msg_id}",
        sender=wizard.sender_label(msg.sender_jid),
        sender_jid=msg.sender_jid,
    )
    notes = results + notes + parse_notes
    # Remembers this sender's numbered choices (or clears stale ones) so a
    # later bare-number reply from them resolves deterministically.
    wizard.offer_gate_choices(msg.chat_jid, msg.sender_jid, gate_options, state.choice_store)
    text = reply if not notes else reply + "\n" + "\n".join(notes)
    _send_safely(transport, msg.chat_jid, text)


def classify_failure(exc: BaseException) -> str:
    """HZ-1057: the stable cause code (project_agent_inbox.CAUSES) of a
    failed web or hand-off turn. Order matters: a connection that is refused
    or times out while connecting is a down farmd, not a slow snapshot, so it
    is checked before the general timeout; and only fetch_snapshot lets an
    httpx error out of process_turn's try — the other reads swallow theirs."""
    if isinstance(exc, InvalidReplyError):
        return project_agent_inbox.INVALID_REPLY
    if isinstance(exc, (httpx.ConnectError, httpx.ConnectTimeout)):
        return project_agent_inbox.AGENT_NOT_RUNNING
    if isinstance(exc, httpx.HTTPStatusError) and exc.response.status_code in (502, 503):
        # farmd answers 502 when the server is down or deploying; farmd itself
        # restarting answers 502/503 through the proxy.
        return project_agent_inbox.AGENT_NOT_RUNNING
    if isinstance(exc, httpx.TimeoutException):
        return project_agent_inbox.SNAPSHOT_TIMEOUT
    return project_agent_inbox.MODEL_ERROR


def process_turn(turn: dict, state: ConciergeState, base_url: str = HORIZON_URL, farmd_url: str = FARMD) -> None:
    """HZ-992: one inbox turn in its project's session. HZ-1055: a web turn
    proposes; only the owner's click acts. Its set_priority, feedback and
    gate offers come back on the turn as proposals (build_proposals) for the
    Agent screen to show as buttons — nothing here runs them, and no WhatsApp
    route or credential is ever used. Its one write is propose_change_set,
    proved with the web agent's own FARM_AGENT_SECRET, which only stores a set
    for the owner's PIN. A hand-off turn runs and proposes nothing: it only
    puts the held piece in the receiving session's history. HZ-1062: the
    caller, a ProjectLanes worker, holds its project's lock."""
    project_id, turn_id = turn["projectId"], turn["turnId"]
    # Claimed atomically before the model call (HZ-1062), with this process's
    # pid and commit (HZ-1056): a turn another worker or process holds is
    # skipped, and a relaunch that stops this one mid-turn fails the turn —
    # it is never run a second time.
    if not project_agent_inbox.claim(project_id, turn_id, {"pid": os.getpid(), "commit": RUNNING["commit"]}):
        return
    log(f"processing {turn['source']} turn {turn_id} for project {project_id}")
    started_at = time.time()
    rolled_over_at = None
    try:
        snapshot = fetch_snapshot(farmd_url)
        project = next((p for p in concierge_routing.enabled_projects(snapshot) if p.get("id") == project_id), None)
        if project is None:
            # A disabled project's agent does not run, so it is stored as
            # agent_not_running; Farm health counts it with deploy outages.
            project_agent_inbox.fail(project_id, turn_id, project_agent_inbox.AGENT_NOT_RUNNING)
            return
        scoped = concierge_routing.scope_snapshot(snapshot, {project_id})
        # A hand-off's text is the script's own, naming the sending Plan; only
        # the owner's text is checked for another project's item or repo.
        extra, refusals = ([], []) if turn["source"] == "handoff" else scoped_context(project_id, turn["text"], snapshot, farmd_url)
        # HZ-1015: a named closed item joins `scoped`, so it is listed and may
        # be acted on, as when the snapshot carried closed items.
        scoped = with_named_details(scoped, turn["text"], project_id, farmd_url)
        # HZ-1061: a web turn with Horizon's stored thread runs fresh; one
        # without (an older server) and every hand-off resume the session.
        fresh = turn["source"] == "web" and turn.get("history") is not None
        if fresh:
            # HZ-1060: the thread is this turn's whole context, so past the
            # rollover size its oldest turns are left out (compacted).
            kept, omitted = project_agent_session.fit_history(turn["history"])
            if omitted:
                log(f"turn {turn_id}: compacted project {project_id}'s thread, {omitted} oldest turns left out")
                rolled_over_at = time.time()
                turn = {**turn, "history": kept, "historyOmitted": omitted}
        elif project_agent_session.needs_rollover(project_id):
            # HZ-1060: the session is near the context limit, so this turn
            # starts a fresh one, given the last few turns as text.
            log(f"turn {turn_id}: rolled over project {project_id} at {project_agent_session.context_tokens(project_id)} tokens")
            project_agent_session.reset_web_session(project_id)
            rolled_over_at = time.time()
            extra = [*carry_over(project_id), *extra]
        prompt = build_turn_prompt(turn, project, scoped, extra)
        # HZ-1058: the reply's proposed_owner_actions are only returned; a
        # turn never runs them (HZ-1055's proposals come from build_proposals).
        (reply, actions, notes, gates), parse_notes, _owner_actions = _ask_model(
            prompt,
            state,
            project_id,
            tool_fence(project_id, snapshot),
            CHANNEL_WEB,
            started_at,
            fresh=fresh,
            farmd_url=farmd_url,
            reads=True,
            project=project.get("name"),
        )
    except Exception as exc:
        # The exception is logged for operators only; the turn stores a code
        # and its fixed text, never exception text.
        code = classify_failure(exc)
        log(f"turn {turn_id} for project {project_id}: agent failed — {exc} [{code}]")
        project_agent_inbox.fail(project_id, turn_id, code)
        return
    dropped: list[str] = []
    if turn["source"] == "handoff":
        dropped += [f"(dropped {a['type']} — a hand-off turn runs no action)" for a in actions]
        actions, gates = [], []
    actions, gates, outside = concierge_routing.filter_to_items(actions, gates, {it["id"] for it in scoped["items"]})
    proposals, unproposed = build_proposals([a for a in actions if a["type"] in PROPOSED_ACTIONS], gates, scoped)
    for note in parse_notes:
        log(f"turn {turn_id}: parser note — {note}")
    results: list[str] = []
    set_id = None
    for action in [a for a in actions if a["type"] == "propose_change_set"]:
        lines, set_id = _propose_change_set(
            farmd_url, project_id, action, turn_id, snapshot, credential=("x-farm-agent-secret", config.FARM_AGENT_SECRET)
        )
        results += lines
    project_agent_inbox.finish(
        project_id, turn_id, reply, results + refusals + notes + dropped + outside + unproposed + parse_notes, set_id, rolled_over_at, proposals
    )


def carry_over(project_id: int) -> list[str]:
    """HZ-1060: what a rolled-over session is told of the conversation so
    far — the last 3 answered web turns since the owner's latest "New
    conversation", as text, at most config.FARM_AGENT_CARRYOVER_CHARS. Not a
    model summary: the script writes it. Empty when there is nothing to carry."""
    lines: list[str] = []
    budget = config.FARM_AGENT_CARRYOVER_CHARS
    for turn in project_agent_inbox.recent_done(project_id, project_agent_inbox.last_reset_at(project_id)):
        for who, text in (("Owner", turn.get("text")), ("Agent", turn.get("reply"))):
            lines.append(f"{who}: {' '.join(str(text or '').split())}")
    text = "\n".join(lines)
    if not text:
        return []
    if len(text) > budget:
        # Keep the latest turns: cut from the front.
        text = "…" + text[-(budget - 1) :]
    return ["Earlier in this conversation (carried over from a session that reached its size limit):", *text.split("\n")]


class _FifoLock:
    """A ticket lock: waiters get it in arrival order. A plain Lock is not
    fair — a thread could take a project's lock again ahead of a turn
    already waiting for it."""

    def __init__(self):
        self._cond = threading.Condition()
        self._next = 0
        self._serving = 0

    def __enter__(self):
        with self._cond:
            ticket = self._next
            self._next += 1
            self._cond.wait_for(lambda: self._serving == ticket)
        return self

    def __exit__(self, *exc):
        with self._cond:
            self._serving += 1
            self._cond.notify_all()


_PROJECT_LOCKS: dict[int, _FifoLock] = {}
_PROJECT_LOCKS_GUARD = threading.Lock()


def project_lock(project_id: int) -> _FifoLock:
    """HZ-1062: the project's lock, one per process, so every lane set in the
    process (the dispatcher's, a --once drain's) shares it."""
    with _PROJECT_LOCKS_GUARD:
        return _PROJECT_LOCKS.setdefault(int(project_id), _FifoLock())


# HZ-1062: thread ownership, in the web project agent.
#  - Its ConciergeState has no transport: no cursor, wizard or choice writes.
#  - A project's web session files (project_agent_session): only under that
#    project's project_lock. WhatsApp keeps its own session file, in its own
#    process (HZ-1060).
#  - Lock order is always project lock, then model slot (_ask_model), never
#    the reverse, so the two cannot deadlock.
#  - The pool has `cap` workers for `cap` slots that the concierge's one
#    serial WhatsApp thread shares; a worker waits for a slot the concierge
#    holds for one call at most.
class ProjectLanes:
    """One lane per project over the inbox: turns of one project run one at
    a time in queuedAt order; turns of different projects run side by side,
    at most `cap` at once. Every inbox turn runs through _run_next, whose
    process_turn claims it before the model call."""

    def __init__(self, state: ConciergeState, cap: int, base_url: str = HORIZON_URL, farmd_url: str = FARMD):
        self.state = state
        self.base_url = base_url
        self.farmd_url = farmd_url
        self._pool = ThreadPoolExecutor(max_workers=max(1, int(cap)), thread_name_prefix=LANE_THREAD_PREFIX)
        self._guard = threading.Condition()
        self._queues: dict[int, deque] = {}
        self._active: set[int] = set()
        self._queued: set[str] = set()
        self._errors: list[Exception] = []
        self._stopping = threading.Event()
        self._dispatcher: threading.Thread | None = None

    def dispatch_once(self) -> int:
        """Queues each pending turn not already in a lane; starts the lane of
        each project with work and no running turn. Returns how many turns it
        queued."""
        if draining():
            return 0  # HZ-1056: left pending for the relaunched agent
        # HZ-1057: a turn past its limit is stored as no_reply before the drain.
        project_agent_inbox.expire_stale()
        turns = project_agent_inbox.pending()
        queued = 0
        with self._guard:
            for turn in turns:
                if turn["turnId"] in self._queued:
                    continue
                self._queued.add(turn["turnId"])
                lane = self._queues.setdefault(int(turn["projectId"]), deque())
                lane.append(turn)
                if len(lane) > 1 and float(lane[-2].get("queuedAt") or 0) > float(turn.get("queuedAt") or 0):
                    self._queues[int(turn["projectId"])] = deque(sorted(lane, key=lambda t: float(t.get("queuedAt") or 0)))
                queued += 1
            starting = [pid for pid, lane in self._queues.items() if lane and pid not in self._active]
            self._active.update(starting)
        for pid in starting:
            self._submit(pid)
        return queued

    def _submit(self, project_id: int) -> None:
        try:
            self._pool.submit(self._run_next, project_id)
        except RuntimeError:  # the pool is shut down: stop() ran
            with self._guard:
                self._active.discard(project_id)
                self._guard.notify_all()

    def _run_next(self, project_id: int) -> None:
        """Runs ONE turn of the project, then hands the lane back to the pool
        — one turn per submit keeps the pool fair across projects. Whatever
        happens, the lane moves on: an error is logged and kept for
        poll_inbox_once, never left to stall the project."""
        with self._guard:
            lane = self._queues.get(project_id)
            turn = lane.popleft() if lane else None
        try:
            # HZ-1056: a drain leaves the turn unclaimed for the relaunched agent.
            if turn is not None and not self._stopping.is_set() and not draining():
                with project_lock(project_id):
                    process_turn(turn, self.state, self.base_url, self.farmd_url)
        except Exception as exc:
            log(f"turn {turn['turnId'] if turn else '?'} for project {project_id}: lane error — {exc!r}")
            with self._guard:
                self._errors.append(exc)
        finally:
            with self._guard:
                if turn is not None:
                    self._queued.discard(turn["turnId"])
                more = bool(self._queues.get(project_id)) and not self._stopping.is_set()
                if not more:
                    self._active.discard(project_id)
                    self._queues.pop(project_id, None)
                self._guard.notify_all()
            if more:
                self._submit(project_id)

    def wait_idle(self, wait_s: float | None = None) -> bool:
        """True once no lane has a turn queued or running."""
        with self._guard:
            return self._guard.wait_for(lambda: not self._active, wait_s)

    def take_error(self) -> Exception | None:
        """The first error a lane hit since the last call, cleared."""
        with self._guard:
            errors, self._errors = self._errors, []
        return errors[0] if errors else None

    def start_dispatcher(self) -> threading.Thread:
        def loop():
            while not self._stopping.wait(DISPATCH_TICK_S):
                try:
                    self.dispatch_once()
                except Exception as exc:
                    log(f"project agent dispatcher error: {exc!r}")

        self._dispatcher = threading.Thread(target=loop, name=DISPATCH_THREAD, daemon=True)
        self._dispatcher.start()
        return self._dispatcher

    def stop(self, wait_s: float = 10) -> None:
        """Ends the dispatcher and the pool. A running turn finishes; a queued
        one stays unclaimed in the inbox for the next start."""
        self._stopping.set()
        if self._dispatcher is not None:
            self._dispatcher.join(wait_s)
        self._pool.shutdown(wait=True, cancel_futures=True)


def poll_inbox_once(
    state: ConciergeState, base_url: str = HORIZON_URL, farmd_url: str = FARMD, lanes: ProjectLanes | None = None
) -> int:
    """Runs every pending inbox turn through the lanes and waits for them;
    returns how many it queued. With no lanes passed it builds short-lived
    ones. Re-raises the first error a lane hit, as the turns' own caller."""
    own = lanes is None
    lanes = lanes or ProjectLanes(state, agent_cap(), base_url, farmd_url)
    try:
        queued = lanes.dispatch_once()
        lanes.wait_idle()
        error = lanes.take_error()
        if error is not None:
            raise error
        return queued
    finally:
        if own:
            lanes.stop()


def _send_safely(transport: Transport, chat_jid: str, text: str) -> None:
    # The message is already claimed — a failed send is logged, never retried
    # with re-executed actions.
    try:
        transport.send(chat_jid, text)
    except TransportError as exc:
        log(f"send to {chat_jid} failed: {exc}")


def poll_messages_once(
    transport: Transport, state: ConciergeState, base_url: str = HORIZON_URL, farmd_url: str = FARMD
) -> int:
    """One WhatsApp poll pass; returns how many messages went through the
    agent. Inbox turns are never drained here (HZ-1055, HZ-1062)."""
    handled = 0
    for msg in transport.fetch_new(state.cursor):
        if draining():
            break  # unclaimed, so the cursor stays put for the relaunched agent
        if state.is_processed(msg.msg_id):
            state.claim(msg)  # advance the cursor past an already-done message
            continue
        if not msg.text.strip():
            state.claim(msg)  # media/empty — nothing to interpret
            continue
        if not chat_allowed(msg.chat_jid):
            state.claim(msg)  # unlisted group — not our channel, stay silent
            continue
        if not sender_allowed(msg.sender_jid):
            log(f"dropping message {msg.msg_id} from non-allowlisted sender {normalize_jid(msg.sender_jid)}")
            state.claim(msg)
            continue
        # Deterministic, non-LLM turns first: an Autopilot command, an item
        # wizard step or a bare numeric gate-approval reply never reaches Claude.
        if autopilot_command.try_handle(msg, transport, state, base_url):
            handled += 1
            continue
        if wizard.try_handle_item_wizard(msg, transport, state.wizard_store, state, base_url, farmd_url):
            handled += 1
            continue
        if wizard.try_handle_gate_choice(msg, transport, state.choice_store, state, base_url):
            handled += 1
            continue
        log(f"processing {msg.msg_id} from {normalize_jid(msg.sender_jid)}: {msg.text[:80]!r}")
        process_message(msg, transport, state, base_url, farmd_url)
        handled += 1
    return handled


def poll_turns_once(transport: Transport, state: ConciergeState) -> None:
    """One pass of the concierge loop: WhatsApp only. HZ-1055: the Agent
    screen's turns are the web project agent's (farm/project_agent.py)."""
    try:
        poll_messages_once(transport, state)
    except TransportError as exc:
        log(f"transport error (bridge down or re-pair needed?): {exc}")
    except Exception as exc:
        log(f"poll error: {exc}")


def make_transport() -> Transport:
    if config.FARM_WA_TRANSPORT == "mcp_bridge":
        if not config.WA_DB_PATH:
            raise SystemExit("WA_DB_PATH must point at the whatsapp-mcp bridge's messages.db (see farm/README.md)")
        from .whatsapp.mcp_bridge import BridgeTransport

        return BridgeTransport(config.WA_DB_PATH, config.WA_BRIDGE_URL, command_chats=set(config.FARM_WA_GROUP_JIDS))
    raise SystemExit(
        f"unknown FARM_WA_TRANSPORT '{config.FARM_WA_TRANSPORT}' (cloud_api arrives with the Option B cutover)"
    )


def main() -> None:
    parser = argparse.ArgumentParser()
    # HZ-209: one concierge serves every enabled project. --project is the
    # farm's project, logged only; --legacy-slug names the per-project state
    # an older concierge left, copied to the shared key once.
    parser.add_argument("--project", default="")
    parser.add_argument("--legacy-slug", default="")
    parser.add_argument("--once", action="store_true", help="one poll pass and exit (testing)")
    args = parser.parse_args()

    # HZ-140: this process is the one agent session granted a gate-approving
    # credential, and the next thing it does is run a model over WhatsApp text
    # a stranger can write. config.py captured the value at import; drop the
    # name here, before any model is spawned, so the child cannot inherit it.
    # Names only — never the value. See farm/credentials.py for why the
    # provider seam's env= can't cover this on its own (the SDK runner merges
    # options.env over os.environ, so it can override a name but not remove it).
    dropped = credentials.drop_from_process_environ()
    if dropped:
        log(f"dropped from this process's environment before running any model: {', '.join(dropped)}")

    ensure_dirs()
    # HZ-1055: WhatsApp only. farmd launches this process with WhatsApp on;
    # the Agent screen's turns are farm/project_agent.py's either way.
    if not config.FARM_WA_ENABLED:
        raise SystemExit("FARM_WA_ENABLED is off — the concierge serves WhatsApp only (the Agent screen runs farm.project_agent)")
    if not config.FARM_WA_ALLOWED_JIDS:
        # Deny-all would just burn polls; refuse to start so the
        # misconfiguration is visible in the tmux pane and the log.
        raise SystemExit("FARM_WA_ALLOWED_JIDS is empty — set the allowlist before enabling the concierge")
    transport = make_transport()
    # HZ-1056: what this process loaded, for farmd to compare with the
    # checkout when a deploy restarts it.
    RUNNING["key"] = agent_version.WHATSAPP
    loaded = agent_version.Loaded(agent_version.WHATSAPP, files=(ROLE_PATH,))
    RUNNING["commit"] = loaded.commit
    migrated = migrate_legacy_state(slugify(args.legacy_slug) if args.legacy_slug else "")
    if migrated:
        log(f"copied legacy concierge state from '{args.legacy_slug}': {', '.join(p.name for p in migrated)}")
    state = ConciergeState(CONCIERGE_KEY, transport)
    # HZ-1062: this process's calls take the farm's shared model slots too.
    cap = agent_cap()
    configure_model_slots(cap)
    log(
        f"concierge up for every enabled project (farm project '{args.project}', cursor {state.cursor}, "
        f"poll every {config.FARM_WA_POLL_S}s, at most {cap} model calls at once on the farm)"
    )

    while True:
        if draining():
            log("drained for a code update — exiting; farmd relaunches the agent on the new code")
            return 0
        poll_turns_once(transport, state)
        loaded.refresh()
        if args.once:
            return
        time.sleep(config.FARM_WA_POLL_S)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        log("interrupted — exiting (farmd's watchdog will restart this agent)")
        sys.exit(130)
