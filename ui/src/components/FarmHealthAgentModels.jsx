import { dayTime } from './farmHealthFormat'

// HZ-1046: Farm health's Agent models section, from the snapshot's `models`
// block: one card per provider with farmd's and the server's view of it and
// its models, then the two fallback orders — the server's dispatch chain for
// the implement step and farmd's order after a model-unavailable refusal.
// Read-only and advisory: it never changes the page colour.

const yes = (v) => (v ? 'Yes' : '—')
const viewText = (state) => (state === 'on' ? 'on' : state === 'off' ? 'off' : '—')
const viewTone = (state) => (state === 'on' ? 'green' : state === 'off' ? 'red' : 'muted')

// The provider card's badge: [tone, text].
function providerBadge(p) {
  if (p.farm?.state === 'off') return ['red', `Off on this box: ${p.farm.reason || 'off on farmd'}`]
  if (p.farm?.state == null) return ['muted', 'Farm view unknown']
  if (p.server?.state === 'off') return ['amber', 'Off on the server only']
  return ['green', 'Can run here']
}

function ProviderCard({ provider }) {
  const [tone, badge] = providerBadge(provider)
  const headId = `farm-health-models-${provider.name}`
  return (
    <article aria-labelledby={headId} className="farm-health__card" data-testid={`farm-health-provider-${provider.name}`}>
      <div className="farm-health__card-head">
        <h3 id={headId} className="farm-health__h3 farm-health__design-title">
          {provider.label || provider.name}
        </h3>
        <span className={`farm-health__design-badge farm-health__design-badge--${tone}`}>{badge}</span>
      </div>
      <div className="farm-health__provider-views">
        <span>
          <span className={`farm-health__dot farm-health__dot--${viewTone(provider.farm?.state)}`} aria-hidden="true" />
          Farmd: {viewText(provider.farm?.state)}
        </span>
        <span>
          <span className={`farm-health__dot farm-health__dot--${viewTone(provider.server?.state)}`} aria-hidden="true" />
          Server: {viewText(provider.server?.state)}
          {provider.server?.state === 'off' && provider.server.reason ? ` (${provider.server.reason})` : ''}
        </span>
      </div>
      <table className="farm-health__table farm-health__models-table">
        <thead>
          <tr>
            <th>Model</th>
            <th>Selectable</th>
            <th>Default</th>
            <th>Usage limit</th>
            <th>Last ran</th>
          </tr>
        </thead>
        <tbody>
          {(provider.models || []).map((m) => (
            <tr key={m.id} data-model={m.id}>
              <td>
                {m.label || m.id}
                <span className="farm-health__model-id">{m.id}</span>
              </td>
              <td data-label="Selectable">{m.selectable ? 'Yes' : 'No'}</td>
              <td data-label="Default">{yes(m.default)}</td>
              <td data-label="Usage limit">
                {dayTime(m.limitedUntil) ? <span className="farm-health__tag farm-health__tag--amber">until {dayTime(m.limitedUntil)}</span> : '—'}
              </td>
              <td data-label="Last ran">{dayTime(m.lastRanAt) || '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </article>
  )
}

// One rung's words, by its state.
function rungText(rung, labelOf) {
  if (rung.usedNow) return 'Used now'
  if (rung.state === 'skipped') return `Skipped: ${labelOf(rung.provider)} is off on the server and chain skip is on`
  if (rung.state === 'limited') return `Usage limit until ${dayTime(rung.until) || 'an unknown time'}`
  if (rung.state === 'farm-off') return 'Off on farmd: the server would send the step here and farmd would refuse it'
  return 'Ready'
}

function Rung({ n, rung, cls, text }) {
  return (
    <li className={`farm-health__rung farm-health__rung--${cls}`} data-state={rung.state} data-testid={`farm-health-rung-${rung.provider}:${rung.model}`}>
      <span className="farm-health__rung-n">{n}</span>
      <span className="farm-health__rung-name">
        {rung.label || `${rung.provider}:${rung.model}`}
        <small>
          {rung.provider}:{rung.model}
        </small>
      </span>
      <span className="farm-health__rung-state">{text}</span>
    </li>
  )
}

function FallbackCard({ models, labelOf }) {
  const chain = models.dispatchChain || []
  const refusal = models.modelFallback || []
  const allSkipped = chain.length > 0 && chain.every((r) => r.state === 'skipped')
  // Providers farmd reads off and leaves out of its own order while its chain skip is on.
  const leftOut = models.chainSkip?.farm ? (models.providers || []).filter((p) => p.farm?.state === 'off').map((p) => p.label || p.name) : []
  return (
    <section aria-labelledby="farm-health-models-fallback" className="farm-health__card">
      <div className="farm-health__card-head">
        <h3 id="farm-health-models-fallback" className="farm-health__h3 farm-health__design-title">
          Fallback order
        </h3>
        <span className="farm-health__count">For an item with no &quot;Runs on&quot; choice</span>
      </div>
      <div className="farm-health__fallback">
        <div className="farm-health__fallback-col">
          <h4 className="farm-health__fallback-title">Dispatch (implement step)</h4>
          <ol className="farm-health__ladder" aria-label="Dispatch (implement step)">
            {chain.map((r, i) => (
              <Rung key={`${r.provider}:${r.model}`} n={i + 1} rung={r} cls={r.usedNow ? 'used' : r.state || 'idle'} text={rungText(r, labelOf)} />
            ))}
          </ol>
          {allSkipped && <p className="farm-health__pause">No provider can run this step here; items pause.</p>}
        </div>
        <div className="farm-health__fallback-col">
          <h4 className="farm-health__fallback-title">After a model-unavailable refusal</h4>
          {models.status !== 'ok' ? (
            <p className="farm-health__empty">Unknown until farmd answers.</p>
          ) : (
            <ol className="farm-health__ladder" aria-label="After a model-unavailable refusal">
              {refusal.map((r, i) => (
                <Rung
                  key={`${r.provider}:${r.model}`}
                  n={i + 1}
                  rung={r}
                  cls={r.state === 'farm-off' ? 'farm-off' : 'order'}
                  text={r.state === 'farm-off' ? 'Off on farmd' : i === 0 ? 'Start: default provider and model' : 'Then'}
                />
              ))}
            </ol>
          )}
          {models.status === 'ok' && leftOut.length > 0 && (
            <p className="farm-health__note">{leftOut.join(' and ')} left out: farmd drops off providers while chain skip is on.</p>
          )}
        </div>
      </div>
    </section>
  )
}

function ChainSkipLine({ chainSkip }) {
  const server = chainSkip?.server === true
  const farm = typeof chainSkip?.farm === 'boolean' ? chainSkip.farm : null
  const word = (on) => (on == null ? '—' : on ? 'Chain skip on' : 'Chain skip off')
  if (farm != null && farm !== server) {
    return (
      <div className="farm-health__models-meta" data-testid="farm-health-chain-skip">
        <span className="farm-health__models-warn">
          Server and farmd disagree on <code>HORIZON_CHAIN_SKIP_UNAVAILABLE</code>
        </span>
        <span>
          Server: <strong>{server ? 'on' : 'off'}</strong> · Farmd: <strong>{farm ? 'on' : 'off'}</strong>
        </span>
      </div>
    )
  }
  return (
    <div className="farm-health__models-meta" data-testid="farm-health-chain-skip">
      <span>
        Server: <strong>{word(server)}</strong>
      </span>
      <span>
        Farmd: <strong>{word(farm)}</strong>
      </span>
    </div>
  )
}

export function AgentModels({ models }) {
  if (!models || typeof models !== 'object') return null
  const providers = models.providers || []
  const labelOf = (name) => providers.find((p) => p.name === name)?.label || name
  return (
    <section aria-labelledby="farm-health-models" className="farm-health__models" data-status={models.status}>
      <div className="farm-health__card-head">
        <h2 id="farm-health-models" className="farm-health__h2">
          Agent models
        </h2>
        <ChainSkipLine chainSkip={models.chainSkip} />
      </div>
      {models.status !== 'ok' && (
        <p className="farm-health__unknown">
          <span>
            <strong>Model status unknown.</strong> Couldn&apos;t load providers from the farm. The rest of Farm health is
            unaffected.
          </span>
        </p>
      )}
      {providers.length > 0 && (
        <div className="farm-health__providers">
          {providers.map((p) => (
            <ProviderCard key={p.name} provider={p} />
          ))}
        </div>
      )}
      <FallbackCard models={models} labelOf={labelOf} />
    </section>
  )
}
