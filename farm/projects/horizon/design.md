# Horizon design guidelines

## Principles

- One action menu per item (the ⋯ step menu) plus at most one primary button
  per state. Every other item action lives in that menu.
- Never put the same action in two places (e.g. Abandon, Move to).
- No new filter or toggle control on a page unless another is folded away
  (into a menu, a disclosure or a saved view). The Board's first card must
  stay near the top.
- Menus, popovers and dialogs are always fully on-screen: flip or clamp them
  at the viewport edge, at every width.
- Phone (max-width 760px): no sideways page scroll, tap targets at least
  44px, nothing hidden under the bottom nav.
- Use the CSS custom properties, never raw hex. Every screen works in light
  and dark (`[data-theme='dark']` redefines each token).
- Reuse a core component before adding a new one; extend it with a modifier
  class (`block__part--variant`) rather than a lookalike.

## Tokens

All in `ui/src/index.css`: `:root` (light) and `[data-theme='dark']`.

- Brand: `--primary` #2E6CB2 (links, primary buttons), `--deep` #38294F
  (headings ink), `--accent` #C9B4D9.
- State: `--success` #0E6E74, `--warning` #DFA200 (text on it:
  `--on-warning`), `--danger` #9C333E; soft fills `--*-bg`.
- Neutrals: `--ink` #2A2A2E, `--text-secondary` #5A5568, `--muted` #8C8C8E,
  `--canvas` #F3F1F8, `--surface` #FFFFFF, `--surface-alt` #FAFAFB,
  `--border` #ECE7F3, `--chip` #EAE6F1.
- Type: `--font-sans` DM Sans, `--font-mono` DM Mono; body 13–14px, meta
  and labels 11–12px.
- Shape: cards 14px radius, 1px `--border`/`--subtle` lines; shadows from
  `--shadow-rgb`. Phone: `--bottomnav-h` 64px.

## Core components

- Step card (`.step-card`, `.step-card__actions`) in the Tracker.
- Gate panel: `.step-card__gate-review` with `.btn-gate-approve`,
  `.btn-gate-feedback` and `.btn-gate-reject`; progress in
  `GateActionStatus` (`.gate-action-status`).
- The ⋯ step menu: `StepActionMenu` (`.step-menu`, `.step-menu__list`,
  flips up with `.step-menu__list--up`).
- Chips and badges: `StatusPill` (`.status-pill`), `TaskBadge`,
  `ProjectBadge`, project chips (`.projchip`).
- Composer dialogs: `ComposerModal` and the dialogs built on `.composer`
  (`ConfirmGateDialog`, `MoveDialog`, `NewItemModal`, `AddDependencyDialog`).
- Buttons: `.btn-approve`, `.btn-outline`, `.btn-reject`.
- Phone navigation: `BottomNav` (`.bottomnav`); top bar `TopBar`.
