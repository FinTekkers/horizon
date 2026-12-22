"""HZ-1055: the web project agent. Runs inside tmux session farm-agent-_shared.

It drains project_agent_inbox — the owner's Agent-screen messages and the
hand-offs between projects — through concierge_agent.process_turn, one model
session per project. farmd launches it on every farm with a project, whether
or not WhatsApp is on, and relaunches it at every boot.

HZ-1062: one lane per project (concierge_agent.ProjectLanes). A dispatcher
thread reads the inbox every DISPATCH_TICK_S; each project runs one turn at
a time, in queue order, and projects run side by side under the farm's
agent_cap() model slots.

A web turn proposes; only the owner's click acts. Its set_priority, feedback
and gate offers go back on the turn as proposals. Its one write, a change-set
proposal through farmd, proves itself with FARM_AGENT_SECRET: farmd mints it
per boot and tmux_mgr grants it to this session alone. WA_APPROVAL_SECRET is
never in this process — `env -u` strips it from the session, and main()
refuses to start if it is there anyway — so no web turn can call a
*-via-whatsapp route.
"""

import argparse
import os
import sys
import time

# Imported before credentials.drop_from_process_environ() runs in main(), and
# that order matters: config captures FARM_AGENT_SECRET at import, and the
# drop then takes the name out of os.environ so the model never inherits it.
from . import agent_version
from . import config
from . import concierge_agent
from . import credentials
from .config import ensure_dirs

# This process's state-file key. A leading "_" is something slugify() never
# emits, and it is not the concierge's key, so neither touches the other's.
AGENT_KEY = "_agent"


def log(msg: str) -> None:
    concierge_agent.log(msg)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--once", action="store_true", help="one poll pass and exit (testing)")
    args = parser.parse_args()

    if "WA_APPROVAL_SECRET" in os.environ:
        raise SystemExit("WA_APPROVAL_SECRET is in this process's environment — the web project agent must never hold it")
    dropped = credentials.drop_from_process_environ()
    if dropped:
        log(f"dropped from this process's environment before running any model: {', '.join(dropped)}")
    if not config.FARM_AGENT_SECRET:
        log("FARM_AGENT_SECRET is not set — change sets cannot be proposed (farmd mints it at boot)")

    ensure_dirs()
    # HZ-1056: what this process loaded, for farmd to compare with the
    # checkout when a deploy restarts it. Its credential goes in hashed, so a
    # farmd that keeps this process on unchanged code can still check it.
    concierge_agent.RUNNING["key"] = agent_version.WEB
    loaded = agent_version.Loaded(agent_version.WEB, files=(concierge_agent.ROLE_PATH,), secret=config.FARM_AGENT_SECRET)
    concierge_agent.RUNNING["commit"] = loaded.commit
    state = concierge_agent.ConciergeState(AGENT_KEY, None)
    cap = concierge_agent.agent_cap()
    concierge_agent.configure_model_slots(cap)
    log(
        f"project agent up for the Agent screen (one lane per project, inbox read every "
        f"{concierge_agent.DISPATCH_TICK_S}s, at most {cap} model calls at once on the farm)"
    )
    if args.once:
        try:
            concierge_agent.poll_inbox_once(state)
        except Exception as exc:
            log(f"project agent inbox error: {exc}")
        loaded.refresh()
        return
    # The dispatcher thread serves the inbox; this thread watches for a drain
    # (HZ-1056) and keeps the loaded-code record fresh.
    lanes = concierge_agent.ProjectLanes(state, cap)
    lanes.start_dispatcher()
    while True:
        if concierge_agent.draining():
            # Running turns finish; queued ones stay unclaimed for the
            # relaunched agent.
            lanes.stop()
            log("drained for a code update — exiting; farmd relaunches the agent on the new code")
            return 0
        loaded.refresh()
        time.sleep(config.FARM_WA_POLL_S)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        log("interrupted — exiting (farmd's watchdog will restart this agent)")
        sys.exit(130)
