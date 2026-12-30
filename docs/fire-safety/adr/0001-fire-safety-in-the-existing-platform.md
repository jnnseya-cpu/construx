# ADR 0001 — Fire safety lives in the existing platform, as its own capability area, on the company's record

Status: accepted · 2026-12-30 · FS-RIEE v1.0 §15 ("integration inventory and ADRs first")

## Context

The pack describes FS-RIEE as an engine with its own buildings, obligations,
rules, guards and AI. CONSTRUX already has one ledger, one permission matrix,
one closed event catalogue, one tenant model and one design system, and the
standing rule is to reuse them rather than build a parallel stack.

A building outlives the projects that work on it. Its Responsible Persons,
its height and its homes do not belong to a project.

## Decision

- No new service, store or framework. Fire safety is a domain module
  (`backend/src/domain/firesafety/`) that writes through the ledger like every
  other.
- A new capability area, `FIRE_SAFETY`, in `identity/roles.ts`. Read for the
  roles that need to see a building's position, create and update for those who
  record facts (facilities, safety, project, design, quality), approve
  (verification) for facilities, safety, project director and executive. None
  for a supplier, a regulator or the platform operator: a regulator's access to
  a building's record is a disclosure decision the company makes, not a default.
- Buildings, profiles and dutyholders are written on the company's governance
  record (`<tenant>-governance`), the same place the management system and the
  company registers live. A project links to a building; it does not own it.
- Not a billed add-on. The spec prices nothing, and a statutory duty is not a
  feature to sell separately.

## Consequences

- Tenant isolation, problem+json errors, correlation ids, the audit feed and
  the golden thread apply without new code.
- The `FIRE_SAFETY` area appears in the permission matrix the console fetches;
  the screen is hidden from a role without it, and the API refuses it.
