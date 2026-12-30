# ADR 0007 — Assets, checks and the inspection schedule

Status: accepted · 2026-12-30 · FS-RIEE §6.1, §7, §14 R07, R19–R22

## Decision

Fire safety assets are recorded against the building on the company's record
(`domain/firesafety/assets.ts`), not against a project and not as a second copy
of the handover asset register. A project's asset register and a BIM model
name the same things; an asset's `aliases` field carries the asset register
reference, IFC GUID or QR code so they can be matched. The handover register is
project-scoped and is frozen when the project closes; a fire door is owed
checks for as long as the building is lived in.

Kinds: fire door (flat entrance or communal, and whether a self-closing device
is fitted), lift (firefighters, evacuation, ordinary or unknown), key equipment
(dry and wet risers, smoke control, suppression), additional essential
equipment (detection and alarm, evacuation alert, door release), the secure
information box, wayfinding signs, external wall elevations, fire-stopping and
structural fire protection.

**Unknown is not absent.** Every category starts *not yet inventoried*. Only a
person with approval rights records it *inventoried* or *verified absent*, with
what was checked. The record refuses to say both: a category with an asset in
service cannot be verified absent, and an asset cannot be registered in a
category recorded absent.

**The schedule is computed, never stored.** `schedule.ts` is pure: the same
record gives the same schedule on any day it is asked about. Four regimes, each
from a draft rule: monthly routine checks (FS22-07-MONTHLY), communal doors
every three months (FS22-10-COMMUNAL), flat entrance doors every twelve months
on best endeavours (FS22-10-FLAT), and the secure information box every twelve
months (FS22-04-ANNUAL). Whether a regime applies is that rule's state on the
verified current profile; with no verified profile it is *needs review* and the
checks are still listed.

- Calendar months on the Europe/London calendar; a day past the end of the
  month becomes its last day (assumption 17).
- No check on record is *due now*. There is no artificial first period from the
  day the asset was entered or the Responsible Person changed.
- A check that found a fault counts as a check; the defect shows open until a
  later pass. A partial check, an untested one and a no-access attempt never
  count, and never move the due date.
- A late check is kept as late, with the date it was owed. Nothing postpones a
  due date.
- A door check records each recommended observation. One left out makes it
  partial; one defective makes it a fail. Neither can be a pass.
- Best endeavours answers for a flat entrance door only. A second person —
  never one who recorded an attempt — reviews the attempts. It is its own
  state, the date owed does not move, and the door still needs a check.
- A lift whose designation is unknown is in the monthly regime as *designation
  unknown*: a person decides. An ordinary lift has no monthly check.

## Consequences

Six events (`FIRE_ASSET_*`, `FIRE_INSPECTION_RECORDED`,
`FIRE_BEST_ENDEAVOURS_REVIEWED`), all `aiAllowed: false`. The register watch
reports checks overdue or never made under regimes that apply, and lifts with
no designation.

Not built here: the reg 7 fault workflow a failed check leads into (ADR 0006
item 2), resident information periods (item 3, though the commencement-anchored
period is computed and tested here), evidence files attached to a check (the
`evidence` field is a reference, not an upload), the floor plans and
single-page building plan of §6.2, and per-company reminder windows.
