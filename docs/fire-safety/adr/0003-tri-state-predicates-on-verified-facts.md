# ADR 0003 — Statutory predicates are three-valued, over verified integer facts

Status: accepted · 2026-12-30 · FS-RIEE §3, §3.1, A01–A14

## Context

Whether FSA21, FS22 or REP25 applies turns on a handful of facts: jurisdiction,
the number of domestic premises, the top storey height, the storeys, the common
parts, the exclusions, the evacuation strategy, whether the Fire Safety Order
applies. Most of these are often not known with certainty, and a "no" read
from a missing fact is the most dangerous error the classifier could make.

## Decision

- `domain/firesafety/predicates.ts` is pure. Facts are integers (millimetres,
  counts), booleans or allowlisted enums; `null` means *not verified*. A height
  in metres, a string for a boolean or a negative count is refused, never
  coerced.
- Logic is Kleene's: `NO` dominates AND, `YES` dominates OR, otherwise
  `UNKNOWN` propagates. Every predicate returns the conditions it rested on with
  their values, and only the *decisive* unknown facts as facts to verify.
- Thresholds are the statute's and strict: over 11 m means 11,001 mm and more;
  18 m or seven storeys each suffices for FS22 high-rise.
- FS22 "high-rise" is not the Building Safety Act "higher-risk building". The
  platform never uses one for the other.
- Commencement dates are data in one table (`COMMENCEMENT`) and are compared on
  the Europe/London calendar date.
- The reference pack's 28 classification fixtures are kept byte for byte and
  every one must pass (`tests/firesafety.test.ts`).
- A profile is the unit of fact: drafted by one person, verified by another
  (ADR 0005). Only a verified profile is a building's position. A building has a
  *current* and may have a *proposed* profile; proposed duties are forecasts.

## Consequences

- A building with unknown facts is shown as unknown everywhere, and the screen
  names the facts that would settle it.
- Changing a threshold or a date is a reviewed code change with fixtures, not a
  setting.
