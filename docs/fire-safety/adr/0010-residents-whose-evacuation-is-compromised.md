# ADR 0010 — Residents whose ability to evacuate is compromised

Status: accepted · 2026-12-30 · FS-RIEE §4.3 REP25 regs 5–12, §13 E6

## Decision

`backend/src/domain/firesafety/evacuation.ts` records, per resident of a
household, what was done and when: identification, a representative on a
recognised basis verified by a person, the offer of a person-centred fire risk
assessment and the answer, that the assessment was made and where its report
is kept, the measures and a person's decision on each with reasons, the
emergency evacuation statement (agreed with the day a copy was given, or not
agreed and why), reviews on a twelve-month clock, explicit consent field by
field, and disclosures prepared from that consent and recorded as sent by a
person.

## Access

That a resident has a case says something about their health. The record is
its own capability area, `FIRE_RESIDENTS`: all four codes for the safety and
facilities functions, the owner by construction, nobody else. Every command
refuses an API key. The entity is `ownRoutesOnly`, so no generic entity reader,
history feed, device cache or the assistant serves it, and the register watch
says nothing about it. Its events are never blocked by any fire safety rule.

No agent watches the area, deliberately — the one exception to the rule that
every area has a watching agent (`agents.lookahead.test.ts` names it). An
agent's findings are read on the shared queue, the history feed and the
briefing by everybody on the record; even a count of overdue reviews would say
something about a resident's health to people the area keeps out. The case
card shows each case's review state to the people who hold the area.

The sensitivity tiers (`COMMERCIAL_L3`, `LEGAL_L4`) are contractual clearances
that clear the QS and PM; neither is the right lock here, so the case is
`INTERNAL` behind its own area.

## Least data

No name, diagnosis or condition. The schema refuses unknown fields. A
disclosure carries only the consented fields, read from the record as it
stands when prepared. Withdrawing consent cancels anything prepared and not
sent; one already sent stays on the record and the screen says to tell the
authority.

## Not here

A data protection impact assessment, which is the data holder's. Nothing is
sent to an authority by the platform. Matching a reference to a person.
