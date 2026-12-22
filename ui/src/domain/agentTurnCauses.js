// HZ-1057: why an Agent-screen turn failed. The farm stores one of these
// codes on the turn (farm/project_agent_inbox.py CAUSES) and the Agent screen
// shows its message. server/src/farmHealth.js AGENT_TURN_CAUSES holds the
// same codes; server/test/agent-turn-causes-parity.test.mjs keeps the three
// in step. Copy from the approved design canvas. Only `no_reply` offers Retry.

export const NO_REPLY = 'no_reply'

export const CAUSE_MESSAGES = Object.freeze({
  agent_not_running: {
    title: 'The agent is not running',
    text: 'The farm may be deploying. Send it again in a minute.',
  },
  snapshot_timeout: {
    title: 'The snapshot timed out',
    text: 'The agent could not read the project status in time.',
  },
  model_error: {
    title: 'The model returned an error',
    text: 'The model service did not finish the reply.',
  },
  invalid_reply: {
    title: 'The answer could not be read',
    text: 'The agent answered in the wrong form twice, so the answer was dropped.',
  },
  [NO_REPLY]: {
    title: 'No reply after 10 minutes',
    text: 'The agent took the message but did not answer within 600 s.',
  },
})

// The message for a stored code, or null for no code or one this build does
// not know (a turn stored before HZ-1057 shows its own error text instead).
export const causeMessage = (code) => (typeof code === 'string' && Object.hasOwn(CAUSE_MESSAGES, code) ? CAUSE_MESSAGES[code] : null)
