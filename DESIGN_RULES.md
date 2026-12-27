# Pulse design rules

Henry's UI unslop rules (24 Dec 2026), from @gkurttech's "How to unslop your UI, part 1" — https://x.com/gkurttech/status/2136014514784989589. Every UI change in Pulse follows these ten rules.

1. **No coloured left borders.** No coloured accent bar on the left of a card, list row, callout or alert. Use spacing, weight, a neutral border or a plain background tint instead. (Neutral structural lines, such as the history timeline, are fine.)
2. **Delete extra text.** Cut every word that does not help the user act or understand: eyebrows, subtitles under headings, helper sentences that repeat the label, filler.
3. **Never nest modals.** One layer only: inline expansion, a popover, a separate page or a sheet. Never a dialog inside a dialog.
4. **Write plain copy.** Short, concrete, human words. No jargon, no marketing voice ("seamlessly", "effortlessly", "unlock", "supercharge"), no exclamation marks. Say what the thing does and what happens next.
5. **Critique it, then delete more.** After the first pass, review the screen like a picky designer: name what is unnecessary and remove it. Repeat until nothing is left that does not earn its place.
6. **Badges are for exceptions.** Status pills and chips only for the unusual state (e.g. "Contested", "Exploratory", "sensitive", "urgent", demo mode). Normal states are plain text (`.finding__meta`); a badge on everything means nothing.
7. **No layout shift.** Reserve space for images, fonts, async data and banners (fixed dimensions, skeletons with the final size, `font-display` handling) so nothing jumps when content loads.
8. **Make the full row clickable.** A list row is one target — the whole row is the link or button (with hover and focus state), not a small "View" or "Schedule" button repeated on the right.
9. **Study real apps.** Copy the patterns of real, well-made products in the niche (Linear, Stripe, Notion, Vercel, Apple) — spacing, type scale, table density, empty states — instead of inventing a look.
10. **Use one skeleton.** One loading skeleton style across the app (same shape language, same shimmer or none, same radius), matching the real content's layout — not a different placeholder per screen.

## Where this lives in Pulse

- `src/ui/styles.css`, `src/ui/product-trust.css`, `src/ui/statistical-inspector.css` — the shared tokens, cards, callouts and status styles.
- `.finding__meta` is the plain-text status style; `.pill` is reserved for exceptions.
- `.ledger-row--action` is the full-row button pattern for clickable list rows.
- No modal or dialog layer exists in Pulse; inline `<details>` and panels are used instead.
- There are no loading skeletons yet; when an async loading state is added, use one shared skeleton component.
