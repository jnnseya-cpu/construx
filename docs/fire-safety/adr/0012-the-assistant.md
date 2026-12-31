# ADR 0012 — The fire safety assistant

Status: accepted · 2026-12-31 · FS-RIEE §10

## Decision

`backend/src/domain/firesafety/assist.ts`. A person who may record on the
register pastes a building document and asks for one of two proposals:

- **PROFILE_FACTS** — the facts a building profile records;
- **ASSET_LIST** — fire doors, lifts and equipment.

The request goes through the platform's orchestrator (`runAI`), charged to the
company's wallet, with `requireModel` so the local stand-in is never paid for.

**Every item quotes the document.** It is kept only if its quote is in the
document as pasted (whitespace and typographic quotes folded). A height in
millimetres or a count must appear in its quote, as metres or millimetres for a
height. An asset's reference must appear in its quote. A value outside the
platform's vocabulary is dropped. Every drop is kept with its reason.

**It records nothing.** The run is a `FireAssistRun`. The person types what they
accept through the same profile and asset forms, where the profile still needs
a second person to verify it, and says what became of the proposal.

**Safety material.** Runs are `SAFETY_L2`, so the document is sent only to a
provider cleared for it. With none — or an empty wallet, or a provider down —
the run is written by hand and nothing is charged.

## Not here

Drafting a fault report, a resident's instructions or a statement; anything
about a resident or an evacuation case; verifying, certifying or deciding
whether a duty applies.
