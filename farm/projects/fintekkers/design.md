# FinTekkers UI conventions (ui-service)

## Principles
- **Incremental, never a redesign.** Start from the current page or the closest existing page
  (look at it on https://www.fintekkers.org and in `src/routes`), and change only what the item asks
  for. A design shows the current page with the change in place, not a new site.
- **Invent nothing.** No new nav items, buttons, CTAs, badges, chips, sidebars, summary panels,
  sections or copy that the item doesn't name. If something seems missing, say so in the design
  notes; don't add it.
- **Reuse before building.** Use the existing shell and components below. A new component is only
  for something none of them can show.
- **Real names and numbers only.** Use the item's fixture data or real FinTekkers data, never
  made-up products, companies or model names.
- Public pages work at 375 px with no sideways scroll.

## Tokens (`src/lib/styles/ft-theme.css`)
- Colours: `--ink #0d1b2a` (text, logo), `--bg #f5f6f8` (page), `--accent #1d4ed8` (links, eyebrow,
  current nav item), `--accent-hover #1e3a8a`, `--muted #4a5565` (secondary text), `--line #dde1e7`
  (borders).
- Fonts: `--sans` IBM Plex Sans for text, `--mono` IBM Plex Mono for eyebrows, figures and code.
- White cards on the grey page background, 1 px `--line` borders.

## Core components (public pages)
- **Shell:** `components/free/PublicShell.svelte`: `FreeNav` (white bar: Fintekkers logo,
  "Free data explorer", "Pro register/login", "Contact") and `FreeFooter` (Home, GitHub, Contact,
  Request an analysis). A new public section adds at most one link to `FreeNav` and nothing else.
- **Page header:** the `FreeHeader` pattern: mono uppercase eyebrow in `--accent`, H1, one-paragraph
  lede.
- **Content:** free pages' cards, `section-title`, `as-of` line, `figure`, `finding` blocks and tables
  (see `/free/soma`); charts via `PlotlyChart`.
- **Forms:** follow `/free/request` and `/contactus`: same fields style, validation and mail path.
- **Request band:** `FreeRequestBand` closes free pages.
