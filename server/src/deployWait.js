// HZ-275: what the farm's Deploy step needs to wait for an item's release to
// go live before its smoke check — the target's state dir (the farm reads
// only last-good-tag and self-deploy.log there) and the wait bound. The wait
// itself runs in the farm (farm/step_agent.py wait_until_release_live), which
// outlives the horizon-server restart a Horizon self-deploy causes.
//
// Read-only: nothing here runs a deploy. The state dir comes from spawnEnv,
// so it is the very HORIZON_STATE_DIR the deploy script writes to.

import { DEPLOY_WAIT_MS } from './config.js'
import { deployOkLine, deployOutcomeFor, resolveTarget, spawnEnv } from './deploy.js'
import { isTenantRepo } from './tenantTokens.js'

// Null when the repo has no deploy target. A grpc-health target also carries
// its health URL, so the Deploy step checks gRPC health instead of loading a
// web page (a gRPC-only port is not one).
// HZ-333: `startedAt` (ms) is when a deploy queue batch's deploy started; the
// wait bound then counts from it, not from this dispatch.
// A tenant's Deploy step runs as the project's run user, who cannot read this
// server user's state dir (HZ-758). So when `tag` is already live here, a
// tenant's wait says so (`confirmed_live`) and carries the release's DEPLOY OK
// line; the farm then reads neither file. Internal repos never get these.
// HZ-1072: `mergeSha` is the queue entry's merge commit. The farm then also
// counts the release live when last-good-tag names a newer release whose
// commit has that merge as a git ancestor.
export function deployWaitFor(repoFullName, { startedAt = null, now = Date.now(), tag = null, mergeSha = null } = {}) {
  const target = resolveTarget(repoFullName)
  if (!target) return null
  const waitMs = startedAt == null ? DEPLOY_WAIT_MS : Math.max(0, DEPLOY_WAIT_MS - (now - startedAt))
  const wait = { state_dir: spawnEnv(target).HORIZON_STATE_DIR, timeout_s: waitMs / 1000 }
  if (target.healthCheckType === 'grpc-health') {
    wait.health_check_type = 'grpc-health'
    wait.health_url = target.healthUrl
  } else if (target.healthCheckType === 'registry-publish') {
    // The deploy script only reports DEPLOY OK once the registries published,
    // so the release going live is the whole check.
    wait.health_check_type = 'registry-publish'
  } else if (target.healthCheckType === 'deploy-log') {
    // HZ-353: a code-only deploy restarts nothing; its script logs DEPLOY OK
    // only once the tag is installed and its offline tests passed.
    wait.health_check_type = 'deploy-log'
  }
  if (typeof mergeSha === 'string' && mergeSha) wait.merge_sha = mergeSha
  if (tag && isTenantRepo(repoFullName) && deployOutcomeFor(target, tag) === 'live') {
    wait.confirmed_live = true
    const okLine = deployOkLine(target, tag)
    if (okLine) wait.deploy_ok_line = okLine
  }
  return wait
}
