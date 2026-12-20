# server/test/fixtures/

## openapi-3.1-schema.json

The official OpenAPI 3.1 meta-schema, byte-for-byte as published at

    https://spec.openapis.org/oas/3.1/schema/2022-10-07

(the `$id` inside the file is that same URL, so provenance is checkable with
`curl <url> | diff - openapi-3.1-schema.json`).

`openapi-spec-valid.test.mjs` validates the document served by
`GET /api/openapi.json` against it. It is vendored rather than fetched because a
test that reaches the network fails on an offline host and passes vacuously if
the fetch is ever made best-effort.

This is a third-party specification document, not a generated artifact. HZ-178's
success metric forbids checking in the Horizon spec itself — that is built from
the routes at server start and only ever served, never written to disk.

### One substitution the test makes

The schema describes a Schema Object as `{"$dynamicRef": "#meta"}`. ajv 8
mis-resolves that reference and ends up applying the Parameter Object schema to
every `parameters[].schema` value, which fails a document that is in fact valid.
The test rewrites those references to `{"$ref": "#/$defs/schema"}`, the same
subschema the `#meta` dynamic anchor names. That subschema is
`{"type": ["object", "boolean"]}` — this is the "without schema validation"
variant of the meta-schema, which deliberately does not recurse into Schema
Objects, so the substitution removes nothing the document would otherwise check.

## caretaker/

Excerpts of HZ-270's own planning artifacts, copied from its step runs:
`hz270-options.md` is the "Plan options & trade-offs" artifact and
`hz270-pm-summary.md` the PM's summary. `caretaker-rules.test.mjs` runs the
caretaker policy over them. The options artifact is kept because it says
"Blocking finding" in prose with no `## Blockers` section, which must not send
it back.

HZ-1077: `trivial-qa-pass.md`, `trivial-qa-block.md` and `trivial-plan.md`
follow the output shapes `farm/roles/qa_trivial.md` and
`farm/roles/eng_plan_trivial.md` ask for (the plan has no `## Blockers` or
`## Verdict`; it reports a blocking finding only in its summary). The rule,
act and autopilot-off tests feed them to the trivial-lane gate-10 rules.

## owner-items-snapshot.json, farm-snapshot-enabled.json

HZ-656: the owner's `GET /api/items?v=2` and the concierge's
`GET /api/farm/snapshot?scope=enabled`, captured on main at 445c194 — before
per-user boards existed — from the fixed seed in `helpers/memberBoardSeed.mjs`.
`owner-board-fixture.test.mjs` deep-equals both, so filtering for members can
never change what the owner or the farm gets. The clock- and host-dependent
keys are pinned to `"<pinned>"` (`pinVolatile`), and each step label and step
`kind` is a `<step-label:N>` / `<step-kind:…>` reference (`encodeSteps`), so the
files hold no copy of `domain/steps.json`. Regenerate with
`UPDATE_FIXTURE=1` only on a commit already known to be right.

## hz-972-vs164-dry-run.md

HZ-972: the artifact of a dry run of FinTekkers' "Quant golden cases"
sub-step (farm/projects/fintekkers/steps.json, persona `quant`) on VS-164's
three reference cases, kept verbatim. Run on 26 Nov 2026 with
`claude-opus-5-5`, from an empty directory with python as its only tool. The
prompt was the farm's own: `farm/pm_steps.py` `build_prompt` for "Define how we
measure success" on VS-164's live text, plus `golden_cases_section` (the
golden-cases contract with `qa_quant.md` composed under it). Two additions:
the four FinTekkers knowledge documents with their slugs and indexed section
ids as an artifact, and the three cases' inputs (instrument, settlement,
price) with no expected values. `golden-cases-vs164.test.mjs` checks the block
against the schema, the indexed sections and the hand-computed reference
values.

## hz-1002-vs186.md

HZ-1002: the artifact of VS-186's "Quant golden cases" sub-step run that was
refused at its first gate on 4 Dec 2026 (`case "tbill-ratable-26wk-day91":
source day-counts#terms is not in quant_resources.json`), kept verbatim. It
is the `artifact` of that done step_run (attempt 2 of the sub-step), copied
from the live Horizon database. Its eleven cases cite FinTekkers documents by
short name (`day-counts#terms`, `day-counts#edge-cases`,
`settlement#settlement-examples`). `golden-cases-citations.test.mjs` replays
it at the gate and checks it now passes and is stored as full slugs.

## hz-1002-citable-docs.json

HZ-1002: the `citable_docs` field of a FinTekkers golden_cases sub-step's
`/steps/run` body. The four FinTekkers documents carry the section ids and
titles the real extract job indexes from their committed PDFs; the two papers
carry made-up sections, since their PDFs live outside this repo.
`golden-cases-citable-docs-farm.test.mjs` indexes exactly these documents and
checks the server sends this body byte-for-byte;
`farm/tests/test_golden_cases_prompt.py` renders it into the prompt. One file,
so a key mismatch between the two sides fails a test.

## farm-health-baseline.json

HZ-1021: `toPublic(collectOnce(stubDeps()))` from
`server/test/helpers/farmHealthStubDeps.mjs`, written on `268b9d40` before the
feature registry changed any production file. Every input is a fixed stub (no
`/proc`, no systemctl, no DB, no clock), so it is the same on every host.
`farm-health-features.test.mjs` compares today's body, minus its new
`features` key, against it field for field. Never regenerate it to make that
test pass: a difference means an existing Farm health field changed.
HZ-1033 added one key by hand: `design.skipped` (`[]` here, as the stub's
farmd reading names no skipped tool). No existing field changed.

## hz-1016-golden-cases-outcome.json

HZ-1016: the outcome `farm/step_agent.py`'s `_execute_golden_cases` returns
for a valid three-case reply (`summary` and `artifacts`: `artifact_md` plus
provenance, never a `patch`). It was written by running that function on
`farm/tests/test_golden_cases_substep.py`'s task and reply. That test checks
the farm still returns exactly this outcome;
`golden-cases-opening-farm.test.mjs` feeds it through `completeFarmRun` and
checks the run is done with three cases. One file, so a shape mismatch
between the two sides fails a test.
