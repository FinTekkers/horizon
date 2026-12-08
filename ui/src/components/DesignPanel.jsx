import { latestRoundOf, roundsOf, safeCanvasUrl, toolLineOf } from '../../../domain/js/designRounds.js'
import { designPageShotUrl, designPageUrl } from '../api'

// HO-853: an item's design on its first gate, beside the golden cases — the
// server's item.designSpec (HO-852) and the design sub-step's rounds (HO-851).
// It shows the latest round's canvas link, brief and what changed, and lists
// every round, each opening its own canvas. While the gate waits, "Request
// changes" sends the item back to the design sub-step (the server's own target,
// through MoveDialog: `onRequestChanges` is null when the snapshot lists none),
// and "Approve without design" asks for a reason. Once approved it says what
// was approved. A canvas link is drawn only as an https URL (safeCanvasUrl);
// every value renders as React text. HZ-938: each round names the tool that
// drew it, and says so when the box's own tool could not run and the round was
// drawn as a Horizon page; such a round links the item's design page (served
// sandboxed) and shows its desktop screenshot. HZ-1033: a waterfall round
// lists, under its tool line, each tool skipped before it, in order, with the
// card's fixed reason for it.

const KIND_TEXT = { skip: 'Skipped', forced: 'Designed anyway' }

function CanvasLink({ url, children }) {
  const href = safeCanvasUrl(url)
  if (!href) return null
  return (
    <a className="design-panel__canvas" href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  )
}

// Backticked words as <code>, the rest as text.
function ticked(text) {
  return String(text)
    .split(/(`[^`]+`)/)
    .map((part, i) => (part.length > 2 && part.startsWith('`') && part.endsWith('`') ? <code key={i}>{part.slice(1, -1)}</code> : part))
}

// The card's tool line and, for a fallback round, why. HZ-1033: a waterfall
// round's skips follow as a numbered list; `compact` (the tracker's sub-step
// row) only names them, as the panel lists them in full.
export function ToolLine({ round, testId = 'design-tool', compact = false }) {
  const line = toolLineOf(round)
  if (!line) return null
  const skipped = line.skipped
  const tool = (
    <div className="design-panel__tool" data-testid={testId}>
      {line.text}
      {compact && skipped.length > 0 && (
        <span className="design-panel__tool-skips" data-testid={`${testId}-skips`}>
          {' '}
          · {skipped.map((s) => s.label).join(' and ')} skipped
        </span>
      )}
      {line.fallback && (
        <div className="design-panel__fallback" data-testid={`${testId}-fallback`}>
          {line.fallback}
        </div>
      )}
    </div>
  )
  if (compact || skipped.length === 0) return tool
  return (
    <>
      {tool}
      <div className="design-panel__skips-label">Skipped</div>
      <ol className="design-panel__skips" aria-label={`Tools skipped before ${line.label}`}>
        {skipped.map((s, i) => (
          <li key={s.tool} className="design-panel__skip" data-testid={`${testId}-skip-${i}`}>
            <span className="design-panel__skip-n">{i + 1}</span>
            <span className="design-panel__skip-name">{s.label}</span>
            <span className="design-panel__skip-why">{ticked(s.text)}</span>
          </li>
        ))}
      </ol>
    </>
  )
}

function DesignPageLink({ itemId, children }) {
  return (
    <a className="design-panel__canvas" href={designPageUrl(itemId)} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  )
}

function Status({ spec }) {
  if (spec.approved && spec.skipReason) {
    return (
      <div className="design-panel__status" data-testid="design-skip-reason">
        Approved without design by {spec.approvedBy}: {spec.skipReason}
      </div>
    )
  }
  if (spec.approved) {
    return (
      <div className="design-panel__status">
        Canvas approved by {spec.approvedBy}
        {safeCanvasUrl(spec.canvasUrl) && ' · '}
        <CanvasLink url={spec.canvasUrl}>Approved canvas ↗</CanvasLink>
      </div>
    )
  }
  if (spec.verdictSkipReason) {
    return (
      <div className="design-panel__status design-panel__status--note">
        No design this round: {spec.verdictSkipReason}. Approve as it is, or use “Design it anyway” on the design row above.
      </div>
    )
  }
  if (spec.pendingRunId == null) {
    return (
      <div className="design-panel__status design-panel__status--warn" role="status">
        This round has no canvas yet. Request changes, or approve without design.
      </div>
    )
  }
  return <div className="design-panel__status">Approving this gate approves the latest canvas.</div>
}

export default function DesignPanel({ item, spec, sub, busy = false, onRequestChanges = null, onApproveWithoutDesign = null }) {
  const rounds = roundsOf(sub)
  const latest = latestRoundOf(sub)
  const titleId = `design-panel-${item.id}`
  return (
    <section className="design-panel" data-testid="design-panel" aria-labelledby={titleId}>
      <div className="design-panel__title" id={titleId}>
        Design{latest ? ` · Round ${latest.round}` : ''}
      </div>
      <Status spec={spec} />
      {latest && (
        <div className="design-panel__latest" data-testid="design-latest">
          <div className="design-panel__round-head">
            <span className="design-panel__round">Round {latest.round}</span>
            {Object.hasOwn(KIND_TEXT, latest.kind) && <span className="design-panel__kind">{KIND_TEXT[latest.kind]}</span>}
            {latest.designPageUrl ? (
              <DesignPageLink itemId={item.id}>Open the design page ↗</DesignPageLink>
            ) : (
              <CanvasLink url={latest.canvasUrl}>Open the latest canvas ↗</CanvasLink>
            )}
          </div>
          <ToolLine round={latest} />
          {latest.designPageUrl && latest.shots?.desktop && (
            <img
              className="design-panel__shot"
              src={designPageShotUrl(item.id, latest.shots.desktop)}
              alt={`Design page round ${latest.round}, desktop screenshot`}
              loading="lazy"
              style={{ width: 240, maxWidth: '100%', height: 'auto', border: '1px solid var(--border, #d0d7de)', borderRadius: 4 }}
            />
          )}
          <dl className="design-panel__facts">
            <dt>Brief</dt>
            <dd>{latest.brief || '—'}</dd>
            {latest.kind !== 'skip' && (
              <>
                <dt>What changed</dt>
                <dd>{latest.whatChanged || '—'}</dd>
              </>
            )}
          </dl>
        </div>
      )}
      {rounds.length > 1 && (
        <ol className="design-panel__rounds" aria-label="Design rounds">
          {rounds.map((r) => (
            <li key={r.round} className="design-panel__round-item">
              {r.designPageUrl ? (
                <DesignPageLink itemId={item.id}>Round {r.round} design page ↗</DesignPageLink>
              ) : safeCanvasUrl(r.canvasUrl) ? (
                <CanvasLink url={r.canvasUrl}>Round {r.round} canvas ↗</CanvasLink>
              ) : (
                <span className="design-panel__round-plain">
                  Round {r.round}
                  {r.kind === 'skip' ? ' · skipped' : ' · no canvas'}
                </span>
              )}
              <span className="design-panel__round-brief">{r.brief}</span>
            </li>
          ))}
        </ol>
      )}
      {(onRequestChanges || onApproveWithoutDesign) && (
        <div className="design-panel__actions">
          {onRequestChanges && (
            <button type="button" className="btn-gate-feedback" disabled={busy} aria-busy={busy || undefined} onClick={onRequestChanges}>
              Request changes
            </button>
          )}
          {onApproveWithoutDesign && (
            <button type="button" className="btn-gate-feedback" disabled={busy} aria-busy={busy || undefined} onClick={onApproveWithoutDesign}>
              Approve without design
            </button>
          )}
        </div>
      )}
    </section>
  )
}
