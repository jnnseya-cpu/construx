# ADR 0008 — Faults and the regulation 7(3) reports

Status: accepted · 2026-12-30 · FS-RIEE §7, §13 E5, §14 R09–R15, C14

## Decision

A fault in a lift or fire-fighting equipment is a record on the company's
governance record (`FireFault`, `backend/src/domain/firesafety/faults.ts`),
held against the asset it is in, with two tracks kept apart:

- **Repair:** identified → rectification started (expected time, its basis,
  measures meanwhile) → restoration recorded (the actual time and how it is
  known) → restoration verified by a different person.
- **Report:** derived on every read from `reportCondition` (ported and tested in
  phase 1) and the facts on the record — not required yet, required, a
  decision for a person, or not required — and, for each of the fault report and
  the restoration report: drafted, approved, sent.

The clock starts at **identification**, not at entry. Recording that a fault
cannot be put right within 24 hours makes the report required at that moment,
and cannot be withdrawn. The identification time can be corrected **earlier
only**, with the evidence; no correction can take a fault out of the condition.
An approved report is never withdrawn by anything that happens after it.

One open fault per asset: a second report of the same fault would start a
second clock (R14).

## Nothing is transmitted

The platform drafts the report from the record as facts — building, equipment,
times in London time, what was found, the expected restoration, the inability
and its reason, the measures meanwhile, and the Responsible Person from the
dutyholder register. A person with approval rights approves it, stating their
capacity and attesting; the text is regenerated at approval so what is approved
is the record as it then stands. A person then sends it and records the
channel, the recipient, the actual time and their reference. An acknowledgement
is recorded only if the authority sends one (R13, C14). There is no authority
API and none is invented.

## Never blocked

Every `FIRE_FAULT_*` event is classified `NEVER_BLOCKED` in the action registry:
no fire safety rule may ever hold the recording or reporting of a fault.

## Close

A fault closes only once its restoration is verified, any decision the record
leaves to a person is made, and every report the record requires is recorded as
sent. An acknowledgement can still be recorded after closing.

## The watch

`AGT-FIRE-WATCH` reports, against the present moment: a report required and not
recorded as sent (URGENT), a fault twelve hours from the condition, a decision
owed, a restoration report owed, a fault on equipment of unsettled scope, and a
failed or partial check with no fault recorded after it.
