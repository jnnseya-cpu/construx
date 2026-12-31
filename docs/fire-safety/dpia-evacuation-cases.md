# Data protection impact assessment — residents' evacuation cases

**Status: DRAFT. Not approved. Not legal advice.**

This draft is written from the code as built on 31 December 2026, so the facts
about the processing are exact. The judgements are not made here: the lawful
basis, the Article 9 condition, retention and whether the remaining risk is
acceptable. Each company that uses evacuation cases is the **controller**. Its
data protection lead completes this assessment, consults where Article 36
requires it, and signs it before the company records its first case. CONSTRUX
is the **processor**.

UK GDPR Article 35 requires an assessment before processing that is likely to
result in a high risk. Information about a resident's ability to evacuate can
be health information about people who may be vulnerable, held about where they
live. Treat this processing as needing one.

## 1. What is processed, and why

The purpose is to meet the duties the Fire Safety (Residential Evacuation
Plans) (England) Regulations 2025 place on a responsible person (REP25), for a
resident whose ability to evacuate is compromised. That means offering an
assessment, recording the measures and the evacuation statement, reviewing
them, and sharing information with the fire and rescue service where the
resident consents.

A case (`FireEvacuationCase`, `backend/src/domain/firesafety/evacuation.ts`)
holds:

| Data | Notes |
|---|---|
| Flat and floor | Taken from the household record, which holds no name |
| Resident reference | Chosen by the company. The form says it must not be a name; the platform cannot check that |
| How the need was identified, and when | A fixed list of sources |
| Representative | The basis (a fixed list), its scope and an evidence reference, verified by a named person |
| Offer, response, assessment | Dates and a channel. The assessor's name, competence and report reference |
| Measures | Free text, with a decision and a reason. **This can describe a health condition or impairment** |
| Evacuation statement | Agreed or not agreed, a document reference and a note |
| Reviews | The date, the trigger and the outcome |
| Consents | Which fields may be shared (flat, floor, assistance needed, that a statement exists), the recipient, the date, and any withdrawal |
| Disclosures | Exactly the consented fields, as prepared and as recorded sent by a person |

Every entry names the member of staff who made it.

## 2. How it is held and who can reach it

| Control | Where it is enforced |
|---|---|
| A permission of its own, `FIRE_RESIDENTS`, held by the safety and facilities roles and the owner. A project manager, QS, project director, executive, enterprise admin or regulator is refused | `identity/roles.ts`; `tests/firesafetyevacuation.test.ts` |
| Served only by its own routes. The generic entity reader and the history feed withhold its content | `identity/entityAccess.ts` (`ownRoutesOnly`) |
| Never kept on a mobile device for offline use | `identity/disclosure.ts` (`KEEPABLE_AREAS`) |
| Never read by an agent | `tests/agents.lookahead.test.ts` (`UNWATCHED_BY_DESIGN`) |
| Never sent to an AI provider. The fire safety assistant sends only text a person pastes, and its form tells them not to paste anything about a resident | `domain/firesafety/assist.ts` |
| Only a person may act on it; an API key is refused every step | `personOnly` in every command |
| Disclosure carries only the consented fields. A withdrawn consent cancels a disclosure not yet sent | `tests/firesafetyevacuation.test.ts` |
| Nothing is sent by the platform. A person sends the disclosure outside it and records that they did | No transmission code exists |
| Tenant isolation, as for every record | `identity/` |

**Storage.** The record is an append-only ledger with a hash chain, on the
host's volume. A snapshot sits beside it, and a scheduled copy goes to the
object store when one is configured (`docs/STATE.md`, "Database safety").

**Encryption and erasure** (ADR 0013, `identity/keyvault.ts`):

- **Encryption.** Each case is written to the ledger only as ciphertext under
  a random key of its own. The keys are kept in a separate file beside the
  journal, each sealed under the platform secret.
- **Erasure.** Once a case is closed, a holder of the area's approve rights can
  erase it, giving a basis, the company's reference for the request and an
  attestation. Erasing destroys the key, so nothing the case recorded can be
  read again. The chain still verifies.
- **What is kept.** That a case existed in the building, the day it closed,
  and who erased it, when, on what basis and under which reference.
- **Tests.** `tests/firesafetyerasure.test.ts`.

## 3. Necessity and proportionality

| Question | What the code does | For the controller |
|---|---|---|
| Data minimised | The resident is a reference, not a name. Disclosure is field by field | Confirm the reference scheme your staff will use |
| Accuracy | The representative is verified by a named person. Measures are decided with reasons | — |
| Lawful basis (Article 6) | Not decided by the platform | Decide. Legal obligation under REP25 is a candidate your adviser should confirm |
| Article 9 condition | Not decided by the platform | Decide and record, with an appropriate policy document where Schedule 1 of the DPA 2018 requires one |
| Consent for disclosure | Recorded field by field, withdrawable, and enforced | Confirm consent is the right basis for sharing, and that it is freely given |
| Retention | **None set.** A closed case stays on the record until a person erases it. Nothing erases on a schedule | Decide a period, and erase closed cases when it ends |
| Transparency | The Privacy Policy states the processing (31 December 2026) | Give residents your own privacy notice |

## 4. Risks

| Risk | Likelihood / severity, before measures | Measures in place | What remains |
|---|---|---|---|
| A member of staff without need reads health information | Possible / significant | The separate permission and its own routes, not served to project roles | The safety and FM roles see every case in the company. There is no per-building restriction |
| Free text names the resident or over-describes a condition | Probable / significant | The reference field is labelled “not a name”; the measure form says to describe what is done, not the condition, and to give no name | The platform cannot check what is typed. This needs training and review |
| A resident asks for erasure | Possible / significant | A closed case can be erased: its key is destroyed, and its content cannot be read on the record, the snapshot or the database mirror | Backups taken before the erasure still hold the key until they expire (`BACKUP_KEEP`, default 30 sets, plus the bucket's noncurrent-version expiry). An open case must be closed first. A case opened before encryption began (31 December 2026) keeps its first entries in the clear, and the erasure records that. Whether Article 17(3) requires a case to be kept is the controller's judgement |
| Disclosure goes beyond consent | Unlikely / significant | Field-level consent; withdrawal cancels an unsent disclosure | A person sends it outside the platform. Check what was actually sent |
| An AI provider receives case data | Unlikely / significant | Cases are never sent. The assistant sends only pasted text | A person could paste resident information against the form's instruction |
| A device is lost | Unlikely / significant | Cases are never kept for offline use | — |
| A breach of the host | Unlikely / high | Server-side secrets, tenant isolation, access logging with correlation ids | Encryption at rest depends on the host volume and the bucket, which are configured at deployment, not in code |

## 5. Not yet done

- The controller's judgements in sections 3 and 4.
- Consultation with residents or their representatives where appropriate.
- A retention period, and the practice of erasing closed cases when it ends.
  Erasure exists (section 2). Nothing erases on a schedule.
- The household record (flat, floor and move dates, no name) is not erased
  with a case.
- Review by a person qualified in data protection law. Nobody has reviewed this
  draft.

## Sign-off (for the controller)

| | Name | Date | Decision |
|---|---|---|---|
| Measures approved by | | | |
| Residual risk approved by | | | |
| Data protection officer's advice | | | |
| Article 36 consultation needed? | | | |
