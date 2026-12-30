# ADR 0006 — What is deferred, and why

Status: accepted · 2026-12-30 · FS-RIEE §13 epics

Built now (phase 1): the integration inventory and action registry (E0), the
building register, profiles, dutyholders and classifier (E1), the draft rule
registry and per-building applicability (E2, read-only), and the screen.

Deferred, in the order they depend on each other:

1. **Assets, inspections and the schedule** (E3/E4) — fire doors, lifts,
   firefighting equipment, the monthly and annual checks, with their own
   deadlines computed from the rule's deadline type.
2. **Regulation 7 faults and reports** (E5) — the 24-hour condition is ported
   and tested (`reportCondition`), the workflow around it is not built.
3. **Residents and REP25** (E6) — information to residents, PEEPs and
   evacuation plans hold personal data and need their own privacy assessment.
4. **Guard enforcement** (E7) — holding an action needs a published rule, which
   needs the review workflow in ADR 0004. Until then, shadow mode only.
5. **AI assistance** — extraction and drafting for a person to confirm; never a
   verification and never a determination.

Never: automatic transmission to any authority.
