# ADR 0006 — What is deferred, and why

Status: accepted · 2026-12-30 · FS-RIEE §13 epics

Built now (phase 1): the integration inventory and action registry (E0), the
building register, profiles, dutyholders and classifier (E1), the draft rule
registry and per-building applicability (E2, read-only), and the screen.

Deferred, in the order they depend on each other:

1. **Assets, inspections and the schedule** (E3/E4) — **built**, see ADR 0007.
2. **Regulation 7 faults and reports** (E5) — **built**, see ADR 0008.
3. **Residents and REP25** (E6) — the instructions to residents, households
   and the building evacuation plan are **built**, see ADR 0009. Person-centred
   assessments, measures, evacuation statements, consent and disclosure are
   **built** behind their own access, see ADR 0010.
4. **Guard enforcement** (E7) — **built**, see ADR 0011: a company publishes a
   rule through its own named legal and technical reviewers, and only then does
   it hold the steps it is mapped to.
5. **AI assistance** — extraction is **built** (ADR 0012): profile facts and
   assets proposed from a pasted document, each quoting it, for a person to
   type. Drafting a report or a resident's text is not; never a verification
   and never a determination.

Never: automatic transmission to any authority.
