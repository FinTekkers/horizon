// HZ-1035: Settings → Runs on is one short form — the project default at the
// top, only the steps that override it, and one Save that sends every change
// in one request behind one gate PIN. The summary and the request body are the
// same list. Structure follows the first-gate design canvas: the "Runs on"
// card, Project default (provider + model), Step overrides, Add override
// grouped Change / Task / Plan, the draft summary, then Cancel and Save; the
// save dialog repeats the summary and takes the PIN.

import { expect, test, vi, afterEach } from 'vitest'
import { render, cleanup, fireEvent, screen, within } from '@testing-library/react'
import * as api from '../../api'
import { STEPS, requiredStepIndex, kindStepIndex, DEPLOY_STEP_INDEX } from '../../../../domain/js/lifecycle.js'
import { choiceLabel, choiceValues } from '../../../../domain/js/providers.js'

vi.mock('../../api', () => ({
  setProjectEnabled: vi.fn(),
  setProjectAutopilot: vi.fn(),
  setProjectDefinitionsEnabled: vi.fn(),
  setProjectVisualPagesEnabled: vi.fn(),
  setProjectStepProvider: vi.fn(),
  setProjectRunsOn: vi.fn(async () => ({ ok: true })),
}))

import { ProjectRunsOn } from './ProjectControls'

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

const ELIGIBLE = STEPS.map((step, index) => ({ ...step, index })).filter((step) => step.kind === 'agent' && step.providerOverrideEligible)
const ARCH = requiredStepIndex('Architecture review')
const PLAN = requiredStepIndex('Draft implementation plan')
const OUTCOME = 0
const TASK_GUARDRAILS = kindStepIndex('Guardrails', 'task')
const MUSE_MODEL = choiceValues().find((value) => value.startsWith('muse:'))
const FARM = { value: 'claude:claude-opus-5-5', label: 'Claude · Opus 5.5', providerLabel: 'Claude', modelLabel: 'Opus 5.5' }

const project = (fields = {}) => ({ id: 3, name: 'Alpha', providerDefaults: {}, runsOnFarmDefault: FARM, ...fields })
// Today's shape: a project default and two per-step rows.
const loaded = () => project({ runsOnDefault: 'claude', providerDefaults: { [OUTCOME]: 'muse', [ARCH]: 'claude' } })

const runsOnSelects = () => screen.queryAllByRole('combobox', { name: / Runs on$/ })
const summaryLines = () => {
  const draft = screen.queryByText(/unsaved change/)?.closest('.project-runs-on__draft')
  return draft ? within(draft).getAllByRole('listitem').map((li) => li.textContent) : []
}
const saveButton = () => screen.getByRole('button', { name: /^Save/ })
const openPicker = () => fireEvent.click(screen.getByRole('button', { name: 'Add override' }))
const pick = (name) => {
  openPicker()
  fireEvent.click(screen.getByRole('option', { name }))
}

// Change the default, add one override, remove another.
function makeThreeEdits() {
  fireEvent.change(screen.getByRole('combobox', { name: 'Project default provider' }), { target: { value: 'muse' } })
  fireEvent.change(screen.getByRole('combobox', { name: 'Project default model' }), { target: { value: MUSE_MODEL.split(':')[1] } })
  pick(STEPS[PLAN].label)
  fireEvent.click(screen.getByRole('button', { name: `Remove ${STEPS[ARCH].label} override` }))
}
const THREE_CHANGES = [
  { target: 'default', from: 'claude', to: MUSE_MODEL },
  { target: PLAN, from: 'default', to: MUSE_MODEL },
  { target: ARCH, from: 'claude', to: 'default' },
]

function savePin(pin) {
  fireEvent.click(saveButton())
  const dialog = screen.getByRole('dialog', { name: 'Save Runs on for Alpha' })
  fireEvent.change(within(dialog).getByLabelText('Gate PIN'), { target: { value: pin } })
  fireEvent.click(within(dialog).getByRole('button', { name: /^Save \d+ change|^Try again/ }))
  return dialog
}

// ---- metric 3: no overrides ----

test('with no overrides: the farm default is named, the list is empty and there is no per-step select', () => {
  render(<ProjectRunsOn project={project()} />)
  expect(screen.getByText(/Not set, so steps use the farm default:/).textContent).toBe('Not set, so steps use the farm default: Claude · Opus 5.5.')
  const provider = screen.getByRole('combobox', { name: 'Project default provider' })
  expect(provider.value).toBe('default')
  expect(provider.selectedOptions[0].textContent).toBe('Farm default (Claude)')
  const model = screen.getByRole('combobox', { name: 'Project default model' })
  expect(model.disabled).toBe(true)
  expect(model.selectedOptions[0].textContent).toBe('Farm default (Opus 5.5)')
  expect(screen.getByText(`No overrides. All ${ELIGIBLE.length} steps use the project default.`)).toBeTruthy()
  expect(screen.queryByRole('list', { name: 'Step overrides' })).toBeNull()
  expect(runsOnSelects()).toHaveLength(0)
  // The two project-default selects are the only ones.
  expect(screen.getAllByRole('combobox').map((s) => s.getAttribute('aria-label'))).toEqual(['Project default provider', 'Project default model'])
  expect(screen.getByText('No changes')).toBeTruthy()
  expect(saveButton().disabled).toBe(true)
  expect(screen.getByRole('button', { name: 'Cancel' }).disabled).toBe(true)
})

// ---- metric 5: today's per-step rows open as overrides ----

test("today's per-step rows open as exactly those override rows, values unchanged", () => {
  render(<ProjectRunsOn project={loaded()} />)
  const rows = within(screen.getByRole('list', { name: 'Step overrides' })).getAllByRole('listitem')
  expect(rows.map((row) => row.querySelector('.project-runs-on__name').textContent)).toEqual([STEPS[OUTCOME].label, STEPS[ARCH].label])
  expect(screen.getByRole('combobox', { name: `${STEPS[OUTCOME].label} provider` }).value).toBe('muse')
  expect(screen.getByRole('combobox', { name: `${STEPS[OUTCOME].label} model` }).value).toBe('')
  expect(screen.getByRole('combobox', { name: `${STEPS[ARCH].label} provider` }).value).toBe('claude')
  expect(screen.getByText(`Step overrides · 2 of ${ELIGIBLE.length}`)).toBeTruthy()
  expect(screen.getByRole('combobox', { name: 'Project default provider' }).value).toBe('claude')
  expect(screen.getByText('For reference, the farm default is Claude · Opus 5.5.')).toBeTruthy()
  expect(saveButton().disabled).toBe(true)
})

// ---- metric 1: three edits, one Save, one PIN, one request ----

test('three edits list three summary lines; one Save sends one request whose body is exactly that list', async () => {
  render(<ProjectRunsOn project={loaded()} />)
  makeThreeEdits()
  expect(summaryLines()).toEqual([
    `Default: Claude → ${choiceLabel(MUSE_MODEL)}`,
    `${STEPS[PLAN].label}: override added (${choiceLabel(MUSE_MODEL)})`,
    `${STEPS[ARCH].label}: override removed, uses project default`,
  ])
  expect(screen.getByText('3 unsaved changes')).toBeTruthy()
  expect(screen.getByText('All saved together, or none')).toBeTruthy()

  fireEvent.click(saveButton())
  const dialog = screen.getByRole('dialog', { name: 'Save Runs on for Alpha' })
  // The dialog repeats the summary word for word.
  expect(within(dialog).getByText('Your gate PIN applies these 3 changes together.')).toBeTruthy()
  expect(within(dialog).getAllByRole('listitem').map((li) => li.textContent)).toEqual(summaryLines())
  fireEvent.change(within(dialog).getByLabelText('Gate PIN'), { target: { value: '4321' } })
  fireEvent.click(within(dialog).getByRole('button', { name: 'Save 3 changes' }))

  await screen.findByText('Saved 3 changes.')
  expect(api.setProjectRunsOn).toHaveBeenCalledTimes(1)
  const [projectId, body, opts] = api.setProjectRunsOn.mock.calls[0]
  expect(projectId).toBe(3)
  expect(body).toEqual(THREE_CHANGES)
  expect(body).toHaveLength(3)
  expect(opts).toEqual({ pin: '4321' })
  expect(screen.queryByRole('dialog')).toBeNull()
})

test('a refused PIN keeps the dialog, the draft and its summary; nothing more is sent', async () => {
  api.setProjectRunsOn.mockRejectedValueOnce(Object.assign(new Error('human_gate_key_required'), { status: 401 }))
  render(<ProjectRunsOn project={loaded()} />)
  makeThreeEdits()
  const before = summaryLines()
  const dialog = savePin('0000')

  const alert = await within(dialog).findByRole('alert')
  expect(alert.textContent).toBe('Wrong gate PIN. Nothing was saved. All 3 changes are still in your draft.')
  expect(within(dialog).getByRole('button', { name: 'Try again' })).toBeTruthy()
  expect(api.setProjectRunsOn).toHaveBeenCalledTimes(1)

  fireEvent.click(within(dialog).getByRole('button', { name: 'Back to edit' }))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(summaryLines()).toEqual(before)
  expect(saveButton().textContent).toBe('Save 3 changes')
  expect(screen.queryByText(/^Saved/)).toBeNull()
})

// ---- guardrail 3: the PIN covers exactly the summary ----

test('a reverted edit drops out of the summary and the body', async () => {
  render(<ProjectRunsOn project={loaded()} />)
  const outcome = screen.getByRole('combobox', { name: `${STEPS[OUTCOME].label} provider` })
  fireEvent.change(outcome, { target: { value: 'claude' } })
  fireEvent.click(screen.getByRole('button', { name: `Remove ${STEPS[ARCH].label} override` }))
  expect(summaryLines()).toHaveLength(2)
  // Set step 0 back to what it was: its line goes.
  fireEvent.change(outcome, { target: { value: 'muse' } })
  expect(summaryLines()).toEqual([`${STEPS[ARCH].label}: override removed, uses project default`])
  savePin('4321')
  await screen.findByText('Saved 1 change.')
  expect(api.setProjectRunsOn.mock.calls[0][1]).toEqual([{ target: ARCH, from: 'claude', to: 'default' }])
})

test('reverting the only edit disables Save and sends nothing', () => {
  render(<ProjectRunsOn project={loaded()} />)
  const provider = screen.getByRole('combobox', { name: 'Project default provider' })
  fireEvent.change(provider, { target: { value: 'muse' } })
  expect(saveButton().disabled).toBe(false)
  fireEvent.change(provider, { target: { value: 'claude' } })
  expect(summaryLines()).toEqual([])
  expect(saveButton().disabled).toBe(true)
  fireEvent.click(saveButton())
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(api.setProjectRunsOn).not.toHaveBeenCalled()
})

test('Cancel drops every edit and sends nothing', () => {
  render(<ProjectRunsOn project={loaded()} />)
  makeThreeEdits()
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(summaryLines()).toEqual([])
  expect(screen.getByRole('combobox', { name: 'Project default provider' }).value).toBe('claude')
  expect(within(screen.getByRole('list', { name: 'Step overrides' })).getAllByRole('listitem')).toHaveLength(2)
  expect(api.setProjectRunsOn).not.toHaveBeenCalled()
})

// ---- guardrail 1: Add override offers eligible, not-yet-overridden steps only ----

test('Add override is grouped Change / Task / Plan, never offers deploy or a gate, and greys out overridden steps', () => {
  render(<ProjectRunsOn project={project({ providerDefaults: { [ARCH]: 'muse', [TASK_GUARDRAILS]: 'claude' } })} />)
  openPicker()
  const picker = screen.getByRole('listbox', { name: 'Pick a step to override' })
  expect(within(picker).getAllByRole('group').map((g) => g.getAttribute('aria-label'))).toEqual(['Change', 'Task', 'Plan'])
  const options = within(picker).getAllByRole('option')
  expect(options).toHaveLength(ELIGIBLE.length)
  const offered = options.filter((o) => o.getAttribute('aria-disabled') !== 'true').map((o) => o.getAttribute('aria-label'))
  const taken = options.filter((o) => o.getAttribute('aria-disabled') === 'true').map((o) => o.getAttribute('aria-label'))
  expect(taken).toEqual([STEPS[ARCH].label, `Task ${STEPS[TASK_GUARDRAILS].label}`])
  expect(offered).toHaveLength(ELIGIBLE.length - 2)
  const deploy = STEPS[DEPLOY_STEP_INDEX].label
  const gates = STEPS.filter((step) => step.kind === 'gate').map((step) => step.label)
  for (const label of [...offered, ...taken]) {
    expect(label.endsWith(deploy)).toBe(false)
    expect(gates.some((gate) => label.endsWith(gate))).toBe(false)
  }
  // An overridden step cannot be picked again.
  fireEvent.click(within(picker).getByRole('option', { name: STEPS[ARCH].label }))
  expect(summaryLines()).toEqual([])
  expect(within(picker).getAllByText('uses project default')).toHaveLength(ELIGIBLE.length - 2)
})

// ---- guardrail 4: the design canvas's structure ----

test('the form follows the canvas: Runs on card, Project default, Step overrides, Add override, summary, then Cancel and Save', () => {
  render(<ProjectRunsOn project={loaded()} />)
  makeThreeEdits()
  const card = screen.getByRole('region', { name: 'Runs on' })
  const text = card.textContent
  const order = ['Project default', 'Step overrides · 2 of', 'Add override', 'What each step runs on', '3 unsaved changes', 'All saved together, or none', 'Cancel', 'Save 3 changes']
  const at = order.map((s) => text.indexOf(s))
  expect(at.every((i) => i >= 0)).toBe(true)
  expect([...at].sort((a, b) => a - b)).toEqual(at)
  // The removed row stays until Save, with Undo; the added row is marked new.
  expect(screen.getByText('will use project default')).toBeTruthy()
  expect(screen.getByText('removing')).toBeTruthy()
  expect(screen.getByText('new')).toBeTruthy()
  expect(screen.getByText('changed')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: `Undo remove ${STEPS[ARCH].label}` }))
  expect(summaryLines()).toHaveLength(2)
})

// ---- a refused save keeps the draft ----

test('one invalid change refuses the save: the row is marked, the draft stays', async () => {
  api.setProjectRunsOn.mockRejectedValueOnce(Object.assign(new Error('provider_not_eligible'), { status: 400, target: PLAN }))
  render(<ProjectRunsOn project={loaded()} />)
  makeThreeEdits()
  savePin('4321')
  const alert = await screen.findByRole('alert')
  expect(alert.textContent.startsWith(`Nothing was saved. ${STEPS[PLAN].label}: `)).toBe(true)
  expect(alert.textContent).toMatch(/Your other 2 changes are still in the draft\.$/)
  expect(screen.getByText('refused')).toBeTruthy()
  expect(summaryLines()).toHaveLength(3)
})

test('a stale save says someone else changed Runs on and keeps the draft', async () => {
  api.setProjectRunsOn.mockRejectedValueOnce(Object.assign(new Error('stale'), { status: 409, target: ARCH }))
  render(<ProjectRunsOn project={loaded()} />)
  makeThreeEdits()
  savePin('4321')
  expect((await screen.findByRole('alert')).textContent).toMatch(/Someone else changed Runs on/)
  expect(summaryLines()).toHaveLength(3)
})
