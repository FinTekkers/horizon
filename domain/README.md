# `domain/` — the lifecycle model, the failure-reason vocabulary, the work-item field limits, the priority vocabulary and the persona registry

**One JSON is the source of truth. Bindings read it. Consumers import from
here.**

Ask "what is a lifecycle step?" — or, since HZ-132, "what can make a step
fail, and will Horizon retry it?", or, since HZ-134, "how long may a work-item
field be?", or, since HZ-135, "what priority may a work item carry, and in what
order?", or, since HZ-133, "which specialist personas exist, and which agent does
each belong to?" — and the answer is this directory, by
definition. Before HZ-128 the answer was spread across `server/src/lifecycle.js`,
`ui/src/domain/lifecycle.js`, `farm/steps.py`, two committed
`steps_generated.json` files and a build script living inside one consumer —
with the derived logic hand-copied between server and UI, already diverged
(`requiredStepIndex(label, steps)` vs `requiredIndex(steps, label)`).

## Editing

There is nothing to run. Both bindings are ordinary hand-written source that
read `domain/steps.json` directly, so an IDE can format, lint, type-check and
navigate them like any other file.

- **Changing the model** — a step's budget, its lane, its required inputs, a new
  step — means editing **`domain/steps.json` only**. Both bindings pick it up at
  their next import. It stays the only place a step is declared.
- **Changing the failure vocabulary** — a new reason, or flipping whether an
  existing one is auto-retried — means editing **`domain/reasons.json` only**.
  `AUTO_RETRY_REASONS` is derived from the `retryable` flag, in one line, so
  there is no second list to keep in step. A new reason does need one more edit
  outside `domain/`: its banner copy in `ui/src/domain/pauseReason.js`. That is
  deliberate — copy is presentation — and
  `ui/src/domain/pauseReason.test.js` fails if you forget it.
- **Changing a work-item field's length limit** — or adding a field that carries
  one — means editing **`domain/fields.json` only**. The API's `POST /api/items`
  body schema, the PM agent's `PATCH_FIELDS`, the PM role prompt's field-limit
  line and `measure_text_caps.py`'s report all derive from it. Before HZ-134 those
  were four independent copies of the same three numbers, and they had already
  drifted: the API accepted a `guardrails` value five times longer than a PM
  revision could write.
- **Changing the priority vocabulary** — a new value, a different order, a
  different default — means editing **`domain/priorities.json` only**. The API's
  two enums, the `work_item` `CHECK` constraint, the GitHub label pattern, the
  intake picker and the WhatsApp wizard's numbered prompt all derive from it.
  Before HZ-135 those were ten independent copies across three layers, and two of
  them (a label-matching regex in `server/src/store.js` and another in
  `server/src/github.js`) were byte-for-byte identical.

  **Order is part of the declaration.** The array order is severity, highest
  first, and it is *display* order: the intake picker renders it left to right and
  the wizard numbers it `1) … 2) …`. Nothing in the repo sorts work items by
  priority, so there are deliberately no rank integers.

  A new value does need **three** more edits outside `domain/`, all of them
  presentation or integration, and all of them enforced rather than remembered:
  its label colour in `server/src/github.js`, its theme token in
  `ui/src/domain/lifecycle.js`, and the prose list in `farm/roles/concierge.md`
  (an LLM prompt, so it is pinned rather than rewritten).
  `domain-priority-pins.test.mjs` fails on all three if you forget.

- **Changing the persona registry** — a new persona, a new persona agent, a
  different default, a legacy alias, a role file, or a persona that forces a
  farm provider — means editing **`domain/personas.json`**. Persona ids are
  unique *within* their agent, not globally (HZ-125). Each entry declares its
  role markdown filenames in `roleFiles` (HZ-381), and the filename shape
  (`^[a-z][a-z0-9_]*\.md$`) is enforced at load time because that value is a
  path under `farm/roles/personas/`. `personaProviders` ships empty (HZ-121).

  `farm/personas.py` and `server/src/personas.js` read their ids from the
  bindings (HZ-381); `ui/src/domain/personas.js` still holds its display table
  keyed by the same ids, so a new persona is that document plus its display
  entries. Labels, initials, colours and `PERSONA_AGENT_ROLES` stay in those
  layer files permanently — they are presentation.

- **Changing which model an agent call uses** (HZ-192) means editing the
  `models` block of **`domain/personas.json`** — no env var selects a model.
  One resolver (`resolve_model` / `resolveModel`) picks it per call:
  `models.personas["<agent>.<persona>"]`, then `models.steps[<step label>]`,
  then `models.agents[<agent>]`. `farm/agent_runner.py`'s `run_agent()` takes
  `agent=`/`step=`/`persona=` and resolves the model itself; it has no `model=`
  parameter, and it hands Muse (any non-Claude provider) no model at all.
  - A lifecycle step's model agent is its `steps.json` **`agent` display name
    lower-cased** (`DevOps` → `devops`), so those names are now a contract:
    renaming one without its `models.agents` key fails at dispatch, and
    `farm/tests/test_models_domain.py` fails first.
  - The concierge runs as `concierge`; merge-conflict resolution as
    `models.conflictAgent` under the reserved step key `conflict`.
  - A step override is keyed by the step's exact **label**, so renaming a step
    orphans its override; `test_models_domain.py` and `domain-models.test.mjs`
    fail on a key that names no live step.
  - The PM lane resumes one session per project across its steps. A per-step
    override on a PM-lane step would switch models inside that resumed
    session — set one deliberately.
  - Only a Claude id (`^claude-[a-z0-9][a-z0-9.-]*$`) can be declared, and a
    persona `personaProviders` routes elsewhere cannot carry one.
  - `FARM_MODEL_OVERRIDE` on the farm host is the one emergency lever: it
    replaces every Claude call's model and never reaches Muse.

- **Changing the feature registry** (HZ-1021) — a new optional feature, its
  switch, its home or its off-state — means editing **`domain/features.json`**
  plus one detect function in the process that owns the switch:
  `farm/features.py`'s `DETECTS` for a `farm.env` switch, `server/src/features.js`'s
  `DETECTS` for a `server.env` one. Both readers (`py/features.py`,
  `js/features.js`) evaluate states with the same rules and reason strings, and
  `fixtures/features-cases.json` drives both. Farm health shows one read-only
  row per entry; each switch's home is listed in `infra/host/DEPLOY.md` §2q.

- **Which providers this box can run** (HZ-1024) is read by `js/providerRegistry.js`
  and `py/provider_registry.py` from `HORIZON_PROVIDERS_OFF`, and used only when
  `HORIZON_CHAIN_SKIP_UNAVAILABLE` is set (`infra/host/DEPLOY.md` §2r). Both are
  pure readers of the env they are handed;
  `server/test/provider-registry-parity.test.mjs` feeds both one table. A later
  source (the farm's detection) joins inside `providerState()` /
  `provider_state()`, so callers do not change.

- **Adding or changing a *helper*** means editing `js/lifecycle.js` or
  `py/steps.py` **directly**. Edit the binding you mean; there is no indirection
  between you and it.

If a helper is meant to behave the same in both languages, add a case to
`fixtures/lifecycle-cases.json` (or `fixtures/fields-cases.json`) in the same
change. The suites on both sides fail if an export has no case, so this is
enforced rather than remembered.

## Layout

| Path | What it is |
| --- | --- |
| `steps.json` | The only place a step is declared |
| `steps.schema.json` | The contract `steps.json` must satisfy |
| `reasons.json` | The only place a failure reason is declared |
| `reasons.schema.json` | The contract `reasons.json` must satisfy |
| `validate.mjs` | Dependency-free JSON Schema (Draft-07 subset) validator, used by the test suite |
| `js/lifecycle.js` | The JS binding: imports `steps.json`, exposes the authored table + derived helpers |
| `py/steps.py` | The Python binding: loads `steps.json`, exposes the farm-shaped table + accessors |
| `js/reasons.js` | The JS binding: imports `reasons.json`, exposes the vocabulary + the derived `AUTO_RETRY_REASONS` |
| `py/reasons.py` | The Python binding: loads `reasons.json`, exposes the same vocabulary to the farm |
| `fields.json` | The only place a work-item field's length limit is declared |
| `fields.schema.json` | The contract `fields.json` must satisfy |
| `js/fields.js` | The JS binding: imports `fields.json`, exposes the table + the derived `intakeFields` / `patchLimits` |
| `py/fields.py` | The Python binding: loads `fields.json`, exposes the same table and `patch_limits` to the farm |
| `priorities.json` | The only place a work-item priority, and the order of them, is declared |
| `priorities.schema.json` | The contract `priorities.json` must satisfy |
| `js/priorities.js` | The JS binding: imports `priorities.json`, exposes `PRIORITIES`, `DEFAULT_PRIORITY` and the derived `PRIORITY` constants |
| `py/priorities.py` | The Python binding: loads `priorities.json`, exposes the same vocabulary. The wizard's numbered option line is *not* here — `1) Critical 2) High …` is display copy, so `farm/wizard.py` derives it from this order where it is shown |
| `fixtures/lifecycle-cases.json` | Input/expected pairs asserted by **both** language suites |
| `fixtures/fields-cases.json` | The same, for the field bindings |
| `fixtures/priorities-cases.json` | The same, for the priority bindings |
| `fixtures/screenshot-results.json` | HZ-508: a sample `results.json` that `farm/step_agent.py` writes to `e2e-artifacts/<id>` and `server/src/github.js` renders. The farm test checks what it writes has the same keys and types; the server test renders this file |
| `personas.json` | The only place a persona id, its agent, each agent's default and role file, the pre-HZ-125 legacy aliases, persona-to-provider and (HZ-192) the model each agent call uses are declared |
| `personas.schema.json` | The contract `personas.json` must satisfy |
| `js/personas.js` | The JS binding: imports `personas.json`, exposes the ids, defaults, legacy aliases and `isPersona` / `personaRoleFile`. No `PERSONA_PROVIDERS` — it has no JS consumer |
| `py/personas.py` | The Python binding: loads `personas.json`, exposes the same registry plus `PERSONA_PROVIDERS`, as tuples and read-only maps. Both bindings also expose `MODELS` and the one model resolver |
| `fixtures/personas-cases.json` | The same as the other fixtures, for the persona bindings |
| `fixtures/default-provider-cases.json` | HZ-1023: `HORIZON_DEFAULT_PROVIDER` cases, asserted against `js/providers.js` `resolveDefaultProvider`, `py/providers.py` `resolve_default_provider`, `farm/config.py` `default_provider()` and the farm's dispatch chokepoint |
| `runPlan.schema.json` | An **output contract**, not a data file: the machine-readable block a Task's Run plan step emits (HZ-383) and HZ-378's Execute reads. It pairs with no JSON here |
| `py/run_plan.py` | Its only binding: `validate`, `render`, `extract`, plus `literal_secrets`. Owns the rule the schema subset cannot express (`env` values are `$NAME` references). No JS binding — only the farm reads the block |
| `runPlanContract.json` | HO-835: the one declaration of the run plan's v2 rules — `service` and `precondition` entries, a `file`'s `access`, the `rehearsal` block, the best-effort write shapes a read-only `check` may not have — and their reason texts. HO-839: plus the rehearsal's cap, scopes and reason ids, which `farm/rehearsal.py` emits and the server stores. Read by `py/run_plan.py` and `js/runPlan.js`, which give the same words; `fixtures/run-plan-cases.json` asserts both |
| `fixtures/contract-gaps-cases.json` | HO-836: one run plan and the `contract_gaps` Impact review reports for it. The farm test asserts `farm/run_plan_requires.py` `contract_gaps()` returns exactly those gaps; the server test posts them and checks the send-back, so both sides read one shape |
| `planInventory.schema.json` | An **output contract** too: the block a Plan's Inventory step emits (HZ-447) — a has/gaps/evidence row per in-scope repo, plus key facts — which the Design step must cite |
| `py/plan_inventory.py` | Its only binding for now: `validate`, `check_citations`, `render`, `extract`. Owns the one-row-per-in-scope-repo rule. `fixtures/plan-inventory-cases.json` holds the samples both the schema test and the binding's test assert |
| `planDraft.schema.json` | An **output contract**: a Plan's item drafts, emitted by the Draft items step and saved by an owner's edit (HZ-448). Holds no work-item field limit — both bindings add those from `fields.json` at load |
| `py/plan_draft.py` | The farm binding: `validate` checks shape and the dependency DAG inside the step's retry envelope |
| `js/planDraft.js` | The server binding: `validatePlanDraft` runs the same rules in the same order, plus the ones only the server can answer (`unknown_key`, `unknown_repo`, and HZ-989's `not_a_member`); `realKeysIn`, `renderPlanDraftMd`, `PLAN_DRAFT_SCHEMA`. Both are run over `fixtures/plan-draft-cases.json` |
| `js/planRevision.js` | HZ-988: `PLAN_REVISION_FIELDS` and `diffPlanFields`, the one diff between two Plan revisions. `server/src/planRevision.js` stores its result with each revision; the UI shows the stored diff. HZ-989: `lineDiff`, the one line diff, for the panel and for change sets. **JS-only on purpose**: the farm never reads revisions |
| `js/planChangeSet.js` | HZ-989: `buildChangeSetContent`, a Plan's change set for one revision — edits, send-backs, follow-ups, unlinks, new items, duplicates, held drafts and flags — from the current drafts and the members. Pure; `server/src/planChangeSet.js` adds the hashes and stores it. **JS-only on purpose**: the farm never reads change sets |
| `planReview.schema.json` | An **output contract**: the `plan_review` a Plan's coverage review replies with (HZ-463) — each Inventory gap mapped to a draft or marked out of scope, plus overlap claims |
| `agentReply.schema.json` | An **output contract**: the reply every project agent turn returns (HZ-1058) — `reply`, `actions`, `gate_options` and the `proposed_owner_actions` HZ-1055 shows for one click. `farm/concierge_agent.py` hands it to the Claude provider as structured output; `validate_reply` there still applies the business rules, and `owner_actions_of` reads the owner actions, which nothing runs |
| `quantResources.schema.json` | HZ-972: the contract for a project's quant resource registry, `farm/projects/<slug>/quant_resources.json` — the only sources a quant persona may cite. Metadata only; the code and papers live in a private store repo. Its binding is `server/src/quantResources.js`, which adds the hex, unique-id and knowledge-source rules and derives each entry's citable doc slug |
| `py/plan_review.py` / `js/planReview.js` | The farm binding checks the reply; the server binding re-checks it and decides every finding (`reviewPlanDraft`: uncovered gap, overlap, size, unknown key). Run over `fixtures/plan-review-cases.json` |
| `js/substeps.js` | HZ-540: reads an item's sub-step snapshot (HZ-538's `substeps_json`, served as `item.substeps`) for every place a step is drawn or named — `substepsOf`, `substepsAt`, `currentSubstep`, `stepLabel`, `substepReworkTargets` and the picker's `encodeTarget` / `decodeTarget`. **JS-only on purpose**: the snapshot is data, not a declaration, and the farm never names a sub-step |
| `js/itemStats.js` | HZ-921: `statsVisible(item)` — whether an item's Effort & cost summary shows: at its kind's last step, and on every closed or abandoned item — and the one wording of its figures (`formatCost`, `formatTokens`, `formatTurns`, `formatDuration`, `formatClarification`, `statsSummaryLine`). Consumers: `server/src/statsComment.js`, `ui/src/components/EffortCostCard.jsx`, `server/src/app.js` (GET /api/items/:id/stats), `ui/src/components/Tracker.jsx`. **JS-only on purpose**: the farm never reads the summary |
| `js/attemptTrajectory.js` | HZ-983: the attempts timeline's two trajectory rules over plain diffs — `revertsAttempt` (attempt N restores at least `REVERT_THRESHOLD` = 50% of the lines attempt k changed) and `sameResultAs` (same files, same blob contents as attempt k), plus `revertRatio`, `patchLines`, `changedLines` and `resultMap`. Consumer: `server/src/attemptTimeline.js`. **JS-only on purpose**: the farm never reads the timeline |
| `fixtures/attempt-trajectory-lm522.json` | HZ-983: LM-522's four implement attempts as compare diffs — attempt 4 reverts attempt 3 and leaves the same result as attempt 2. Read by `server/test/domain-attempt-trajectory.test.mjs`, `server/test/attempt-timeline.test.mjs` and `e2e/fixtures/attempts-seed.js` |
| `js/designRounds.js` | HO-853: reads a design sub-step's served rounds (HO-851's `rounds`, `pendingRound`) for the first gate's design panel and the tracker's sub-step row — `roundsOf`, `latestRoundOf`, `roundNumberOf`, `designSubstepFor` — and `safeCanvasUrl`, the one rule for drawing a canvas link (absolute `https:`, no credentials), which `server/src/store.js` also applies before serving a round. Consumers: `server/src/store.js`, `ui/src/components/DesignPanel.jsx`, `ui/src/components/Tracker.jsx`. **JS-only on purpose**: the farm never reads rounds, and it holds no move rule |
| `js/ruleBlockActions.js` | HZ-580: the actions a rule block offers (`RULE_BLOCK_ACTIONS`, `ruleBlockActionsText`), read by the block's event text, the owner's ping and the banner's buttons. **JS-only on purpose** — no JSON source and no Python twin: it is copy only JS renders, and the farm never names these actions |

Every file here is authored. Nothing is output.

The four sources are **siblings, not one document**. `steps.json` answers "what
is a lifecycle step" and nothing else; a retry policy living inside a file
titled *step table* is the kind of thing nobody finds by grepping, and so is a
field limit, and so is a priority. They share
the validator, the load-time-validation pattern and every guard, and share no
data.

### How each binding reads the source

```js
// js/lifecycle.js
import data from '../steps.json' with { type: 'json' }
```

A **static** import attribute, not a runtime fetch. Node 22 and Rollup both
resolve and inline it at build time, so the UI still works with no server and no
network. `ui/scripts/verify-base-build.mjs` asserts the built bundle really does
carry a step label, which is the difference between "the build succeeded" and
"the data arrived."

```python
# py/steps.py
_SOURCE_PATH = Path(__file__).resolve().parent.parent / "steps.json"
```

`js/reasons.js`/`py/reasons.py`, `js/fields.js`/`py/fields.py` and
`js/priorities.js`/`py/priorities.py` read their own
source exactly the same two ways. `ui/scripts/verify-base-build.mjs` probes the built bundle for a
step label, a reason id **and** the priority vocabulary, because a tree-shake that drops one says nothing
about the others.

The priority probe is shaped differently from the other two, and the difference is
worth knowing before copying it. `PRIORITIES[0]` is `"Critical"`, which already
ships in the bundle via `ui/src/api/mockApi.js`'s demo seed rows — so probing for
a single value would pass even if `priorities.json` were deleted outright. The
probe is the whole **ordered sequence**, joined, against a quote- and
whitespace-stripped bundle: only the inlined array can produce those values
contiguously and in that order.

Derived from `__file__`, never from the process's working directory — farm
agents run inside workspace clones, not from the repo root.
`farm/tests/test_domain_import.py` asserts that with a `chdir`.

### Validation happens at load time

Each binding validates the document as it imports it — shape, `kind`, integer
`phase`, non-empty labels, **unique labels**, and **`phase` in range of
`phases`**. A broken `steps.json` fails at import, in both languages, rather
than reaching a caller. The two implementations
(`assertLifecycleShape` in JS, `_validate_source` in Python) are kept in step by
`fixtures/lifecycle-cases.json`, which drives the same thirteen cases through
both.

`reasons.json` gets the same treatment, with four rules its schema subset
cannot express: an id matching `^[a-z][a-z0-9_]*$`, unique ids, a strictly
boolean `retryable`, and at least one retryable reason. The id-shape rule is
**load-bearing, not cosmetic** — `REASON`'s keys are derived by upper-casing the
id, so a hyphenated id would produce a key no caller can name and a mixed-case
one would collide with its own lower-case form.

`priorities.json` gets it too, with three rules its schema subset cannot express:
each value matching `^[A-Z][A-Za-z]*$`, uniqueness **ignoring case**, and
`default` being a member of `priorities`. None is cosmetic. The value shape is
**load-bearing** because `server/src/db.js` interpolates these values into the
`work_item` `CHECK` constraint — it is what makes that emitted SQL provably safe
rather than safe-by-convention — and because `PRIORITY`'s keys are derived by
upper-casing. The case-insensitive rule exists because the GitHub label match is
case-insensitive, so two values differing only in case would make
`priorityFromLabels` resolve to whichever came first.
`server/test/domain-priorities-schema.test.mjs` asserts the split is real: it
drives the schema over all three and shows it passes, then shows the binding
rejects them — in **both** languages, over a tampered copy in a temp dir.

Full schema validation stays in `validate.mjs`, exercised by
`server/test/domain-schema.test.mjs` and
`server/test/domain-reasons-schema.test.mjs` on the same CI run. It is deliberately
**not** imported by either binding: doing so would ship the Draft-07 engine and
the schema into the browser bundle for a check CI already performs. The honest
limit of that trade is one line down in "What is deliberately NOT here."

## The two shapes

The bindings deliberately ship different shapes. `domain-binding-hygiene.test.mjs`
pins both, so a hand edit cannot flip one silently.

- **`js/lifecycle.js`** carries the **authored** entries verbatim: both kinds,
  `runsIn` and the farm-only fields included (`server/src/config.js`'s
  `FARM_STEP_INDEXES` and `farmd`'s lane routing need `runsIn`), no synthesised
  `index` — a step's position *is* its index — and `agent`/`gate` **absent** on
  the opposite kind rather than `null`.
- **`py/steps.py`** carries the **farm projection** (`_project_farm_view`):
  agent-kind entries only (both lanes, since `farmd`'s `/steps/run` routes on
  `runsIn`), each with its own `index`, farm-only fields present as `None` on
  the PM lane, and no `requires` — that gates a server-side dispatch decision,
  never a farm one.

The projection rule lives in Python and nowhere else in production code.
`domain-parity.test.mjs` reimplements it inline, on purpose, so the comparison
is a genuine second opinion rather than an implementation checked against
itself.

### The reason bindings ship ONE shape, on purpose

The failure vocabulary has **no** farm projection. The tag the farm emits, the
tag the server classifies and the tag the UI renders are the same string — that
is the entire point of the file — so both bindings expose `reasons.json`
verbatim and `domain-binding-hygiene.test.mjs` pins that they do.

They differ in exactly one way, and it is a language difference rather than a
model one. `REASON` is a **dict** in Python, so `reasons.REASON["TYPO"]` raises
`KeyError` at the call site. In JS it is a frozen object, so `REASON.TYPO` reads
as `undefined` — silently unclassified, silently not retried. Nothing in JS can
close that gap, so `server/test/domain-reason-member-access.test.mjs` scans
every `REASON.<KEY>` access in `server/src` and `ui/src` instead.

`AUTO_RETRY_REASONS` is **derived** from the `retryable` flag in both languages,
never a second list — a `Set` in JS because `failFarmRun` calls `.has()` on it,
a `frozenset` in Python so the farm cannot widen the server's retry policy.
Both types are pinned: a derived Array would answer `undefined` to `.has()` and
quietly pause every transient failure.

### The field bindings ship ONE shape too, for the same reason

There is no projection here either. The length the API enforces at intake and the
length a PM revision is held to are the **same number** — that is the entire
point of `fields.json`, and the bug HZ-134 closed was precisely that they were
not. Both bindings expose the authored table verbatim.

Each field carries **two names**, and the difference is the file's other job:

- **`name`** — the field's name on the API, i.e. the `POST /api/items` body key.
- **`column`** — its `work_item` column, which is also the key a PM patch and the
  `UPDATE work_item` statement use.

They differ for exactly one field: `outcome` is stored in `desc`. That mapping
used to be implicit in two unrelated files, with each side re-deriving it. It
lives here now and nowhere else.

The two flags say who may write the field, in domain language rather than layer
language:

- **`settableAtIntake`** — a human may set it when the item is created.
  `intakeFields()` is what `POST /api/items` builds its body properties from.
  `persona` is deliberately false: it is assigned by an agent or at a gate.
- **`agentRevisable`** — an agent may patch it later. `patchLimits()` keys by
  `column` and is what `farm/pm_steps.py`'s `PATCH_FIELDS` and
  `server/src/orchestrator.js`'s `FARM_PATCH_FIELDS` both are, so the two sides
  of the wire cannot disagree about which fields exist. `persona` is false here
  too, as of HZ-125: the specialist routing tag became a `{agent: persona id}`
  map carried under a `personas` patch key, validated per agent against the
  registry and written to `personas_json`. The `persona` column is still
  declared — it is a real, legacy, read-only column that pre-HZ-125 items carry
  a value in — but nothing patches it any more, so it must not appear in either
  derived patch list.

Three things adjacent to a field limit are deliberately **not** here:

- **`required: ['title', 'outcome', 'metric']`** stays a literal in
  `server/src/app.js`, and so does the `priority` enum. Neither is a length, so
  neither belongs in a file about lengths — but it does mean the same route reads
  from two homes. `api-field-limits-derived.test.mjs` asserts every `required`
  name is a property the derived fragment defines, so the split cannot silently
  break.
- **`PATCH_FIELD_LABELS`** (`server/src/orchestrator.js`) — "Outcome", "Success
  metric". Display copy, which guardrail 5 keeps out of `domain/`.
  `domain-fields-consumers.test.mjs` drives `stepCommentBody` with every patchable
  column set, so a field written to the database but missing from the comment
  fails.
- **`MARKED_PATCH_FIELDS`** (`farm/pm_steps.py`) — which over-long fields get a
  truncation marker. A marking policy, not a limit.

**`maxLength` is an INTAKE cap, not a database invariant.** HZ-114's truncation
marker is appended *after* the cut, so a PM revision that ran over lands in
`work_item` **longer** than the declared maximum for that column — content inside
the budget, note outside it. That is intended: squeezing the marker inside the
budget would eat real content to make room for a message about eating real
content. Pinned by `farm/tests/test_field_limits.py`.

**Two over-limit values are deliberately not marked.** Both predate HZ-134 and
are unchanged by it, but "every over-limit value is marked" is the obvious wrong
reading of the rule above, so they are stated here rather than left to a reader
who trusts it:

- **The specialist routing tag** is not in `MARKED_PATCH_FIELDS`. It is a
  registry-validated routing id, not prose, and a value that overruns its cap
  matches no known persona and is discarded either way — so it is hard-sliced,
  silently. Since HZ-125 it is the `personas` map rather than a `persona`
  string, so its cap is `farm/pm_steps.py`'s `PERSONA_ID_MAX_CHARS` rather than
  a `maxLength` in this document.
  `test_the_routing_tag_is_still_hard_cut_with_no_marker_and_that_is_deliberate`
  pins that, reading the cap off the module so it cannot go vacuous.
- **A single run-on token with no space anywhere** (a URL or a hash longer than
  the whole budget) is returned whole and unmarked. `_mark_truncated` has no
  boundary to cut at, and cutting mid-token would corrupt the value rather than
  shorten it.

One more caveat, on the field taking the biggest jump: a long `outcome` revision
is **reverted by the next GitHub webhook sync**. `store.js`'s `upsertFromGithub`
rewrites `desc` from the parsed issue body unconditionally, where `metric` and
`guardrails` have an `|| row.metric` fallback. Pre-existing at any cap length and
out of scope here — which is why `guardrails`, not `desc`, is the field
`server/test/pm-revision-full-length.test.mjs` proves the full-length write on.

## Consumers

Imported by relative path. No npm workspace, no published package, no new
dependency — the folder is *shaped* so it could become a package later without
moving again, but it is not one today (`domain-no-drift-scaffolding.test.mjs`
asserts that, including that `domain/package.json` does not exist).

| Consumer | How |
| --- | --- |
| `server/src`, `server/test` | `import … from '../../domain/js/lifecycle.js'` |
| `ui/src` | `import … from '../../../domain/js/lifecycle.js'` |
| `e2e/` | `import … from '../domain/js/lifecycle.js'`, `'../../domain/js/priorities.js'` |
| `farm/` | `from domain.py import fields, priorities, reasons, steps` |

The reason vocabulary has two consumers, by the same relative paths:
`server/src/orchestrator.js` (which classifies a failure) and
`ui/src/domain/pauseReason.js` (which renders the pause banner). The farm reaches
it through `reasons.REASON[…]` in `farm/step_agent.py`, `farm/farmd.py` and
`farm/pm_steps.py`.

The priority vocabulary has the widest consumer list of the four, which is why it
was the most duplicated: `server/src/db.js` (the `CHECK` constraint),
`server/src/store.js`, `server/src/github.js`, `server/src/app.js` and
`server/src/priorityLabels.js` on the server; `ui/src/components/NewItemModal.jsx`,
`ui/src/domain/lifecycle.js` and `ui/src/api/mockApi.js` in the UI; and
`farm/wizard.py` plus `farm/concierge_agent.py` in the farm.

`server/src/priorityLabels.js` is new and is **not** part of `domain/`. It owns
GitHub's *spelling* of a priority — the `priority: critical` label name, the
pattern that reads one back, and `priorityFromLabels` — which is an integration
detail, not domain data. Before HZ-135 the pattern existed twice byte-for-byte
(`store.js` and `github.js`, under two different names) and the name format lived a
file away from it, so we could have written a label the next sync could not read
and silently reverted a human's change on the following webhook.

The field limits have **no UI consumer**, and that is a real gap rather than a
design choice: `ui/src/components/NewItemModal.jsx` sets no `maxLength`, so a long
paste reaches the API and comes back 400. Pre-existing, unchanged by HZ-134, and
recorded here rather than left to be rediscovered.
`domain-consumer-imports.test.mjs` would fail on a stale `ui/src` entry, so adding
one later is a deliberate act.

The Python side is a PEP 420 namespace package: no `__init__.py` at either
level, resolved off the repo root — which is on `sys.path` because `farmd` runs
as `python -m farm.farmd` from there and `farm/tests/conftest.py` inserts it.
`farm/tests/test_domain_import.py` is the guard on that.

`ui/vite.config.js` sets `server.fs.allow = ['..']` because `domain/` is
outside the Vite root: `vite build` and `vitest` resolve it on their own, but
the dev server would 403 without the allowlist.

The root `package.json` pins `engines.node >= 22`, because the JSON import
attribute is a **syntax** error before Node 20.10 — without the pin the server
would pass CI and fail at deploy time on an older runtime.

## What is deliberately NOT here

**No presentation.** `AGENTS` colours, `PHASE_ACCENT`, `PHASE_ACCENT_BG`,
`PRIORITY_COLORS` stay in the UI (`ui/src/domain/lifecycle.js`,
`ui/src/domain/agentTokens.js`), and `PRIORITY_LABEL_COLORS`' hex stays in
`server/src/github.js` because it is persisted to GitHub, which has no idea what a
CSS variable is. Both of those maps now **key off** `PRIORITY.*` rather than
re-typing the vocabulary — keyed by named constant, not by array position, so a
reordered `priorities.json` cannot silently recolour anything. `steps.json` contains no colour, accent or
theme key at any depth, asserted.

**No display copy either, and the priority vocabulary is where that line is
easiest to blur.** The WhatsApp wizard's numbered option line — `1) Critical 2)
High 3) Medium 4) Low` — is *derived* from the order declared here, which makes it
tempting to build beside the order it numbers. It is still a string shown to a
human, so it lives in `farm/wizard.py._priority_options`, and the GitHub label
spelling lives in `server/src/priorityLabels.js` for the same reason.
`domain-binding-hygiene.test.mjs` enforces the split on **both** bindings: the JS
half by named export, the Python half by set equality over the names the module
actually owns, so a new public name has to be argued for rather than appearing
quietly.

`reasons.json` is held to a **wider** bar than `steps.json` on this, because the
temptation is different. Sitting a `label` and a `detail` next to the `retryable`
flag would read as harmless data and would move the pause banner's wording out
of the UI. So `reasons.json` forbids `label`/`detail`/`copy`/`title`/`message`
keys as well as colours, and `domain-binding-hygiene.test.mjs` asserts it.
`steps.json` cannot join that half: a step's `label` **is** its identity, the
thing every lookup resolves by, not a string shown to a human.

**No persona presentation.** `domain/personas.json` declares ids, membership,
defaults, legacy aliases and providers — never a label, initials, a colour or a
role-file path. `additionalProperties: false` at every level of
`personas.schema.json` makes that structural, and `domain-binding-hygiene.test.mjs`
pins both bindings' public names by set equality. The persona-agent →
lifecycle-agent bridge (`PERSONA_AGENT_ROLES`: `eng` → `Eng`) stays in
`ui/src/domain/personas.js` too.

**The one surviving duplicate.** `server/src/agentTokens.js` and
`ui/src/domain/agentTokens.js` both export `AGENTS`, and their `label` /
`initials` fields are the same by hand. They cannot merge: the server persists
a literal hex into an activity event's `color` column, and the UI renders a
theme-aware token (`var(--primary-ink)`) that
`ui/src/domain/eventColors.js` maps the stored hex onto. The duplication is
**reduced, not eliminated** — `domain-no-duplicate-exports.test.mjs` asserts the
overlap is exactly `{AGENTS}` and `personas.test.mjs` asserts the shared fields
still agree.

**`ui/design-system/Lifecycle Tracker.dc.html`** holds a third hand-copy of
the step labels — and, at line 352, a hand-copy of the priority colour map — and is
**explicitly excluded** from both the
"no step declared outside `domain/`" check (see `EXCLUDED_DIRS` in
`server/test/domain-one-declaration.test.mjs`) and the priority equivalent
(`domain-priority-literals.test.mjs`). The priority detector *does* fire on that
line; the file is excluded for what it is, not because the detector is wrong. It is a Design Compiler export:
non-executing, in no build, in no bundle, imported by nothing, and re-emitted
wholesale by the design tool. Nothing here can own it, and pinning its labels
would turn a design re-export into a test failure.

**Schema-only violations do not fail at import.** A `maxTurns` of the wrong
*type* loads fine in both bindings; a bad shape, a duplicate label or an
out-of-range phase does not. Closing that gap would mean a second, hand-written
schema validator in Python — exactly the duplicated logic this folder exists to
avoid. `domain-schema.test.mjs` catches it on the same CI run instead. Recorded
here as a known limit, not hidden.

## Safeguards, and what each actually proves

| Guard | Where | What it catches |
| --- | --- | --- |
| Schema + cross-field rules | `domain-schema.test.mjs` | An invalid table: bad kind, bad budget, missing farm field, duplicate label, out-of-range phase — including a real subprocess `import` over a tampered `steps.json`, which is what proves the binding *calls* its own validator |
| Cross-language fixtures | `fixtures/lifecycle-cases.json` + `domain-fixture-cases.test.mjs` + `farm/tests/test_lifecycle_fixtures.py` | The two bindings disagreeing about what a lookup, a projection or a validation rule *means*. Both suites run the same `shared` cases and assert they ran the pinned list |
| Hand-written label/order/budget pins | `domain-step-pins.test.mjs` | A renamed, reordered or re-budgeted step (guardrail 9). **Permanent — never delete this file** |
| Cross-language parity | `domain-parity.test.mjs` | The two bindings drifting. Its **load-bearing** leg is the spawned `python3` import, diffed against the JS binding |
| `STEP_CONFIG` drift | `farm/step_agent.py` (import time) + `farm/tests/test_step_agent.py` | A farm-lane step with no role config, or vice versa |
| `MOCK_STEP_BEHAVIOR` drift | `server/test/mock-step-behavior-drift.test.mjs` | The JS analogue of the above — demo mode and the whole e2e suite run on that map |
| Role-prompt labels | `server/test/role-prompt-labels.test.mjs` | `farm/roles/*.md` instructing an agent about a step that no longer exists |
| One declaration | `domain-single-source.test.mjs`, `domain-one-declaration.test.mjs` | A new hand-rolled copy of the table anywhere in the tree — including either binding growing one back |
| One lookup name | `domain-one-lookup-name.test.mjs` | The discarded `requiredIndex` name resolving again |
| Reason schema + load-time rules | `domain-reasons-schema.test.mjs` | An invalid vocabulary: a bad id shape, a duplicate id, a truthy-but-not-boolean flag, nothing retryable — including a real subprocess `import` over a tampered `reasons.json` |
| Hand-written reason pins | `domain-reason-pins.test.mjs` | Any change to the five declared ids or the four retryable ones, plus the `Set`/`frozenset` types `.has()` depends on. **Permanent — never delete this file** |
| No reason literal anywhere | `domain-reason-literals.test.mjs` | A reason string typed by hand in `server/src`, `ui/src` or `farm/`, and a second *collection* of reason ids anywhere outside `domain/` |
| No mistyped `REASON` key | `domain-reason-member-access.test.mjs` | `REASON.TYPO` in JS, which reads as `undefined` instead of throwing the way Python's dict does |
| Cross-language reason parity | `domain-reasons-parity.test.mjs` + `farm/tests/test_reasons.py` | The two reason bindings drifting. Compares the **paired** `(id, retryable)` table, not two independent lists |
| Every reason has banner copy | `ui/src/domain/pauseReason.test.js`, `ui/src/components/Tracker.test.jsx` | A reason declared in `reasons.json` that renders a blank pause banner — driven through the real `pauseReason()`, so it also proves the event-text regex extracts the id |
| Field schema + load-time rules | `domain-fields-schema.test.mjs` | An invalid field table: a missing column, a zero `maxLength`, a duplicate name or column, a `minLength` at-or-above its own `maxLength`, nothing settable at intake, nothing agent-revisable — including real subprocess imports, in **both** languages, over a tampered `fields.json` |
| Cross-language field fixtures | `fixtures/fields-cases.json` + `domain-fields-cases.test.mjs` + `farm/tests/test_fields_fixtures.py` | The two field validators disagreeing about what a rule *means*, or their messages drifting. Same set-equality / non-empty / pinned-manifest guards as the lifecycle fixture |
| Cross-language field parity | `domain-fields-parity.test.mjs` | The two field bindings drifting. Compares the authored table AND the derived `patch_limits` **including key order**, which `validate()` and `FARM_PATCH_FIELDS` both depend on |
| API limits are derived | `api-field-limits-derived.test.mjs` | A stale `maxLength` literal in `POST /api/items`. Posts each field at exactly its limit and one over, **through the real route** — plus a structural diff of the fragment against `fields.json` |
| PM limits are derived | `farm/tests/test_field_limits.py` | `PATCH_FIELDS` drifting from the declaration (order included), a superseded cap reappearing in `pm_steps.py`, a `pm.md` that lost its `{{FIELD_LIMITS}}` placeholder, and the marker-overshoot behaviour above |
| One field declaration | `domain-one-field-declaration.test.mjs` | A second copy of a field limit anywhere in the tree — structurally (three or more field/limit pairs in one file) and per-pair (set-equality allowlist) |
| Every column is real | `domain-fields-consumers.test.mjs` | A typo'd `column` in `fields.json`, which `completeFarmRun`'s `UPDATE work_item SET <column> = ?` would otherwise turn into a runtime SQL error mid-run. Checked against a real database via `PRAGMA table_info` |
| A PM revision can fill the field | `pm-revision-full-length.test.mjs`, `farm/tests/test_pm_steps.py` | A cap reappearing anywhere on the write path. Drives a 1,999-char `guardrails` revision through the real `POST /api/farm/steps/:runId/complete` and asserts the stored value byte-for-byte |
| Priority schema + load-time rules | `domain-priorities-schema.test.mjs` | An invalid vocabulary: a value that could not be safely interpolated into SQL, a case-only duplicate, a default outside the vocabulary, an empty list — including real subprocess imports, in **both** languages, over a tampered `priorities.json`. Also asserts the schema/load-time split is real by showing the schema passes what only the binding rejects |
| Cross-language priority fixtures | `fixtures/priorities-cases.json` + `domain-priorities-cases.test.mjs` + `farm/tests/test_priorities_fixtures.py` | The two priority validators disagreeing about what a rule *means*. Same set-equality / non-empty / pinned-manifest guards as the other two fixtures |
| Cross-language priority parity | `domain-priorities-parity.test.mjs` | The two priority bindings drifting. Compares the vocabulary **as an ordered sequence**, the default, and every `isPriority`/`is_priority` answer — plus that the Python side is a `tuple`, so the farm cannot widen what the server enforces |
| Message parity across languages | `farm/tests/test_priorities.py` | The two validators' error text drifting outside the fragment the fixture compares — e.g. Python's `json.dumps` spacing. Runs every rule through both implementations and diffs the FULL messages |
| Hand-written priority pins | `domain-priority-pins.test.mjs` | Any change to the four values, their ORDER, the default, the emitted SQL `CHECK` clause, the GitHub label name format, every label hex, every theme token, or the prose list in `concierge.md`. **Permanent — never delete this file** |
| No priority literal LIST anywhere | `domain-priority-literals.test.mjs` | A second declaration of the vocabulary, whole-tree, in any of the three shapes one takes: a quoted collection, an unquoted key set, or a regex alternation. Also names all ten repointed sites individually, so a gutted consumer fails |
| GitHub label behaviour | `priority-labels.test.mjs` | Metric 4, which had **zero** coverage before HZ-135. The `priorityFromLabels` matrix through the real `upsertFromGithub`, and `setPriorityLabel`'s exact POST bodies, stale-label `DELETE` and colour fallback against a stubbed `fetch` |
| The API enums are derived | `api-priority-enum-derived.test.mjs` | A stale priority literal in `POST /api/items`. Posts every declared value through the real route and reads the stored value back, plus a structural diff of the exported fragment against `priorities.json` |
| The UI picker is derived | `ui/src/components/NewItemModal.test.jsx` | Metric 2's UI leg, which had no test at any level. Renders the real modal and asserts the options equal the vocabulary **in order**, one per value, with the declared default selected |
| The picker is derived in the SHIPPED BUNDLE | `e2e/tests/02-create-item.spec.js` | The same claim one level down, in a real browser against `vite build`'s output rather than Vite's dev resolution. This journey already opened the intake modal but never touched the priority control, so a picker rendering **zero options** — the exact failure a dropped `priorities.json` produces, since the UI inlines it at build time — left all 31 e2e tests green. Now it selects a NON-default value, asserts the rendered options and their order, and reads the value back off the board card: picker → `POST /api/items` → the `CHECK` constraint the same list builds → render |
| The offline mock answers like the route | `ui/src/api/mockApi.test.js` | `createItem`'s `priority = DEFAULT_PRIORITY` drifting from `POST /api/items`' default. mock mode is the UI's stand-in backend with no server, and that default was the one priority-carrying branch of this change with no assertion at all — a drift only offline users would have seen |
| Persona schema + load-time rules | `domain-personas-schema.test.mjs` | An invalid registry: a path-unsafe id, a duplicate agent, a default from another agent, an undeclared primary agent, a legacy alias or provider key naming a dead pair — including real subprocess imports, in **both** languages, over a tampered `personas.json`. Also asserts the schema passes what only the bindings reject, and rejects a `label`/`initials`/`color`/`file` key |
| Cross-language persona fixtures | `fixtures/personas-cases.json` + `domain-personas-cases.test.mjs` + `farm/tests/test_personas_fixtures.py` | The two persona validators, `isPersona`/`is_persona` or `personaRoleFile`/`persona_role_file` disagreeing. Same set-equality / non-empty / pinned-manifest guards as the other fixtures |
| Cross-language persona parity | `domain-personas-parity.test.mjs` | The two persona bindings drifting — agent and id **order**, defaults, legacy aliases, providers, every membership answer and every declared role file (which must exist on disk). Also pins the document to the UI's hand-typed display table, value for value |
| Models: pins and coverage | `farm/tests/test_models_domain.py` + `domain-models.test.mjs` | A model changing at merge (the block is pinned to production, and every agent step's EFFECTIVE model is asserted), a steps.json agent with no default model, a step override naming no live step, or the two bindings loading different models |
| Every call takes its model from the resolver | `farm/tests/test_model_call_sites.py` | A `run_agent` call passing `model=`, omitting `agent=`, splatting `**kwargs`, or aliased past the check — named as `farm/<file>:<line>`. Also: the old `FARM_*_MODEL` vars in any tracked file, and a model id outside `domain/` |
| Persona document pins the farm registry | `farm/tests/test_personas_domain.py` | The farm leg of the above: the declared role files exist on disk and cover it exactly, and the farm/domain order plus legacy aliases equal hand-typed values |
| The wizard's text has not moved | `farm/tests/test_wizard.py` | A renumbered or reworded WhatsApp prompt. Both emitted strings pinned byte-for-byte, because for a bot the emitted string IS the behaviour |

One honest limit remains: `domain-no-drift-scaffolding.test.mjs`'s
`server.fs.allow` assertion is a **config-shape proxy**, not a dev-server boot
test; it is labelled as such in the test.

### How the priority no-literal scan differs, and why

`domain-priority-literals.test.mjs` is metric 3's mechanism, and it is shaped
differently from the reason scan below — deliberately, because the vocabularies are
different in kind.

**There is no single-literal tier.** Every priority value is an ordinary English
word. `High`, `Medium` and `Low` appear as *one-value* fixture data in fourteen
files that are all perfectly legitimate — a board test's `priority: 'Medium'`, an
e2e fixture row, a demo seed. A scan for those would be a fourteen-entry allowlist
protecting nothing. Metric 3's word is **list**, so the scan detects
**collections** only: three or more distinct values inside a three-line window.

**Three shapes count as a collection**, because the vocabulary was written in all
three before this change:

- a **quoted** collection — `['Critical', 'High', …]`, `("Critical", …)`;
- an **unquoted key set** — `{ Critical: '9C333E', High: 'DFA200', … }`, which is
  exactly what both colour maps were. Without this tier the scan would have passed
  on the two files the change works hardest on, and the named-constant keying
  would be unverified ceremony;
- an **alternation** — the folded form as a token of a pipe-separated *run*, which
  is how the label pattern spelled the list in two files at once, and how prose
  shorthands it.

  That tier reads a **run**, not a value sitting between two delimiters. The
  stricter reading required a delimiter before *and* after, which scored the first
  and last branch zero — so a bare four-value alternation with no surrounding
  parens yielded two hits and fell under the threshold. `README.md` described the
  GitHub label vocabulary in exactly that shape and this scan walked past it, which
  is the failure the run form fixes. It is also *narrower* where it counts: a
  markdown table row (pipes separated by spaces) and parenthesised prose such as
  `(high performance)` both score zero, so a docs table naming the vocabulary never
  needs allowlisting.

**One exclusion makes it usable**, and it is structural rather than an allowlist:
a value in **object-property value position** (preceded by `:`) does not count.
That is what clears `server/src/db.js`'s demo seeds, `ui/src/api/mockApi.js`'s,
`e2e/global-setup.js`'s and the Design Compiler export's — four production and
fixture files, none of which needed naming. An *array element* is preceded by `[`
or `,`, so a real list still fires, including inside `"priorities": [...]`.

**The accepted limit, stated rather than hidden:** a map keyed *by number* whose
values are priorities — `{"1": "Critical", "2": "High", …}`, which is what
`wizard.py`'s `_PRIORITY_NUMS` used to be — escapes the value-position exclusion
and matches neither other tier. That specific shape is covered instead by
`test_the_numbering_helpers_follow_their_argument_not_the_live_document` in
`farm/tests/test_wizard.py`, which drives `wizard._priority_by_number` with a
fabricated vocabulary.

Two files outside `domain/` may hold a collection, by set equality so a stale entry
also fails: `domain-priority-pins.test.mjs` (typing the values out *is* what a pin
is) and `farm/tests/fake_claude` (a stand-in for the `claude` CLI, exec'd by bare
name from an arbitrary workspace clone with no package context, so it cannot reach
`domain.py`).

`farm/roles/concierge.md` is correctly **not** a hit: only one value is quoted
there, and the other three are bare prose. It is pinned separately, anchored on
content rather than a line number, because it is an LLM prompt and rewriting it
would be the behaviour change guardrail 1 forbids.

### How the no-literal scan actually works

`domain-reason-literals.test.mjs` is the mechanism that closes the typo class
HZ-132 exists to kill, so its pattern is part of the contract rather than an
implementation detail. It is **two-tier**, over comment-stripped text, scoped to
the three roots the criterion names (`server/src`, `ui/src`, `farm/`):

- `never_picked_up`, `turn_cap` and `required_input_incomplete` are matched as
  **bare words**. They appear nowhere else in this repo, and a bare-word rule is
  strictly stronger — it catches an unquoted object key, which was exactly the
  old shape of `CATEGORY_COPY`.
- `timeout` and `unreachable` are ordinary words (`timeout` is a Playwright
  option, an `httpx` kwarg and a config key). Matching them bare hits 70+ files.
  They are matched only in **reason-shaped positions**: inside quotes, or inside
  the parentheses of a `(reason)` event tag.

Comments are stripped on both sides, `#` included, so provenance prose is left
alone rather than reworded to satisfy a scanner. Three `farm/tests/` files are
allowlisted by name, each with its reason — two pin the exact value on the wire,
one is a genuine false positive (`kwargs.get("timeout")`).

`server/test` and `e2e/` are **out of scope on purpose**:
`domain-reason-pins.test.mjs` has to type the ids by hand — that is what a pin
is — and `e2e/tests/13-pause-reason.spec.js` runs byte-identical as the
behaviour-unchanged proof. The wider "no second definition outside `domain/`"
guardrail is covered separately, whole-tree, by looking for a *collection* of
three or more ids rather than by counting mentions per file.

## Gate cost

`npm test` runs `ui/scripts/verify-base-build.mjs`, which executes the literal
`HORIZON_BASE=/horizon/ npm --prefix ui run build`, asserts the emitted
`ui/dist/index.html` references `/horizon/assets/` **and that the emitted JS
bundle contains a step label, a reason id and the whole ordered priority
sequence**, then deletes `ui/dist` so no `/horizon/`-based
bundle is left for a local `vite preview`. **Measured: ~2.7s** (2.1s of that is
Vite). The bundle-contents assertion is the one that matters here: a build can
succeed while emitting `steps.json` as a separate asset that then 404s under the
`/horizon/` base, leaving the board empty in production with every suite green.

There is **no linter** in this repo. Neither the root nor `ui/package.json`
defines a `lint` script, and `farm/checks.py` only runs one if present — so the
linter leg of the guardrail gate is a **no-op**. A green gate is not lint
coverage. These files are now *lintable*, which they were not before; nothing in
CI yet proves they are lint-clean. Adding a linter stays out of scope (it needs
a dependency).
