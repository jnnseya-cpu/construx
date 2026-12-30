# ADR 0005 — Facts are verified by a second person, and fire safety decisions are human

Status: accepted · 2026-12-30 · FS-RIEE §2.2, §10, §12

## Decision

- A profile revision is drafted by one person and verified or rejected by
  another holding `FIRE_SAFETY` approve. The drafter cannot decide their own
  draft (`FIRE_PROFILE_SELF_DECISION`). Verifying requires a stated competence
  and an explicit attestation; rejecting requires the reason. Verifying
  supersedes the previous verified revision of the same purpose, which is kept.
- One open draft per purpose, so two people cannot draft past each other.
- Every fire safety event is `aiAllowed: false`. Every command refuses an API
  key (`personOnly`): an integration may read; a person records.
- Dutyholders are recorded with the role, the part of the building, the basis
  and the dates; there may be several Responsible Persons, and none needs a
  CONSTRUX account. An ended assignment is kept.

## Consequences

- An agent may later *propose* (draft text, extract facts from a survey for a
  person to check) under the existing mandate ladder, never verify.
