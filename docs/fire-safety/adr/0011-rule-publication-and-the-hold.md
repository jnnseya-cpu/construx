# ADR 0011 — Publishing a rule, and the hold

Status: accepted · 2026-12-31 · FS-RIEE §5.1, §12.4, §13 E7

## Decision

**Publication** (`backend/src/domain/firesafety/publication.ts`). A company
publishes a rule for itself. A person with fire safety approval proposes it at
the version and rule-set content hash this build carries, for all the
company's buildings or named ones. A legal reviewer and a technical reviewer
sign it — each stating their qualification and attesting, each a different
person from the other and from the proposer; either may refuse it. A person
then publishes it. Nothing publishes on its own. A proposal whose rule set has
changed cannot be signed or published. Withdrawal lifts every hold at once.

**The hold** (`hold.ts`). A commit guard registered on the platform's ledger —
`GoldenThreadLedger.addCommitGuard`, a hook run after the ledger's own
validation and before anything is stored, never on replay. Every path that
writes ends in `commit`, so the hold cannot be routed around. It refuses only:

- a `HOLD_CANDIDATE` event (the approval of a fire-critical step), never a
  commercial one;
- that a **published** rule is mapped to;
- on a project linked to a building the publication covers.

The refusal is 409 `FIRE_SAFETY_HOLD`, naming the rule and the building.

**Release.** A person with fire safety approval releases one step on one
project for one rule, and one record where it exists, naming the evidence. A
release is used by the next commit of that step; one with no record lapses at
the end of the London day.

## Why the ledger

The action registry already classifies every event type; the ledger is the
one place every mutation passes. A guard per route would miss jobs, syncs and
tool calls. The hook is the only change to `goldenthread/`: a list of
functions called in order, empty unless the platform registers one.

## Not here

Evaluating a rule's workflow or evidence text by machine. Verifying a
reviewer's qualification. Holding money.
