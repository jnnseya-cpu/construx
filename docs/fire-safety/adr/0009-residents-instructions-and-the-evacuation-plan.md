# ADR 0009 — Residents' instructions and the building evacuation plan

Status: accepted · 2026-12-30 · FS-RIEE §4.2 FS22-09/10, §4.3 REP25-13, §13 E6 (part)

## Decision

`backend/src/domain/firesafety/information.ts` holds, on the company's record:

- **Resident fire safety instructions**, a versioned text (evacuation
  strategy, reporting a fire, action in a fire, the regulation 10 fire door
  message, accessible formats). One person drafts, a different person with
  approval rights approves, stating their capacity and attesting. A later
  version says whether its change is material. The version in force is the
  most recently approved; where it is displayed is recorded.
- **Households**: a flat, its floor, and the days it was moved into and out
  of. Nothing more. One household to a flat at a time.
- **Provision to a household**: the version, the provision (on moving in, for
  the annual period, after a material change), the day, the channel and
  whether it reached them. Not reached stays owed, with what was tried.
- **The building emergency evacuation plan**: versioned, drafted and approved
  by two people, supplied by a person to the fire and rescue authority with
  the box copy recorded where a box exists, and reviewed on a twelve-month
  clock that each review resets.

What is owed is derived on any day asked (`GET …/residents?asOf=`), and whether
each duty applies is the draft rule's state (FS22-09-ANNUAL, REP25-13-PLAN) on
the verified profile, through the same `ruleApplicability` the inspection
schedule uses.

## Least data

Household and provision records are classified `ownRoutesOnly`: no generic
entity reader, history feed or the assistant serves their content. The watch
reports counts only and never names a flat.

## Not here

The person-centred assessments, mitigation, evacuation statements, consent and
disclosure of REP25 regulations 5 to 12 hold information about residents'
circumstances; they are a separate decision (ADR 0010) with their own access.
Nothing is sent to an authority by the platform.
