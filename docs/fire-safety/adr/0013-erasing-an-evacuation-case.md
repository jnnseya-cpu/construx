# ADR 0013 — Erasing a resident's evacuation case

Status: accepted · 2026-12-31 · FS-RIEE §9 (residents), UK GDPR Article 17

## Problem

An evacuation case can hold information about a resident's health. The record
it lives on is an append-only ledger. Each event's chain hash covers its whole
payload, including the patch. Removing a resident's details from an event
would break every chain hash after it, and the record would stop being
evidence. Platform erasure (`identity/erasure.ts`) replaces a *user's*
identity. Residents are not users, so it does not reach them.

## Decision

**Crypto-shredding.** A case is never written to the chain in the clear.

- **Its own key.** Each case has a random 256-bit key, made when the case is
  first written. The key is kept outside the chain in `identity/keyvault.ts`,
  sealed under the platform secret (`sealValue('erasable-key', …)`).
- **The key file.** The keys are held in `<journal>.keys`. The whole file is
  rewritten on each change (temp file, fsync, rename, fsync the directory), so
  a destroyed key is gone from the file, not superseded further down it. With
  no journal path (tests), keys are held in memory. Production refuses to boot
  without a journal path.
- **What the chain holds.** The ledger stores `{ caseId, buildingId,
  closedOn, sealed }`, where `sealed` is AES-256-GCM ciphertext of the whole
  case. The tenant and case id are authenticated data, so ciphertext moved to
  another case does not open. Readers unseal through the case's own routes.
  Nothing else reads a case.
- **Erasure.** `POST …/evacuation-cases/:caseId/erase` can be used only:
  - on a **closed** case;
  - by a holder of `FIRE_RESIDENTS` approve rights;
  - by a person, not an API key;
  - with a basis (`RESIDENT_REQUEST`, `RETENTION_ENDED`, `RECORDED_IN_ERROR`,
    `OTHER`), the company's own reference for the request, and an attestation.

  It commits `FIRE_EVACUATION_CASE_ERASED`, whose state is `{ caseId,
  buildingId, closedOn, erasure }`, and then destroys the key. Every earlier
  event of the case is still on the chain and still verifies, and none of it
  can be opened.
- **A stop between the two writes.** The erasure is committed first. A process
  that stops before destroying the key leaves the key behind. At boot,
  `finishErasures` destroys the key of every case the record says is erased.
- **Cases written before this.** A case written in the clear is still read. Its
  next write seals it. An erasure records `plaintextHistory: true` when any
  event of the case names its fields, and the screen and the Privacy Policy
  say those first entries stay readable.

## Why not the alternatives

- **Redact in place and re-hash.** This rewrites history, which is what the
  chain exists to make detectable. Every replay, export and Postgres mirror
  would disagree.
- **Keep cases off the ledger.** This loses the audit trail of who did what to
  a resident's arrangements, which REP25 needs as much as the content.
- **Per-tenant key (`evidence/envelope.ts`).** Destroying that key would erase
  every case in the company, not one.

## What it does not do

- **Backups.** The key file is in the backup set (`ops/backup.ts`), because
  losing it loses every case. A key destroyed today is still in backup sets
  taken before today, until they age out (`BACKUP_KEEP`, default 30 sets, and
  the bucket's noncurrent-version expiry).
- **Restoring a backup set.** A restore brings back the key file and the record
  as they were when the set was taken. A case erased after that is readable
  again, and the record no longer holds its erasure. The runbook says to tell
  the companies concerned so they can erase those cases again.
- **A follower** (`LEDGER_POSTGRES_MODE=follower`) has no key file. It answers
  a case read with `503 ERASABLE_KEY_MISSING`. A promoted follower needs the
  key file copied from the primary's volume or the latest backup set.
- **The household.** The household record (flat, floor and move dates, no
  name) is not erased. It is the building's occupancy, not the resident's
  case.
- **The platform secret.** Keys are sealed under it. Rotation keeps the
  previous secret (`GATEWAY_JWT_SECRET_PREVIOUS`) until keys are re-sealed.
  Nothing re-seals them yet, so retiring a previous secret that sealed keys
  makes those cases unreadable.
- **Whether to erase.** Article 17(3) can require a case to be kept. That is
  the controller's judgement. The platform records who erased a case, when, on
  what basis and under which reference.
