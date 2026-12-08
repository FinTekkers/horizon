"""Which agent providers this box can run (HZ-1024) — the farm's view, read by
farm/agent_runner.py's model-unavailable fallback.

domain/js/providerRegistry.js's twin: server/test/provider-registry-parity
.test.mjs feeds both the same table, so one env gives one answer in the
server and the farm.

v1 source: HORIZON_PROVIDERS_OFF, a comma list of provider names ("muse"). A
provider not listed is on. Later sources (HZ-1021's farm detection) join
inside provider_state(): off if ANY source says so; callers stay unchanged.

Pure: both functions read only the env they are handed (None means
os.environ, read on each call). The reason names the env variable only —
never its value or a path.
"""

import os
from collections.abc import Mapping

PROVIDERS_OFF_ENV = "HORIZON_PROVIDERS_OFF"
CHAIN_SKIP_ENV = "HORIZON_CHAIN_SKIP_UNAVAILABLE"

PROVIDER_ON = "on"
PROVIDER_OFF = "off"
REASON_LISTED_OFF = f"listed in {PROVIDERS_OFF_ENV}"


def _env_value(env: Mapping[str, str] | None, name: str) -> str:
    value = (os.environ if env is None else env).get(name)
    return value if isinstance(value, str) else ""


def chain_skip_enabled(env: Mapping[str, str] | None = None) -> bool:
    """Any non-empty value — "0" included — turns the skip on."""
    return _env_value(env, CHAIN_SKIP_ENV).strip() != ""


def _off_names(env: Mapping[str, str] | None) -> list[str]:
    return [n for n in (part.strip().lower() for part in _env_value(env, PROVIDERS_OFF_ENV).split(",")) if n]


def provider_state(name: str, env: Mapping[str, str] | None = None) -> dict:
    """{"state": "on" | "off", "reason"} for one provider name. An unknown
    name, or an unset or empty list, reads on."""
    key = name.strip().lower() if isinstance(name, str) else ""
    if key and key in _off_names(env):
        return {"state": PROVIDER_OFF, "reason": REASON_LISTED_OFF}
    return {"state": PROVIDER_ON, "reason": None}
