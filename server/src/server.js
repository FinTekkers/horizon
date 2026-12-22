// Boot entry: build the app (routes live in app.js), listen, start the
// orchestrator and GitHub sync loops.

import { buildApp } from './app.js'
import { forKind } from './backends/index.js'
// A second line on purpose: tests pin the line above exactly.
import { refreshReviewStatus } from './backends/index.js'
import { addMainHeadListener } from './backends/index.js'
import { startArtifactPrune } from './backends/artifactPrune.js'
import * as orchestrator from './orchestrator.js'
import * as gateNotifier from './gateNotifier.js'
import * as caretaker from './caretaker.js'
import * as caretakerActor from './caretakerActor.js'
import * as caretakerRuling from './caretakerRuling.js'
import * as caretakerAsks from './caretakerAsks.js'
import * as askReview from './askReview.js'
import * as autoResolve from './autoResolve.js'
import * as mainHealth from './mainHealth.js'
import * as heldAccept from './heldAccept.js'
import * as farmHealth from './farmHealth.js'
import * as features from './features.js'
import * as accountPurge from './accountPurge.js'
import * as fullSuiteRun from './fullSuiteRun.js'
import { linkSpawned, spawnItems } from './spawn.js'
import { FARM_URL, POLL_INTERVAL_MS, PORT } from './config.js'

const fastify = buildApp()

try {
  await fastify.listen({ port: PORT })
} catch (err) {
  fastify.log.error(err)
  process.exit(1)
}

orchestrator.init(fastify.log)
// HZ-563: arms the Farm health loop. It reads the box, services and farmd's
// /farm/status in the background, only while an admin has the page or menu
// open; the route only serves its cache.
farmHealth.startFarmHealth({ log: fastify.log })
// HZ-1021: the server's feature detection, in the background: never awaited.
features.startDetection()
// HZ-360: after the orchestrator, so its drain-end release runs first; before
// the caretaker, so an Approve held through the deploy claims its pre-merge
// before Autopilot looks. Also releases, once, what a deploy's restart held.
heldAccept.init(fastify.log, { gateActions: fastify.gateActions })
// After the orchestrator, so boot-time re-dispatches have already settled the
// cursors this reads. A no-op unless WA_NOTIFY_ENABLED=1 (HZ-141).
gateNotifier.init(fastify.log)
// HZ-270: records "caretaker would …" events for Autopilot shadow/on projects
// only; an 'off' project's items are never selected.
caretaker.init(fastify.log)
// HZ-271: acts on 'on'-mode decisions at gates 5, 10 and 15 through the same
// gateActions the UI routes call. Registered AFTER caretaker.init so, on any
// change, the decision row is written before this looks for it. HZ-296: the
// gate-13 pass re-reads an unknown mergeability through the existing helper.
// HO-877: and an sl diff's review status, read through farmd, never sl.
caretakerActor.setReviewStatus(refreshReviewStatus)
caretakerActor.init(fastify.log, { gateActions: fastify.gateActions, refreshMergeable: forKind('github').review.refreshPrMergeable })
// HZ-273: rules on 'Operator must decide:' arrivals at gates 5 and 10 for
// Autopilot 'on' projects — edits only the named issue-body lines, then sends
// back with a note through the same gateActions.
caretakerRuling.init(fastify.log, { gateActions: fastify.gateActions })
// HZ-729: one independent review per open ask, on a provider other than the
// ask's author (Muse by default). Writes only the ask_review table.
askReview.init(fastify.log)
// HZ-731: with Autopilot 'on', files the asks the reviewer accepted or
// amended, pings the owner for the rest, and pings when an open blocking ask
// holds a gate. Never dismisses. Its pings go out with caretakerActor's.
caretakerAsks.init(fastify.log, { spawnItems, linkSpawned })
// HZ-641: the daily purge of cancelled customers' data. Off unless
// ACCOUNT_PURGE=on.
accountPurge.init(fastify.log)
// HZ-1084: the daily off-peak run of every suite on main. Off with
// FULL_SUITE_RUN=off; it never takes a check slot an item could use.
fullSuiteRun.init(fastify.log)
// Before polling starts, so the first tick already seeds main's head (HZ-235).
autoResolve.startAutoResolve(fastify.log)
// HZ-1074: also before polling, so the first tick queues each repo's main
// check; a run a restart cut short is checked again from that tick.
mainHealth.startMainHealth(fastify.log, { subscribe: addMainHeadListener })
forKind('github').tracker.startPolling(fastify.log)
// HO-890: the daily artifact sweep for every backend (GitHub and sl), each
// through its Artifact port. Each adapter's own cursor holds it to once per
// 24h across restarts; one backend's failure never stops another's.
startArtifactPrune(fastify.log)
// HO-875: the sl backend's Task sync (GitHub's runs in its poll loop above):
// each sl Task's state and new comments, read through farmd. With no farm
// configured the sl Tracker is a placeholder (backends/sl.js), so it is not
// scheduled; pollOnce sends nothing when no repo is on sl.
let slTaskPollInFlight = false
const pollSlTasks = async () => {
  if (slTaskPollInFlight) return
  slTaskPollInFlight = true
  try {
    const { changed } = await forKind('sl').tracker.pollOnce(fastify.log)
    if (changed > 0) fastify.log.info(`sl Task poll: ${changed} item(s) updated`)
  } catch (err) {
    fastify.log.warn(`sl Task poll failed: ${err.message}`)
  } finally {
    slTaskPollInFlight = false
  }
}
if (FARM_URL) {
  pollSlTasks()
  setInterval(pollSlTasks, POLL_INTERVAL_MS).unref()
}
