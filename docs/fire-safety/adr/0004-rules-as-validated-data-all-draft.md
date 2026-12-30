# ADR 0004 — Rules are validated data, every one is a draft, and nothing is enforced

Status: accepted · 2026-12-30 · FS-RIEE §4, §8, pack README

## Context

The pack's registry holds 58 rules, every one marked
`DRAFT_REQUIRES_LEGAL_AND_TECHNICAL_REVIEW`, with `production_activation: false`.
The pack says: do not activate rules or transmit notifications from it, and all
rules require qualified legal and fire safety validation. No qualified person
has reviewed them for this platform.

## Decision

- The registry ships byte for byte (`domain/firesafety/draft_rule_registry.json`)
  and is identified by its SHA-256. It is read as data and validated field by
  field against allowlists (`registry.ts`): categories, applicability,
  deadline types, conditions, triggers, the legislation.gov.uk source, the 24-hour
  reg 7(3) window. A rule that fails is refused and listed; a broken file
  yields an empty rule set with the problem stated, never a crash.
- Every rule must be a draft with `production_activation: false` and
  `requires_human_verification: true`. A rule that claims otherwise is refused.
- **There is no publish path.** Publishing needs a named legal reviewer and a
  named technical reviewer; that workflow is not built, so no rule can become
  active, and the guards stay in shadow mode. A feature flag would be weaker:
  a flag can be flipped, an absent workflow cannot.
- What a rule would mean for a building is computed and shown as **advisory**,
  per rule: applies (a duty to assess), forecast, unknown, or does not apply,
  with the reason. There is no overall score, and the platform never calls a
  building compliant.
- Nothing is sent to a fire and rescue authority, the Building Safety
  Regulator or anyone else. Authority transmission will never be automatic.

## Consequences

- The legal and technical review is the company's, outside the platform, and is
  the precondition for any of this becoming more than advice.
