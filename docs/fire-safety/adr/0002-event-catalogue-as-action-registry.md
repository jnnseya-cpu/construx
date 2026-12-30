# ADR 0002 — The closed event catalogue is the action registry

Status: accepted · 2026-12-30 · FS-RIEE §5, §5.1, C01, C02

## Context

The spec asks for every command, import, job and AI action to be classified
for fire impact, and for CI to fail when a new one is not. In CONSTRUX every
mutation — route, job, import, field sync, agent proposal accepted by a person
— is a ledger commit carrying an event type from one closed catalogue
(`goldenthread/eventTypes.ts`). There is no other way to change a record.

## Decision

- The action registry is computed over `EVENT_TYPES`
  (`domain/firesafety/actions.ts`). Each event type gets a gate — `ALLOW`,
  `ALLOW_WITH_ACTION`, `HOLD_CANDIDATE`, `NEVER_BLOCKED` — and a basis:
  a fire safety record of its own, a named touchpoint (an entity mapped to the
  §5 stage and the draft rules that bear on it), an entity reviewed and found to
  have no fire bearing (with the reason), or the group default (with the
  reason).
- Only an approval-like action (`APPROVE`, `ISSUE`, `EXECUTE`, `FREEZE`) on a
  holdable touchpoint is a hold candidate. Reports, incidents, defects, RFIs,
  observations, evidence and remedial records are never blocked; for NCRs,
  snags, commissioning exceptions, work orders and service events, raising is
  never blocked and closing may be held. Nothing commercial is ever held: a
  payment is never withheld by a fire safety rule (C12).
- `tests/firesafetyinventory.test.ts` fails when an event type is added
  without a classification that holds, when an entity whose name suggests a
  fire bearing has neither a touchpoint nor a reviewed reason, when a touchpoint
  names a rule the registry does not hold, and when the generated
  `docs/fire-safety/integration-inventory.md` differs from the code.

## Consequences

- C02 ("a new command without a registry entry fails CI") holds by
  construction, because a new command needs a new or existing event type.
- State not written through the ledger (sessions, rate limits, caches) cannot
  change a building's fire safety position and is out of scope by design.
- The registry is in **shadow mode**: it says what a published rule could do;
  it holds nothing (ADR 0004).
