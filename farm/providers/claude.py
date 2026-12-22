"""The Claude provider (HZ-5, moved verbatim under the provider seam by HZ-83).

Default path: the Python Agent SDK (`claude-agent-sdk`) drives the local
`claude` binary and yields typed events as the model works — each one is
printed to stdout, which IS the tmux pane (and, via farmd's pipe-pane, the
run's log file that the UI tails). Session continuity still comes from
`resume=<session_id>`; scripts stay in control of the flow.

Rollback lever: FARM_RUNNER=subprocess restores the old silent
`claude -p --output-format json` subprocess path, with the prompt on stdin.
This is
independent of FARM_PROVIDER (farm/agent_runner.py) — it only chooses how
*this* provider talks to `claude`, not which provider runs.

Cost guardrail (HZ-5 success metric): refuses to run when ANTHROPIC_API_KEY
is set, unless metered billing is explicitly opted in with an enforced cap
(HZ-83 — see farm/providers/base.py) — every call otherwise rides the
logged-in `claude` subscription, never API billing.
"""

import asyncio
import dataclasses
import json
import os
import re
import subprocess
import sys
from datetime import datetime, timezone

from domain.py import reasons

from ..config import CLAUDE_BIN, FARM_RUNNER, MAX_TURNS, STEP_TIMEOUT_S
from ..credentials import without_gate_credentials
from .base import (
    AgentError,
    AgentExhaustedError,
    AgentMessageTooLargeError,
    AgentModelUnavailableError,
    AgentUsageLimitedError,
    assert_metered_billing_authorized,
    brief,
    decode_partial,
    iso_utc,
    metered_billing_opted_in,
    normalize_usage,
    reset_from_text,
)

SUPPORTS_RESUME = True
# HZ-158: yes — see AgentExhaustedError's docstring in providers/base.py.
RESUMES_AFTER_EXHAUSTION = True
# HZ-447: --disallowedTools / disallowed_tools are passed through on both paths.
ENFORCES_DENY_RULES = True
# HZ-771: --add-dir / add_dirs are passed through on both paths.
READS_ADD_DIRS = True
# HZ-930: --plugin-dir / plugins load local plugin folders on both paths.
READS_PLUGIN_DIRS = True
# HZ-1058: --json-schema / output_format hold the final reply to a JSON schema
# on both paths (the CLI's structured output).
ACCEPTS_JSON_SCHEMA = True
# HZ-1119: no_tools runs with no tools at all — `--tools ""` on the CLI,
# tools=[] on the SDK — or refuses. A tenant's design round needs it.
ENFORCES_NO_TOOLS = True
# How `claude --help` names the flag that sets the available tool list, and
# how long that read may take.
NO_TOOLS_FLAG = "--tools"
CLI_HELP_TIMEOUT_S = 30
_cli_tools_support: dict[str, bool] = {}
# The result subtype when the model's structured output never matched the
# schema. It is an invalid reply, not a failed run: the caller's one retry
# handles it, like a reply that does not parse.
STRUCTURED_OUTPUT_FAILED = "error_max_structured_output_retries"
# The CLI retries a reply that breaks the schema up to 5 times by default,
# inside one run. 1 means one attempt and no hidden retry, so the caller's
# single retry per turn is the only one (HZ-1058 guardrail).
STRUCTURED_OUTPUT_ENV = {"MAX_STRUCTURED_OUTPUT_RETRIES": "1"}
# Annotation keys a schema file carries that are not part of the reply's shape.
_SCHEMA_ANNOTATIONS = ("$schema", "$id", "$comment", "title")

# HZ-424: the SDK reads each CLI message into a buffer capped at 1 MB by
# default; one Read of a full-page screenshot overflows it and the reader dies.
# 16 MB fits those, and the env override is bounded so a typo can't remove the cap.
SDK_MAX_BUFFER_DEFAULT_BYTES = 16 * 1024 * 1024
SDK_MAX_BUFFER_CEILING_BYTES = 64 * 1024 * 1024
SDK_MAX_BUFFER_ENV = "FARM_SDK_MAX_BUFFER_BYTES"
# The SDK's own wording for the overflow (claude-agent-sdk's subprocess
# transport). The only error that maps to sdk_message_too_large.
_BUFFER_OVERFLOW_PHRASE = "exceeded maximum buffer size"
_BUFFER_SIZE_RE = re.compile(r"Buffer size (\d+) exceeds limit")


def wire_schema(json_schema: dict) -> dict:
    """The schema as the CLI gets it: the top-level annotations dropped, as
    they say nothing about the reply's shape. A precaution: on 2026-12-18 one
    fenced host run with `$schema`/`$comment`/`title` left in wrapped every
    attempt in a `response` string (a later one did not); no run without
    them did."""
    return {k: v for k, v in json_schema.items() if k not in _SCHEMA_ANNOTATIONS}


def _structured_result(structured, result_text: str) -> str:
    """The reply text: the structured output, as JSON, when the CLI returned
    one, else the result text as today."""
    return json.dumps(structured) if isinstance(structured, dict) else result_text


def sdk_max_buffer_bytes() -> int:
    """The SDK reader's per-message cap in bytes. Read at call time, like
    _selected_runner(). A value that isn't an integer in 1..64 MB falls back to
    the 16 MB default with one warning on stderr."""
    raw = os.environ.get(SDK_MAX_BUFFER_ENV)
    if raw is None or not raw.strip():
        return SDK_MAX_BUFFER_DEFAULT_BYTES
    try:
        value = int(raw.strip())
    except ValueError:
        value = None
    if value is None or not 0 < value <= SDK_MAX_BUFFER_CEILING_BYTES:
        shown = raw if len(raw) <= 32 else raw[:32] + "…"
        print(
            f"warning: {SDK_MAX_BUFFER_ENV}={shown!r} is not an integer in 1..{SDK_MAX_BUFFER_CEILING_BYTES}; "
            f"using the default {SDK_MAX_BUFFER_DEFAULT_BYTES} bytes",
            file=sys.stderr,
            flush=True,
        )
        return SDK_MAX_BUFFER_DEFAULT_BYTES
    return value


def _is_buffer_overflow(exc: BaseException) -> bool:
    """Whether exc is the SDK reader's buffer overflow. The SDK raises it as
    CLIJSONDecodeError, or as a plain Exception when it flattens the reader's
    error; only the wording tells it apart from a malformed line."""
    return _BUFFER_OVERFLOW_PHRASE in str(exc)


def _too_large(exc: BaseException, limit: int) -> AgentMessageTooLargeError:
    """A one-line error built from scratch: the SDK's text can carry the start
    of the oversized line (image data), so none of it is copied — only the
    sizes, which the SDK reports as numbers."""
    size = None
    original = getattr(exc, "original_error", None)
    match = _BUFFER_SIZE_RE.search(str(original)) if original is not None else None
    if match:
        size = int(match.group(1))
    sized = f" ({size} bytes)" if size is not None else ""
    return AgentMessageTooLargeError(
        f"{reasons.REASON['SDK_MESSAGE_TOO_LARGE']}: an SDK message{sized} exceeded the {limit}-byte reader limit "
        f"({SDK_MAX_BUFFER_ENV})"
    )


# HZ-422: Claude's usage-limit refusals. The CLI's subscription message is
# "Claude AI usage limit reached|<epoch seconds>"; an API rate limit names
# rate_limit_error or a 429; newer CLIs say "... limit reached ∙ resets <time>".
_USAGE_LIMIT_EPOCH_RE = re.compile(r"usage limit reached\|(\d{9,11})", re.IGNORECASE)
_RATE_LIMIT_RE = re.compile(r"rate_limit_error|\b429\b[^\n]*(?:rate|limit|too many requests)", re.IGNORECASE)
_LIMIT_RESETS_RE = re.compile(r"(?:limit reached|hit your (?:usage )?limit)[^\n]*\bresets?\b", re.IGNORECASE)


def _usage_limit(text: str | None) -> AgentUsageLimitedError | None:
    """The usage-limit error `text` reports, or None for any other failure.
    Read before anything is cut to 300 chars. A reset time that is missing or
    unparseable is None."""
    if not text:
        return None
    epoch = _USAGE_LIMIT_EPOCH_RE.search(text)
    if epoch:
        reset = iso_utc(datetime.fromtimestamp(int(epoch.group(1)), tz=timezone.utc))
        return AgentUsageLimitedError(f"claude usage limit reached (resets {reset})", reset_at=reset)
    if _RATE_LIMIT_RE.search(text):
        return AgentUsageLimitedError(f"claude rate limited: {text.strip()[:300]}", reset_at=reset_from_text(text))
    if _LIMIT_RESETS_RE.search(text):
        return AgentUsageLimitedError(f"claude usage limit: {text.strip()[:300]}", reset_at=reset_from_text(text))
    return None


_MODEL_UNAVAILABLE_RE = re.compile(
    r"model\s+[`'\"]?[a-z0-9][a-z0-9._-]*[`'\"]?\s+(?:was\s+)?not found|model\s+does not exist|unknown model|404\s+.*\bmodel\b",
    re.IGNORECASE,
)


def _model_unavailable(text: str | None) -> AgentModelUnavailableError | None:
    """The model-not-found refusal `text` reports, or None. Deliberately
    narrow: "Invalid API key" and usage-limit wording never match, so a
    provider-wide auth failure is never retried as a different model."""
    if not text:
        return None
    if _MODEL_UNAVAILABLE_RE.search(text):
        return AgentModelUnavailableError(f"claude model unavailable: {text.strip()[:300]}")
    return None


def assert_subscription_auth() -> None:
    """Refuse to run with ANTHROPIC_API_KEY present — the farm must use the
    logged-in `claude` subscription, never metered API billing (HZ-5) —
    unless FARM_ALLOW_METERED_BILLING opts in with an enforced spend cap
    (HZ-83)."""
    if not os.environ.get("ANTHROPIC_API_KEY", "").strip():
        return
    if not metered_billing_opted_in():
        raise AgentError(
            "ANTHROPIC_API_KEY is set — the farm runs on the logged-in claude "
            "subscription only (HZ-5 cost guardrail). Unset it and restart the farm, or opt "
            "in explicitly with FARM_ALLOW_METERED_BILLING=1 plus an enforced "
            "FARM_METERED_SPEND_CAP_USD (HZ-83)."
        )
    assert_metered_billing_authorized("claude")


def cli_supports_no_tools() -> bool:
    """HZ-1119: whether the installed `claude` CLI lists NO_TOOLS_FLAG in its
    --help, read once per binary and cached. A CLI that does not would ignore
    `--tools ""` and run with its default tools, so a no-tool run is refused.
    A help that cannot be read counts as no support, and is not cached."""
    if CLAUDE_BIN in _cli_tools_support:
        return _cli_tools_support[CLAUDE_BIN]
    try:
        proc = subprocess.run(
            [CLAUDE_BIN, "--help"], capture_output=True, text=True, timeout=CLI_HELP_TIMEOUT_S, env=without_gate_credentials()
        )
    except (OSError, subprocess.SubprocessError):
        return False
    supported = re.search(rf"(?m)^\s*{re.escape(NO_TOOLS_FLAG)}(?=\s|$)", proc.stdout or "") is not None
    _cli_tools_support[CLAUDE_BIN] = supported
    return supported


def _no_tools_conflict(allowed_tools, disallowed_tools, add_dirs, plugin_dirs) -> None:
    """A no-tool run takes no tool, deny rule, folder or plugin."""
    if allowed_tools or disallowed_tools or add_dirs or plugin_dirs:
        raise AgentError("a no-tool run takes no allowed_tools, disallowed_tools, add_dirs or plugin_dirs")


def _selected_runner() -> str:
    # Read at call time so a restarted agent (or a test) can flip runners
    # without re-importing config.
    return os.environ.get("FARM_RUNNER", FARM_RUNNER)


def run(
    prompt: str,
    *,
    session_id: str | None = None,
    append_system: str | None = None,
    cwd: str | None = None,
    model: str | None = None,
    max_turns: int = MAX_TURNS,
    timeout_s: int = STEP_TIMEOUT_S,
    allowed_tools: str | None = None,
    retry_fresh: bool = True,
    disallowed_tools: str | None = None,
    add_dirs: list[str] | None = None,
    plugin_dirs: list[str] | None = None,
    json_schema: dict | None = None,
    no_tools: bool = False,
) -> dict:
    """Returns {"result": <final text>, "session_id": <id>}.

    no_tools (HZ-1119) runs with no tools at all: `--tools ""` on the CLI,
    tools=[] on the SDK, and no MCP server either way (strict MCP config). A
    runner that cannot enforce it raises AgentError before any model call.

    json_schema (HZ-1058) holds the final reply to that schema. The result is
    then the structured output as JSON text, or "" when no attempt matched.

    retry_fresh=False (HZ-158) turns off the stale-resume fallback below: a
    failed resume raises AgentError instead of silently starting a second,
    fresh session. The handoff note uses it, since it must be exactly one
    model call on the session that ran out."""
    if _selected_runner() == "subprocess":
        return _run_subprocess(
            prompt,
            session_id=session_id,
            append_system=append_system,
            cwd=cwd,
            model=model,
            max_turns=max_turns,
            timeout_s=timeout_s,
            allowed_tools=allowed_tools,
            retry_fresh=retry_fresh,
            disallowed_tools=disallowed_tools,
            add_dirs=add_dirs,
            plugin_dirs=plugin_dirs,
            json_schema=json_schema,
            no_tools=no_tools,
        )

    # This runs inside the agent process (tmux pane), whose environment is
    # not farmd's — the guardrail must hold here, not just at daemon boot.
    assert_subscription_auth()
    try:
        from claude_agent_sdk import ClaudeSDKError
    except ImportError as exc:
        raise AgentError(
            "claude-agent-sdk is not installed in this environment — "
            "run `pip install -r farm/requirements.txt` in the farm venv, "
            "or set FARM_RUNNER=subprocess to fall back to the old runner"
        ) from exc

    # What the stream saw before it stopped — the only record a timeout
    # leaves, since wait_for cancels _stream_query before it can return.
    seen: dict = {"session_id": None, "text": None}
    buffer_limit = sdk_max_buffer_bytes()
    try:
        return asyncio.run(
            asyncio.wait_for(
                _stream_query(
                    prompt,
                    session_id=session_id,
                    append_system=append_system,
                    cwd=cwd,
                    model=model,
                    max_turns=max_turns,
                    allowed_tools=allowed_tools,
                    disallowed_tools=disallowed_tools,
                    add_dirs=add_dirs,
                    plugin_dirs=plugin_dirs,
                    json_schema=json_schema,
                    no_tools=no_tools,
                    seen=seen,
                    max_buffer_size=buffer_limit,
                ),
                timeout_s,
            )
        )
    except TimeoutError as exc:
        raise AgentExhaustedError(
            f"claude timed out after {timeout_s}s",
            partial_text=seen["text"],
            session_id=seen["session_id"] or session_id,
        ) from exc
    except ClaudeSDKError as exc:
        # HZ-424: checked before the stale-resume fallback, so an overflow on
        # a resumed session reports its reason instead of re-running fresh.
        # `from None`: the SDK error's text can hold the oversized line.
        if _is_buffer_overflow(exc):
            raise _too_large(exc, buffer_limit) from None
        # HZ-422: a usage limit is never retried fresh — the server falls back.
        limited = _usage_limit(str(exc))
        if limited is not None:
            raise limited from exc
        # A stale `resume` session is the common recoverable failure: retry fresh.
        if session_id and retry_fresh:
            return run(
                prompt,
                session_id=None,
                append_system=append_system,
                cwd=cwd,
                model=model,
                max_turns=max_turns,
                timeout_s=timeout_s,
                allowed_tools=allowed_tools,
                disallowed_tools=disallowed_tools,
                add_dirs=add_dirs,
                plugin_dirs=plugin_dirs,
                json_schema=json_schema,
                no_tools=no_tools,
            )
        raise AgentError(f"claude (sdk) failed: {str(exc)[:300]}") from exc
    except Exception as exc:
        # The SDK may flatten the reader's error to a bare Exception; anything
        # but the overflow (our own AgentErrors included) passes through untouched.
        if not isinstance(exc, AgentError) and _is_buffer_overflow(exc):
            raise _too_large(exc, buffer_limit) from None
        raise


async def _stream_query(
    prompt: str,
    *,
    session_id: str | None,
    append_system: str | None,
    cwd: str | None,
    model: str | None,
    max_turns: int,
    allowed_tools: str | None,
    disallowed_tools: str | None = None,
    add_dirs: list[str] | None = None,
    plugin_dirs: list[str] | None = None,
    json_schema: dict | None = None,
    no_tools: bool = False,
    seen: dict | None = None,
    max_buffer_size: int | None = None,
) -> dict:
    import claude_agent_sdk as sdk

    seen = seen if seen is not None else {}
    if no_tools:
        _no_tools_conflict(allowed_tools, disallowed_tools, add_dirs, plugin_dirs)
        # An SDK without the field would build options with the default
        # tool set: refuse instead (HZ-1119).
        if "tools" not in {f.name for f in dataclasses.fields(sdk.ClaudeAgentOptions)}:
            raise AgentError("claude-agent-sdk has no `tools` option, so it cannot run with no tools — refusing this call")

    options = sdk.ClaudeAgentOptions(
        # The preset+append form mirrors the CLI's --append-system-prompt.
        system_prompt=(
            {"type": "preset", "preset": "claude_code", "append": append_system} if append_system else None
        ),
        cwd=cwd,
        model=model,
        max_turns=max_turns,
        # Public signature keeps the CLI's comma-joined string; the SDK wants a list.
        allowed_tools=[t.strip() for t in allowed_tools.split(",") if t.strip()] if allowed_tools else [],
        # HZ-447: deny rules win over allow rules; no bypass permission mode is set.
        disallowed_tools=[t.strip() for t in disallowed_tools.split(",") if t.strip()] if disallowed_tools else [],
        # HZ-771: folders outside cwd the allowed tools may read.
        add_dirs=list(add_dirs or []),
        resume=session_id,
        # Same isolation as the subprocess path's --strict-mcp-config: farm
        # agents must NOT inherit the human's personal MCP servers (WhatsApp
        # etc.) from the global Claude config.
        strict_mcp_config=True,
        cli_path=CLAUDE_BIN if CLAUDE_BIN != "claude" else None,
        max_buffer_size=max_buffer_size if max_buffer_size is not None else sdk_max_buffer_bytes(),
        # HZ-930: only when set, so every other run builds today's options.
        **({"plugins": [{"type": "local", "path": d} for d in plugin_dirs]} if plugin_dirs else {}),
        # HZ-1119: an empty list is the SDK's `--tools ""`; None keeps the defaults.
        **({"tools": []} if no_tools else {}),
        # HZ-1058: only when set, like plugins. env is merged over os.environ.
        **(
            {"output_format": {"type": "json_schema", "schema": wire_schema(json_schema)}, "env": dict(STRUCTURED_OUTPUT_ENV)}
            if json_schema
            else {}
        ),
    )

    result_text, new_session_id, num_turns, usage = "", None, None, None
    stream = sdk.query(prompt=prompt, options=options)
    try:
        async for message in stream:
            _print_event(message)
            if isinstance(message, sdk.SystemMessage) and message.subtype == "init":
                # The session id arrives here first; a timeout before the
                # ResultMessage has no other source for it.
                data = message.data if isinstance(message.data, dict) else {}
                seen["session_id"] = data.get("session_id") or seen.get("session_id")
            elif isinstance(message, sdk.AssistantMessage):
                text = "".join(b.text for b in message.content if isinstance(b, sdk.TextBlock))
                if text.strip():
                    seen["text"] = text
            if isinstance(message, sdk.ResultMessage):
                result_text = _structured_result(getattr(message, "structured_output", None), message.result or "")
                new_session_id = message.session_id
                num_turns = getattr(message, "num_turns", None)
                # HZ-550: what the run used and cost, as the SDK reports it.
                usage = normalize_usage(getattr(message, "usage", None), getattr(message, "total_cost_usd", None))
                if message.is_error and json_schema and getattr(message, "subtype", None) == STRUCTURED_OUTPUT_FAILED:
                    # HZ-1058: no attempt matched the schema. An empty reply,
                    # so the caller's one retry runs, as for a bad parse.
                    result_text = ""
                elif message.is_error:
                    # subtype names the cause (e.g. error_max_turns) — the
                    # result text is often empty on these, so without it the
                    # failure reads as a mystery in the UI.
                    subtype = getattr(message, "subtype", None) or "unknown"
                    detail = result_text[:300] or f"no result text (subtype: {subtype}, {message.num_turns} turns)"
                    if subtype == "error_max_turns":
                        raise AgentExhaustedError(
                            f"claude reported an error result [{subtype}]: {detail}",
                            # The result text is usually empty here; the last
                            # assistant text is then the reply in progress.
                            partial_text=result_text or seen.get("text"),
                            session_id=new_session_id or seen.get("session_id"),
                        )
                    limited = _usage_limit(result_text)
                    if limited is not None:
                        raise limited
                    unavailable = _model_unavailable(result_text)
                    if unavailable is not None:
                        raise unavailable
                    raise AgentError(f"claude reported an error result [{subtype}]: {detail}")
    finally:
        # Cancellation (asyncio.wait_for timeout) lands here too: closing the
        # generator tears down the SDK's transport, killing the spawned
        # `claude` process rather than orphaning it in the tmux session.
        await stream.aclose()
    # HZ-458: the turns this run used, so a follow-up turn stays inside the step's cap.
    return {"result": result_text, "session_id": new_session_id, "num_turns": num_turns, "usage": usage}


def _print_event(message) -> None:
    """One flushed stdout line per visible event — stdout is the tmux pane,
    and pipe-pane mirrors it into the run's log file for the UI tail."""
    import claude_agent_sdk as sdk

    stamp = datetime.now().strftime("%H:%M:%S")
    if isinstance(message, sdk.AssistantMessage):
        for block in message.content:
            if isinstance(block, sdk.TextBlock) and block.text.strip():
                print(f"[{stamp}] {block.text.strip()}", flush=True)
            elif isinstance(block, sdk.ToolUseBlock):
                print(f"[{stamp}] ⏺ {block.name}({brief(block.input)})", flush=True)
    elif isinstance(message, sdk.ResultMessage):
        print(
            f"[{stamp}] ── result: {message.num_turns} turn(s) in {message.duration_ms / 1000:.0f}s ──",
            flush=True,
        )


def _run_subprocess(
    prompt: str,
    *,
    session_id: str | None = None,
    append_system: str | None = None,
    cwd: str | None = None,
    model: str | None = None,
    max_turns: int = MAX_TURNS,
    timeout_s: int = STEP_TIMEOUT_S,
    allowed_tools: str | None = None,
    retry_fresh: bool = True,
    disallowed_tools: str | None = None,
    add_dirs: list[str] | None = None,
    plugin_dirs: list[str] | None = None,
    json_schema: dict | None = None,
    no_tools: bool = False,
) -> dict:
    """The pre-HZ-5 path: silent `claude -p --output-format json` subprocess."""
    if no_tools:
        _no_tools_conflict(allowed_tools, disallowed_tools, add_dirs, plugin_dirs)
        if not cli_supports_no_tools():
            raise AgentError(f"{CLAUDE_BIN} --help lists no {NO_TOOLS_FLAG} flag, so it cannot run with no tools — refusing this call")
    # --strict-mcp-config: farm agents must NOT inherit the human's personal
    # MCP servers (WhatsApp etc.) from the global Claude config — least
    # privilege, faster startup, no personal tools in agent context.
    # The prompt goes on stdin, not in argv: one argv string is capped at
    # 128 KiB (MAX_ARG_STRLEN), and review prompts exceed it. `claude -p`
    # with no prompt argument reads the prompt from stdin.
    cmd = [CLAUDE_BIN, "-p", "--output-format", "json", "--max-turns", str(max_turns), "--strict-mcp-config"]
    if session_id:
        cmd += ["--resume", session_id]
    if append_system:
        cmd += ["--append-system-prompt", append_system]
    if model:
        cmd += ["--model", model]
    if allowed_tools:
        cmd += ["--allowedTools", allowed_tools]
    if disallowed_tools:
        cmd += ["--disallowedTools", disallowed_tools]
    for directory in add_dirs or []:
        cmd += ["--add-dir", directory]
    # HZ-930: a local plugin folder for this one process, never a user-level install.
    for directory in plugin_dirs or []:
        cmd += ["--plugin-dir", directory]
    # HZ-1058: the reply's schema, next to --output-format json.
    if json_schema:
        cmd += ["--json-schema", json.dumps(wire_schema(json_schema))]
    # HZ-1119: "" is the CLI's "no tools at all".
    if no_tools:
        cmd += [NO_TOOLS_FLAG, ""]

    try:
        # HZ-140: the model never gets a gate-approving credential, whichever
        # process is running it. env= replaces the child's environment outright,
        # so this holds even in the concierge, the one session granted one.
        proc = subprocess.run(
            cmd,
            input=prompt,
            capture_output=True,
            text=True,
            timeout=timeout_s,
            cwd=cwd,
            env={**without_gate_credentials(), **(STRUCTURED_OUTPUT_ENV if json_schema else {})},
        )
    except subprocess.TimeoutExpired as exc:
        # --output-format json writes nothing until the run ends, so stdout is
        # usually empty here, and the new session id is unknown — the resumed
        # one, if any, is the best there is.
        raise AgentExhaustedError(
            f"claude timed out after {timeout_s}s",
            partial_text=decode_partial(exc.stdout),
            session_id=session_id,
        ) from exc
    except FileNotFoundError as exc:
        raise AgentError(f"claude binary not found: {CLAUDE_BIN}") from exc

    data = _envelope(proc.stdout)
    if proc.returncode != 0:
        if json_schema and data is not None and data.get("subtype") == STRUCTURED_OUTPUT_FAILED:
            # HZ-1058: no attempt matched the schema — an empty reply, so the
            # caller's one retry runs. Never a fresh re-run here.
            return {
                "result": "",
                "session_id": data.get("session_id"),
                "num_turns": data.get("num_turns"),
                "usage": normalize_usage(data.get("usage"), data.get("total_cost_usd")),
            }
        # HZ-422: checked first — a usage limit is never retried fresh.
        limited = _usage_limit(proc.stderr) or _usage_limit(proc.stdout)
        if limited is not None:
            raise limited
        unavailable = _model_unavailable(proc.stderr) or _model_unavailable(proc.stdout)
        if unavailable is not None:
            raise unavailable
        # A stale --resume session is the common recoverable failure: retry fresh.
        if session_id and retry_fresh:
            return _run_subprocess(
                prompt,
                session_id=None,
                append_system=append_system,
                cwd=cwd,
                model=model,
                max_turns=max_turns,
                timeout_s=timeout_s,
                allowed_tools=allowed_tools,
                disallowed_tools=disallowed_tools,
                add_dirs=add_dirs,
                plugin_dirs=plugin_dirs,
                json_schema=json_schema,
                no_tools=no_tools,
            )
        raise AgentError(f"claude exited {proc.returncode}: {proc.stderr.strip()[:300]}")

    if data is None:
        raise AgentError(f"claude produced non-JSON output: {proc.stdout[:200]}")

    return {
        "result": _structured_result(data.get("structured_output"), data.get("result", "")),
        "session_id": data.get("session_id"),
        "num_turns": data.get("num_turns"),
        # HZ-550: the CLI's JSON carries the same usage and cost as the SDK's result.
        "usage": normalize_usage(data.get("usage"), data.get("total_cost_usd")),
    }


def _envelope(stdout: str) -> dict | None:
    """The CLI's `--output-format json` envelope, or None when stdout is not
    one. It is the CLI's own framing, not the model's reply."""
    try:
        data = json.loads(stdout)
    except json.JSONDecodeError:
        return None
    return data if isinstance(data, dict) else None
