import { hashState } from '../../core/canonical.ts';
import { DomainError, ForbiddenError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import { authorise, registerEvidence, write, type EngineContext } from '../../engines/context.ts';
import { config } from '../../config.ts';
import { hashBytes } from '../../evidence/store.ts';
import type { DocumentBlock, ExportDocument } from '../../export/exporter.ts';
import { renderPdf, type FieldPlacement } from '../../export/pdf.ts';
import type { EntityRef } from '../../goldenthread/types.ts';
import { issuerProfile } from '../../group/profile.ts';
import { passkeysFor, type BoundAssertionEvidence } from '../../identity/passkeys.ts';
import type { QualifiedVerification } from '../../signing/cades.ts';
import { notify } from '../../notifications/notify.ts';
import { PLATFORM_BRANDING } from '../../notifications/render.ts';
import type { Platform } from '../../platform.ts';
import { draftOf } from '../contracts/drafts.ts';
import { revisionHash } from '../contracts/approvals.ts';
import { minorPerMajor } from '../locale.ts';
import { verifiedAddress, type VerifiedAddress } from '../orgemail.ts';
import { payloadHash, replayedCreation, replayedTransition, requireKey, requireVersion, type CommandKey } from '../purchasing/commands.ts';
import { callerGrants } from './grants.ts';
import { coordinationOf, effectiveAssignments, issuedScope, packageOf, type ScopeUnit } from './packages.ts';
import { blocked, isSupplierCaller, isoInstant, requireCoordination, stateOf, states, text, type Finding } from './shared.ts';

/**
 * The subcontract agreement a supplier signs before its work is released
 * (specification §13).
 *
 * Every subcontractor legal entity on a package has an **executed** agreement
 * covering the exact scope it is released to do. "Executed" has three routes:
 *
 * - **ELECTRONIC** — drafted, reviewed and approved by the host, issued as one
 *   frozen PDF, signed in the platform by each party's named signatory with
 *   their own scanned handwritten signature and an explicit consent, then
 *   finalised into one flattened PDF and sent to both organisations' verified
 *   main addresses (`agreementsigning.ts`);
 * - **ALTERNATIVE** — a form whose formalities the platform does not perform
 *   (a deed, a jurisdiction whose rules it does not apply) is executed outside
 *   it and the executed instrument is recorded with its evidence;
 * - **HISTORIC** — a contract executed before the platform, verified by an
 *   authorised reviewer against the exact scope it covers (migration).
 *
 * **A revision is immutable once issued.** A change after issue is a new
 * revision; the one being signed is superseded at once, so nobody signs terms
 * that are no longer on offer, and its signatures stay on the record. A change
 * to an executed agreement is also a new revision, and the executed one keeps
 * covering its scope until the new one executes.
 *
 * **Coverage is per scope unit, by content.** The agreement records each unit
 * it covers with a fingerprint of the unit as issued. A unit added to the
 * package later, or changed since, is not covered until an agreement covering
 * it executes — the release of that work is blocked, and the work already
 * covered carries on.
 */

export const AGREEMENT_STATUSES = ['DRAFT', 'REVIEW', 'ISSUED_FOR_SIGNATURE', 'PARTIALLY_SIGNED', 'FINALISING', 'EXECUTED', 'DECLINED', 'VOID', 'EXPIRED', 'SUPERSEDED'] as const;
export type AgreementStatus = (typeof AGREEMENT_STATUSES)[number];

export const JURISDICTIONS = ['ENGLAND_AND_WALES', 'SCOTLAND', 'NORTHERN_IRELAND', 'OTHER'] as const;
export type Jurisdiction = (typeof JURISDICTIONS)[number];
export const EXECUTION_PROFILES = ['SIMPLE_CONTRACT', 'DEED'] as const;
export type ExecutionProfile = (typeof EXECUTION_PROFILES)[number];

export const SECTION_KEYS = ['PARTIES', 'SCOPE', 'PROGRAMME', 'PRICE', 'CHANGES', 'DELIVERY'] as const;
export type SectionKey = (typeof SECTION_KEYS)[number];
export const SECTION_TITLES: Record<SectionKey, string> = {
  PARTIES: 'Parties and authority',
  SCOPE: 'Scope and responsibilities',
  PROGRAMME: 'Programme',
  PRICE: 'Price and payment',
  CHANGES: 'Changes and risk',
  DELIVERY: 'Delivery and closeout',
};

export const ANNEX_KINDS = ['CONDITIONS', 'AMENDMENTS', 'SCOPE', 'DRAWINGS', 'PROGRAMME', 'PRICING', 'OTHER'] as const;
export type AnnexKind = (typeof ANNEX_KINDS)[number];

/** The version of the consent statement a signature is given under. A change to the wording is a new version. */
export const CONSENT_TEXT_VERSION = 'AGREEMENT-CONSENT-1';

/**
 * How the signatories sign. SIMPLE: the scanned signature placed by an
 * explicit consent, after a fresh sign-in or step-up. ADVANCED: the same, and
 * each signatory's own passkey — a key that never leaves their device and is
 * released only after it verifies them — signs a statement naming the issued
 * PDF's hash, their field, the consent text and their scan; and the executed
 * PDF carries the platform's seal, so any later change is detectable from the
 * file alone. Neither is a qualified electronic signature. QUALIFIED: each
 * signatory signs the issued PDF with their own qualified trust service and
 * uploads the detached signature, which the platform verifies
 * (`signing/cades.ts`); the platform never makes a qualified signature itself.
 */
export const SIGNATURE_LEVELS = ['SIMPLE', 'ADVANCED', 'QUALIFIED'] as const;
export type SignatureLevel = (typeof SIGNATURE_LEVELS)[number];
export const levelOf = (agreement: Pick<SubcontractAgreement, 'signatureLevel'>): SignatureLevel => agreement.signatureLevel ?? 'SIMPLE';
export function consentText(legalName: string): string {
  return `I have reviewed this agreement and its listed annexes. I am authorised to sign for ${legalName}. By ticking this box, I agree to the terms and authorise CONSTRUX to place my scanned handwritten signature on this exact agreement revision.`;
}

export type AgreementParty = { kind: 'HOST' | 'SUPPLIER'; entityId: string; legalName: string; registrationNo: string };
export type AgreementSection = { applicable: boolean; lines: string[]; reason?: string };
export type AgreementAnnex = { annexId: string; title: string; kind: AnnexKind; evidenceHash: string; precedence: number };
export type CoveredPackage = { packageId: string; packageCode: string; scopeRevisionId: string; scopeRevision: number; units: Array<{ key: string; fingerprint: string }> };
export type SlotAuthority = { kind: 'HOST_PROFILE'; profileVersion: number } | { kind: 'SUPPLIER_SIGNATORY'; signatoryId: string; version: number };
export type SignatorySlot = {
  slotId: string;
  party: 'HOST' | 'SUPPLIER';
  userId: string;
  name: string;
  capacity: string;
  authority: SlotAuthority;
  /** A deed executed by one director in the presence of a witness who attests (Companies Act 2006 s44(2)(b)). */
  witnessed?: boolean;
};

/** A witness's attestation, as the record keeps it: what the witness declared, when, in which session. */
export type WitnessAttestation = { name: string; address: string; occupation?: string; declaration: string; attestedAt: string; sessionId: string; recordedBy: string };

/**
 * The facts the Scots-law test turns on, as the drafter records them: the
 * platform applies the statute to them; whether they are true is the
 * drafter's call, recorded as theirs.
 */
export type ScotsLawFacts = {
  /** Writing is required: the contract is in a category of s1(2) of the Requirements of Writing (Scotland) Act 1995. */
  writingRequired: boolean;
  /** The parties need it self-proving (probative), e.g. for summary diligence. */
  selfProvingRequired: boolean;
  /** It is to be registered in the Books of Council and Session. */
  registrationIntended: boolean;
  recordedBy: string;
  recordedAt: string;
};

/** One signature, as the record keeps it: who, for whom, under what authority, on what, with which image. */
export type SigningEvidence = {
  slotId: string;
  party: 'HOST' | 'SUPPLIER';
  userId: string;
  actingOrgId: string;
  name: string;
  capacity: string;
  authority: SlotAuthority;
  consentTextVersion: string;
  consentText: string;
  signedPdfBasisHash: string;
  /** For a witnessed deed signature: the witness's attestation, recorded in the signing session. */
  witness?: WitnessAttestation;
  /** The scanned signature placed in the field; absent for a qualified signature, which is the signature itself. */
  artifactId?: string;
  imageHash?: string;
  sessionId: string;
  signedAt: string;
  stepUp: 'FRESH_SIGN_IN' | 'STEP_UP';
  correlationId: string;
  commandKey: string;
  /** Absent on signatures recorded before levels existed, which were SIMPLE. */
  level?: SignatureLevel;
  /** For an advanced signature: the signatory's passkey assertion over `passkey.binding`, checkable without this server. */
  passkey?: BoundAssertionEvidence;
  /** For a qualified signature: the detached CAdES signature as held, and what verifying it established. */
  qualified?: QualifiedEvidence;
};

export type QualifiedEvidence = {
  cmsHash: string;
  evidenceId: string;
  signer: QualifiedVerification['signer'];
  chain: QualifiedVerification['chain'];
  anchor: QualifiedVerification['anchor'];
  revocation: QualifiedVerification['revocation'];
  digestAlgorithm: string;
  signingTime?: string;
  timestamp?: QualifiedVerification['timestamp'];
  /** The time it was validated as at, and what proves that time. */
  validationTime?: string;
  proofOfTime?: QualifiedVerification['proofOfTime'];
  /** A time-stamp the platform obtained over the signature as it was received, added to it (CAdES-T). */
  stampedOnReceipt?: { genTime: string; tsa: string };
  /** What the validation relied on, held by hash, so it can be checked again offline (`signatureValidation`). */
  kept?: { anchorHash: string; chainHashes: string[]; revocation: Array<{ kind: 'OCSP' | 'CRL'; url: string; hash: string }>; archiveTimestampHash?: string };
  /**
   * Signed inside the PDF (PAdES) rather than as a separate `.p7s`: the
   * signed PDF as it stood after this signature (by hash), the bytes the
   * signature covers within it, and its field. `cmsHash` is the CMS read
   * from that file.
   */
  embedded?: { signedPdfHash: string; byteRange: [number, number, number, number]; fieldName: string; appearance: { page: number; rect: [number, number, number, number] } | 'INVISIBLE'; subFilter: string };
  verifiedAt: string;
};

export type DeliveryStatus = 'PENDING' | 'SENT' | 'AMBIGUOUS' | 'FAILED' | 'BOUNCED';
export type DeliveryAttempt = { attemptId: string; messageId: string; at: string; by: string; address: string; verificationId: string; attached: boolean; outcome: 'SENT' | 'AMBIGUOUS' | 'FAILED'; response: string };
export type AgreementDelivery = {
  deliveryId: string;
  party: 'HOST' | 'SUPPLIER';
  entityId: string;
  legalName: string;
  address: string;
  verificationId: string;
  status: DeliveryStatus;
  attempts: DeliveryAttempt[];
  /** Whether the last attempt attached the PDF or carried only the link (over the attachment limit). */
  attached?: boolean;
  bounce?: { at: string; diagnostic: string };
  reconciled?: Array<{ at: string; by: string; decision: 'DELIVERED' | 'NOT_DELIVERED'; reason: string }>;
};

export type SubcontractAgreement = {
  /** This revision's record id. */
  id: string;
  /** The agreement every revision belongs to. */
  agreementId: string;
  reference: string;
  version: number;
  projectId: string;
  hostTenantId: string;
  supplierId: string;
  status: AgreementStatus;
  route: 'ELECTRONIC' | 'ALTERNATIVE' | 'HISTORIC';
  form: { name: string; edition: string };
  jurisdiction: Jurisdiction;
  executionProfile: ExecutionProfile;
  /** Absent on agreements drafted before levels existed, which were SIMPLE. */
  signatureLevel?: SignatureLevel;
  amendments: string[];
  contractDraft?: { draftId: string; reference: string; revisionHash: string };
  commitment?: { contractId: string; reference: string; valueMinor: number };
  contractSumMinor: number;
  currency: string;
  vatBasis: string;
  startOn: string;
  finishOn: string;
  packageIds: string[];
  parties: { host: AgreementParty; supplier: AgreementParty };
  /** Frozen at issue (or at verification, for an instrument executed outside the platform). */
  coverage: CoveredPackage[];
  sections: Record<SectionKey, AgreementSection>;
  annexes: AgreementAnnex[];
  hostSignatoryUserId: string;
  hostCapacity: string;
  /** A deed's second authorised signatory for the host (s44(2)(a)): a director or the secretary. */
  hostSecondSignatoryUserId?: string;
  hostSecondCapacity?: string;
  supplierSignatoryIds: string[];
  /** Scots law only: the facts the minimum signature is decided on. */
  scotsLaw?: ScotsLawFacts;
  slots: SignatorySlot[];
  recipients?: { host: VerifiedAddress; supplier: VerifiedAddress };
  issued?: {
    pdfHash: string;
    pdfBytes: number;
    snapshotHash: string;
    documentReference: string;
    pages: number;
    fields: FieldPlacement[];
    issuedAt: string;
    issuedBy: string;
    signBy: string;
    consentTextVersion: string;
  };
  signatures: SigningEvidence[];
  /** Qualified signatures made inside the PDF: the PDF as it now stands, each signature appended to the one before. */
  signedPdf?: { hash: string; bytes: number; signatures: number };
  finalisation?: { attempts: number; lastError?: string; lastAttemptAt?: string };
  final?: {
    pdfHash: string;
    bytes: number;
    pages: number;
    executedAt: string;
    renditionVersion: number;
    manifest: { issuedPdfHash: string; snapshotHash: string; annexes: Array<{ title: string; kind: AnnexKind; hash: string }>; signatures: Array<{ slotId: string; imageHash?: string; cmsHash?: string; signedAt: string }> };
    /** For qualified signatures: the ASiC-S container — the issued PDF and every signature over it, as one signature file. */
    container?: { hash: string; bytes: number; filename: string; contentType?: string };
    /** A deed: delivered by each party as a deed on execution, as its face says. */
    deed?: { deliveredAt: string; statement: string };
    /** The platform's seal on the executed PDF, where one is configured (`signing/pades.ts`). */
    seal?: { subject: string; issuer: string; selfSigned: boolean; fingerprint256: string; sealedAt: string; qualified?: boolean; device?: 'FILE' | 'REMOTE'; timestampedAt?: string };
  };
  /** Where the executed revision is filed in the CDE's contracts area. */
  filed?: { containerId: string; filedAt: string };
  /** An instrument executed outside the platform: a deed, an unsupported formality, or a historic contract. */
  instrument?: { evidenceHash: string; evidenceId: string; executedOn: string; recordedBy: string; recordedAt: string; note: string; verifiedBy?: string; verifiedAt?: string; verificationNote?: string };
  deliveries: AgreementDelivery[];
  queries: Array<{ queryId: string; by: string; at: string; text: string; answer?: string; answeredBy?: string; answeredAt?: string }>;
  declined?: { by: string; at: string; reason: string };
  voided?: { by: string; at: string; reason: string };
  dispute?: { by: string; at: string; reason: string; restored?: { by: string; at: string; reason: string } };
  supersedes?: string;
  supersededBy?: string;
  history: Array<{ at: string; by: string; action: string; from?: AgreementStatus; to: AgreementStatus; note?: string }>;
  draftedBy: string;
  draftedAt: string;
  submittedBy?: string;
  createdBy: CommandKey;
  commands: Record<string, string>;
};

export const AGREEMENT = (id: string): EntityRef => ({ refType: 'SubcontractAgreement', refId: id });

/** Statuses a revision is still open for signature in. */
export const SIGNABLE: readonly AgreementStatus[] = ['ISSUED_FOR_SIGNATURE', 'PARTIALLY_SIGNED'];

// --- Reads ---------------------------------------------------------------------

export function agreements(ctx: EngineContext): Array<SubcontractAgreement & { version_: number }> {
  return ctx.ledger.list(ctx.projectId, 'SubcontractAgreement').map((record) => ({ ...(record.state as unknown as SubcontractAgreement), version_: record.version }));
}

export function revisionOf(ctx: EngineContext, agreementId: string, version: number): SubcontractAgreement & { version_: number } {
  const record = ctx.ledger.get(AGREEMENT(`${agreementId}-v${version}`));
  if (!record || record.projectId !== ctx.projectId || record.tenantId !== ctx.tenantId) throw new DomainError('AGREEMENT_NOT_FOUND', 'No such agreement revision on this project.', 404);
  return { ...(record.state as unknown as SubcontractAgreement), version_: record.version };
}

export function revisionsOfAgreement(ctx: EngineContext, agreementId: string): Array<SubcontractAgreement & { version_: number }> {
  return agreements(ctx).filter((entry) => entry.agreementId === agreementId).sort((a, b) => a.version - b.version);
}

const strip = (agreement: SubcontractAgreement & { version_?: number }): SubcontractAgreement => {
  const { version_: _v, ...state } = agreement;
  return state;
};

/** A unit as an agreement covers it: its content, without the drawing pin (which moves with the CDE, not the contract). */
export function unitFingerprint(unit: ScopeUnit): string {
  const { pinned: _pinned, ...content } = unit;
  return hashState(content);
}

// --- Who may see what ---------------------------------------------------------

/** The supplier signatory records the caller is bound to, live. */
export function callerSignatories(ctx: EngineContext): Array<AgreementSignatory & { version: number }> {
  return states<AgreementSignatory>(ctx, 'AgreementSignatory').filter((entry) => entry.status === 'BOUND' && entry.userId === ctx.auth.actorId);
}

/**
 * Whether the calling supplier is a party to this agreement: a bound
 * signatory for the supplier it names, or a person holding a commercial grant
 * on a package it covers. Anybody else is told there is no such agreement.
 */
export function supplierMaySee(ctx: EngineContext, agreement: SubcontractAgreement): boolean {
  if (callerSignatories(ctx).some((entry) => entry.supplierId === agreement.supplierId)) return true;
  const supplier = ctx.ledger.get({ refType: 'Supplier', refId: agreement.supplierId });
  if (!supplier || !ctx.auth.partyId || supplier.state.partyId !== ctx.auth.partyId) return false;
  return callerGrants(ctx).some((grant) => grant.supplierId === agreement.supplierId && grant.actions.includes('COMMERCIAL') && grant.packageIds.some((id) => agreement.packageIds.includes(id)));
}

/** Read access to one agreement revision: the host with award read, or a supplier party. Anything else is a 404. */
export function assertMayRead(ctx: EngineContext, agreement: SubcontractAgreement): 'HOST' | 'SUPPLIER' {
  requireCoordination(ctx);
  if (isSupplierCaller(ctx)) {
    if (!supplierMaySee(ctx, agreement)) throw new DomainError('AGREEMENT_NOT_FOUND', 'No such agreement revision on this project.', 404);
    return 'SUPPLIER';
  }
  authorise(ctx, 'PROCUREMENT_AWARD', 'R', { dataSensitivity: 'COMMERCIAL_L3' });
  return 'HOST';
}

// --- Supplier signatories -------------------------------------------------------

/**
 * A person with authority to sign agreements for a supplier on this project.
 *
 * A named grant of its own, independent of seats and package permissions: the
 * host records who the supplier says may bind it, with the evidence of that
 * authority (a board minute, a letter of authority), and the person is bound to
 * an account — an existing one of the supplier's, or a signing-only invitation
 * accepted by them. Revoking it stops any signature not yet given.
 */
export type AgreementSignatory = {
  id: string;
  projectId: string;
  supplierId: string;
  name: string;
  email: string;
  capacity: string;
  evidenceHash: string;
  status: 'APPOINTED' | 'BOUND' | 'REVOKED';
  userId?: string;
  invitationId?: string;
  appointedBy: string;
  appointedAt: string;
  boundAt?: string;
  revoked?: { by: string; at: string; reason: string };
  createdBy: CommandKey;
};

export function signatories(ctx: EngineContext): Array<AgreementSignatory & { version: number }> {
  return states<AgreementSignatory>(ctx, 'AgreementSignatory');
}

// --- Drafting ------------------------------------------------------------------

export type AgreementDraftInput = {
  supplierId: string;
  packageIds: string[];
  form: { name: string; edition: string };
  jurisdiction: Jurisdiction;
  executionProfile: ExecutionProfile;
  signatureLevel?: SignatureLevel;
  amendments?: string[];
  contractDraftId?: string;
  commitmentId?: string;
  contractSumMinor: number;
  currency?: string;
  vatBasis: string;
  startOn: string;
  finishOn: string;
  sections: Partial<Record<SectionKey, { applicable: boolean; lines?: string[]; reason?: string }>>;
  annexes: Array<{ title: string; kind: AnnexKind; evidenceHash: string; precedence: number }>;
  hostSignatoryUserId: string;
  hostCapacity: string;
  supplierSignatoryIds: string[];
  hostSecondSignatoryUserId?: string;
  hostSecondCapacity?: string;
  scotsLaw?: { writingRequired: boolean; selfProvingRequired: boolean; registrationIntended: boolean };
};

const HASH = /^sha256:[0-9a-f]{64}$/;
const DATE = (raw: unknown, field: string): string => isoInstant(raw, field).slice(0, 10);

function normaliseDraft(ctx: EngineContext, input: AgreementDraftInput) {
  if (!input || typeof input !== 'object') throw new DomainError('FIELD_INVALID', 'Send the agreement as an object.', 422);
  const supplier = ctx.ledger.get({ refType: 'Supplier', refId: String(input.supplierId ?? '') });
  if (!supplier || supplier.state.tenantId !== ctx.tenantId) throw new DomainError('SUPPLIER_NOT_FOUND', 'That organisation is not on the supply-chain register.', 404, [{ field: 'supplierId', message: 'Not on the register' }]);
  const packageIds = [...new Set((input.packageIds ?? []).map(String))];
  if (packageIds.length === 0) throw new DomainError('FIELD_INVALID', 'Name at least one package the agreement covers.', 422, [{ field: 'packageIds', message: 'At least one' }]);
  for (const packageId of packageIds) coordinationOf(packageOf(ctx, packageId));
  if (!(JURISDICTIONS as readonly string[]).includes(input.jurisdiction)) throw new DomainError('FIELD_INVALID', `jurisdiction is one of ${JURISDICTIONS.join(', ')}.`, 422, [{ field: 'jurisdiction', message: 'Unknown' }]);
  if (!(EXECUTION_PROFILES as readonly string[]).includes(input.executionProfile)) throw new DomainError('FIELD_INVALID', `executionProfile is one of ${EXECUTION_PROFILES.join(', ')}.`, 422, [{ field: 'executionProfile', message: 'Unknown' }]);
  const signatureLevel = input.signatureLevel ?? 'SIMPLE';
  if (!(SIGNATURE_LEVELS as readonly string[]).includes(signatureLevel)) throw new DomainError('FIELD_INVALID', `signatureLevel is one of ${SIGNATURE_LEVELS.join(', ')}.`, 422, [{ field: 'signatureLevel', message: 'Unknown' }]);
  const sum = Number(input.contractSumMinor);
  if (!Number.isSafeInteger(sum) || sum <= 0) throw new DomainError('FIELD_INVALID', 'contractSumMinor is the contract sum in minor units, above zero.', 422, [{ field: 'contractSumMinor', message: 'A positive whole number' }]);
  const startOn = DATE(input.startOn, 'startOn');
  const finishOn = DATE(input.finishOn, 'finishOn');
  if (finishOn < startOn) throw new DomainError('FIELD_INVALID', 'finishOn is on or after startOn.', 422, [{ field: 'finishOn', message: 'Before the start' }]);
  const projectCurrency = String(ctx.ledger.get({ refType: 'Project', refId: ctx.projectId })?.state.currency ?? 'GBP');
  const currency = String(input.currency ?? projectCurrency).toUpperCase();
  minorPerMajor(currency);
  const sections = {} as Record<SectionKey, AgreementSection>;
  for (const key of SECTION_KEYS) {
    const given = input.sections?.[key];
    if (!given) {
      sections[key] = { applicable: true, lines: [] };
      continue;
    }
    const lines = (given.lines ?? []).map((line, index) => text(line, `sections.${key}.lines[${index}]`, 1, 1000));
    sections[key] = given.applicable === false
      ? { applicable: false, lines: [], reason: text(given.reason, `sections.${key}.reason`, 10, 1000) }
      : { applicable: true, lines };
  }
  const annexes = (input.annexes ?? []).map((annex, index) => {
    if (!(ANNEX_KINDS as readonly string[]).includes(annex.kind)) throw new DomainError('FIELD_INVALID', `annexes[${index}].kind is one of ${ANNEX_KINDS.join(', ')}.`, 422, [{ field: `annexes[${index}].kind`, message: 'Unknown' }]);
    const hash = String(annex.evidenceHash ?? '');
    if (!HASH.test(hash)) throw new DomainError('FIELD_INVALID', `annexes[${index}].evidenceHash is the sha256: hash of the held file.`, 422, [{ field: `annexes[${index}].evidenceHash`, message: 'Not a hash' }]);
    const precedence = Number(annex.precedence);
    if (!Number.isInteger(precedence) || precedence < 1 || precedence > 99) throw new DomainError('FIELD_INVALID', `annexes[${index}].precedence is 1 (highest) to 99.`, 422, [{ field: `annexes[${index}].precedence`, message: '1–99' }]);
    return { annexId: `ANX-${index + 1}`, title: text(annex.title, `annexes[${index}].title`, 2, 200), kind: annex.kind, evidenceHash: hash, precedence };
  }).sort((a, b) => a.precedence - b.precedence).map((annex, index) => ({ ...annex, annexId: `ANX-${index + 1}` }));
  const precedences = annexes.map((annex) => annex.precedence);
  if (new Set(precedences).size !== precedences.length) throw new DomainError('FIELD_INVALID', 'Two annexes have the same precedence. The order of precedence is a strict order.', 422, [{ field: 'annexes', message: 'Duplicate precedence' }]);
  const supplierSignatoryIds = [...new Set((input.supplierSignatoryIds ?? []).map(String))];
  if (supplierSignatoryIds.length < 1 || supplierSignatoryIds.length > 3) throw new DomainError('FIELD_INVALID', 'Name the supplier’s signatory (one, or up to three where its execution requires more).', 422, [{ field: 'supplierSignatoryIds', message: '1–3' }]);
  for (const id of supplierSignatoryIds) {
    const entry = signatories(ctx).find((candidate) => candidate.id === id);
    if (!entry || entry.supplierId !== supplier.refId) throw new DomainError('SIGNATORY_NOT_FOUND', `${id} is not a signatory appointed for ${String(supplier.state.legalName)} on this project.`, 404, [{ field: 'supplierSignatoryIds', message: 'Not appointed for this supplier' }]);
  }
  return {
    supplierId: supplier.refId,
    packageIds,
    form: { name: text(input.form?.name, 'form.name', 2, 160), edition: text(input.form?.edition, 'form.edition', 1, 60) },
    jurisdiction: input.jurisdiction,
    executionProfile: input.executionProfile,
    signatureLevel,
    amendments: (input.amendments ?? []).map((line, index) => text(line, `amendments[${index}]`, 2, 500)),
    contractSumMinor: sum,
    currency,
    vatBasis: text(input.vatBasis, 'vatBasis', 2, 300),
    startOn,
    finishOn,
    sections,
    annexes,
    hostSignatoryUserId: text(input.hostSignatoryUserId, 'hostSignatoryUserId', 1, 120),
    hostCapacity: text(input.hostCapacity, 'hostCapacity', 2, 120),
    ...secondHostSignatory(input),
    supplierSignatoryIds,
    ...(input.jurisdiction === 'SCOTLAND' && input.executionProfile !== 'DEED' ? { scotsLaw: scotsFacts(ctx, input.scotsLaw) } : {}),
  };
}

function secondHostSignatory(input: AgreementDraftInput): { hostSecondSignatoryUserId?: string; hostSecondCapacity?: string } {
  if (input.hostSecondSignatoryUserId === undefined || input.hostSecondSignatoryUserId === '') return {};
  const userId = text(input.hostSecondSignatoryUserId, 'hostSecondSignatoryUserId', 1, 120);
  if (userId === input.hostSignatoryUserId) throw new DomainError('FIELD_INVALID', 'The second signatory is another person: two authorised signatories are two people.', 422, [{ field: 'hostSecondSignatoryUserId', message: 'The same person' }]);
  return { hostSecondSignatoryUserId: userId, hostSecondCapacity: text(input.hostSecondCapacity, 'hostSecondCapacity', 2, 120) };
}

/** The three answers a Scottish draft must give: each yes or no, all of them, or the draft is refused naming the missing ones. */
function scotsFacts(ctx: EngineContext, input: AgreementDraftInput['scotsLaw'] | undefined): ScotsLawFacts {
  const QUESTIONS = {
    writingRequired: 'Is writing required (Requirements of Writing (Scotland) Act 1995 s1(2))? Answer yes or no.',
    selfProvingRequired: 'Must it be self-proving? Answer yes or no.',
    registrationIntended: 'Will it be registered in the Books of Council and Session? Answer yes or no.',
  } as const;
  const given = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const missing = (Object.keys(QUESTIONS) as Array<keyof typeof QUESTIONS>).filter((field) => typeof given[field] !== 'boolean');
  if (missing.length) {
    throw new DomainError('SCOTS_LAW_ANSWERS_REQUIRED', `A Scottish agreement records three answers, which decide the least signature Scots law accepts. ${missing.length === 3 ? 'None is answered' : `${missing.length} ${missing.length === 1 ? 'is' : 'are'} not answered`}: ${missing.map((field) => QUESTIONS[field]).join(' ')}`, 422, missing.map((field) => ({ field: `scotsLaw.${field}`, message: QUESTIONS[field] })));
  }
  return {
    writingRequired: given.writingRequired as boolean,
    selfProvingRequired: given.selfProvingRequired as boolean,
    registrationIntended: given.registrationIntended as boolean,
    recordedBy: ctx.auth.actorId,
    recordedAt: new Date().toISOString(),
  };
}

/** The contract draft and commitment named, read as they stand now. */
function linksFor(ctx: EngineContext, input: { contractDraftId?: string; commitmentId?: string }) {
  let contractDraft: SubcontractAgreement['contractDraft'];
  if (input.contractDraftId) {
    const draft = draftOf(ctx, String(input.contractDraftId));
    contractDraft = { draftId: draft.id, reference: draft.reference, revisionHash: revisionHash(draft) };
  }
  let commitment: SubcontractAgreement['commitment'];
  if (input.commitmentId) {
    const id = String(input.commitmentId);
    const subcontract = ctx.ledger.get({ refType: 'Subcontract', refId: id });
    const order = ctx.ledger.get({ refType: 'PurchaseOrder', refId: id });
    if (subcontract && subcontract.projectId === ctx.projectId) {
      commitment = { contractId: id, reference: String(subcontract.state.reference ?? id), valueMinor: Number(subcontract.state.valueMinor ?? 0) };
    } else if (order && order.projectId === ctx.projectId) {
      const issued = ((order.state.revisions as Array<{ status: string; totalMinor: number }> | undefined) ?? []).filter((revision) => revision.status === 'ISSUED').at(-1);
      commitment = { contractId: id, reference: String(order.state.number ?? id), valueMinor: issued?.totalMinor ?? 0 };
    } else {
      throw new DomainError('COMMITMENT_NOT_FOUND', 'No subcontract or purchase order by that id on this project.', 404, [{ field: 'commitmentId', message: 'Not on this project' }]);
    }
  }
  return { contractDraft, commitment };
}

function supplierParty(ctx: EngineContext, supplierId: string): AgreementParty {
  const supplier = ctx.ledger.get({ refType: 'Supplier', refId: supplierId })!;
  const submitted = (supplier.state.prequalification as { submitted?: { identity?: { companyNumber?: string } } } | undefined)?.submitted?.identity;
  return { kind: 'SUPPLIER', entityId: supplierId, legalName: String(supplier.state.legalName), registrationNo: String(supplier.state.companyNumber ?? submitted?.companyNumber ?? '') };
}

function hostParty(platform: Platform, tenantId: string): AgreementParty {
  const profile = issuerProfile(platform, tenantId);
  return { kind: 'HOST', entityId: tenantId, legalName: profile.issuer.registeredName, registrationNo: profile.issuer.registrationNo };
}

/**
 * Name each annex's file as restricted evidence, so its bytes can be stored
 * against it (a record names a hash before any bytes are kept). Issue checks
 * the bytes are held.
 */
function registerAnnexes(ctx: EngineContext, agreementRef: EntityRef, reference: string, annexes: AgreementAnnex[]): void {
  const named = new Set(ctx.ledger.list(ctx.projectId, 'EvidenceItem').filter((item) => item.state.type === 'AGREEMENT_ANNEX').map((item) => String(item.state.hash)));
  for (const annex of annexes) {
    if (named.has(annex.evidenceHash)) continue;
    registerEvidence(ctx, { type: 'AGREEMENT_ANNEX', hash: annex.evidenceHash, description: `${reference}: ${annex.title}`, linkedEntities: [agreementRef] });
    named.add(annex.evidenceHash);
  }
}

/** Draft a new agreement. The host's act: award authority on the project. */
export function draftAgreement(platform: Platform, ctx: EngineContext, input: AgreementDraftInput, idempotencyKey: string | undefined): { agreementId: string; version: number; reference: string; replayed: boolean } {
  requireCoordination(ctx);
  if (isSupplierCaller(ctx)) throw new ForbiddenError('The host drafts the agreement; a supplier queries it.', 'SUPPLIER_SCOPE');
  authorise(ctx, 'PROCUREMENT_AWARD', 'C');
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('agreement.draft', input);
  const earlier = replayedCreation(agreements(ctx), key, hash);
  if (earlier) return { agreementId: earlier.agreementId, version: earlier.version, reference: earlier.reference, replayed: true };
  const fields = normaliseDraft(ctx, input);
  const links = linksFor(ctx, input);
  const agreementId = `AGR-${ulid()}`;
  const reference = `SA-${String(new Set(agreements(ctx).map((entry) => entry.agreementId)).size + 1).padStart(4, '0')}`;
  const at = new Date().toISOString();
  const state: SubcontractAgreement = {
    id: `${agreementId}-v1`,
    agreementId,
    reference,
    version: 1,
    projectId: ctx.projectId,
    hostTenantId: ctx.tenantId,
    status: 'DRAFT',
    route: 'ELECTRONIC',
    ...fields,
    ...(links.contractDraft ? { contractDraft: links.contractDraft } : {}),
    ...(links.commitment ? { commitment: links.commitment } : {}),
    parties: { host: hostParty(platform, ctx.tenantId), supplier: supplierParty(ctx, fields.supplierId) },
    coverage: [],
    slots: [],
    signatures: [],
    deliveries: [],
    queries: [],
    history: [{ at, by: ctx.auth.actorId, action: 'draft', to: 'DRAFT' }],
    draftedBy: ctx.auth.actorId,
    draftedAt: at,
    createdBy: { key, hash },
    commands: {},
  };
  registerAnnexes(ctx, AGREEMENT(state.id), reference, state.annexes);
  write(ctx, { eventType: 'SUBCONTRACT_AGREEMENT_DRAFTED', entity: AGREEMENT(state.id), nextState: state });
  return { agreementId, version: 1, reference, replayed: false };
}

/** Change a draft. Only a DRAFT revision changes; anything issued is changed by a new revision. */
export function amendAgreement(platform: Platform, ctx: EngineContext, agreementId: string, version: number, input: AgreementDraftInput, idempotencyKey: string | undefined): { agreementId: string; version: number; recordVersion: number; replayed: boolean } {
  requireCoordination(ctx);
  if (isSupplierCaller(ctx)) throw new ForbiddenError('The host drafts the agreement; a supplier queries it.', 'SUPPLIER_SCOPE');
  authorise(ctx, 'PROCUREMENT_AWARD', 'U');
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('agreement.amend', { agreementId, version, input });
  const agreement = revisionOf(ctx, agreementId, version);
  if (replayedTransition(agreement.commands, key, hash)) return { agreementId, version, recordVersion: agreement.version_, replayed: true };
  requireVersion(ctx, AGREEMENT(agreement.id));
  if (agreement.status !== 'DRAFT') throw new DomainError('AGREEMENT_STATE_CONFLICT', `Revision ${version} is ${agreement.status}; only a draft is changed. Start a new revision to change issued terms.`, 409);
  const fields = normaliseDraft(ctx, input);
  if (fields.supplierId !== agreement.supplierId) throw new DomainError('AGREEMENT_PARTY_FIXED', 'The supplier an agreement is with does not change. Draft a new agreement for another organisation.', 409, [{ field: 'supplierId', message: 'Fixed' }]);
  const links = linksFor(ctx, input);
  // What the new draft does not name is dropped, not kept from the old one.
  const { contractDraft: _d, commitment: _c, hostSecondSignatoryUserId: _h, hostSecondCapacity: _hc, scotsLaw: _s, ...kept } = strip(agreement);
  const next: SubcontractAgreement = {
    ...kept,
    ...fields,
    ...(links.contractDraft ? { contractDraft: links.contractDraft } : {}),
    ...(links.commitment ? { commitment: links.commitment } : {}),
    parties: { host: hostParty(platform, ctx.tenantId), supplier: supplierParty(ctx, fields.supplierId) },
    history: [...agreement.history, { at: new Date().toISOString(), by: ctx.auth.actorId, action: 'amend', from: 'DRAFT', to: 'DRAFT' }],
    commands: { ...agreement.commands, [key]: hash },
  };
  registerAnnexes(ctx, AGREEMENT(agreement.id), agreement.reference, next.annexes);
  write(ctx, { eventType: 'SUBCONTRACT_AGREEMENT_AMENDED', entity: AGREEMENT(agreement.id), nextState: next });
  return { agreementId, version, recordVersion: ctx.ledger.get(AGREEMENT(agreement.id))!.version, replayed: false };
}

// --- Findings -------------------------------------------------------------------

const LEVEL_RANK: Record<SignatureLevel, number> = { SIMPLE: 0, ADVANCED: 1, QUALIFIED: 2 };

/**
 * The least signature Scots law accepts for this contract, from the facts the
 * drafter recorded. A contract needs no writing unless it is in a category of
 * s1(2) of the Requirements of Writing (Scotland) Act 1995 (s1(1)); an
 * electronic document that needs writing is valid with an advanced electronic
 * signature (s9B; Electronic Documents (Scotland) Regulations 2014, reg 2);
 * one presumed to be the granter's — self-proving, and so registrable in the
 * Books of Council and Session — needs a qualified electronic signature (s9C,
 * s9G; reg 3). With nothing recorded, the strictest applies.
 */
export function scotsRequirement(facts?: Pick<ScotsLawFacts, 'writingRequired' | 'selfProvingRequired' | 'registrationIntended'>): { level: SignatureLevel; because: string } {
  if (!facts) return { level: 'QUALIFIED', because: 'Whether writing is required, or a self-proving document or registration in the Books of Council and Session is needed, is not recorded, so the strictest is applied: a self-proving electronic document needs a qualified electronic signature (Requirements of Writing (Scotland) Act 1995 s9C; Electronic Documents (Scotland) Regulations 2014 reg 3).' };
  if (facts.registrationIntended) return { level: 'QUALIFIED', because: 'It is to be registered in the Books of Council and Session, which takes a self-proving document, and an electronic one is self-proving only with a qualified electronic signature (Requirements of Writing (Scotland) Act 1995 s9C and s9G; Electronic Documents (Scotland) Regulations 2014 reg 3).' };
  if (facts.selfProvingRequired) return { level: 'QUALIFIED', because: 'It must be self-proving, and an electronic document is presumed to be the granter’s only with a qualified electronic signature (Requirements of Writing (Scotland) Act 1995 s9C; Electronic Documents (Scotland) Regulations 2014 reg 3).' };
  if (facts.writingRequired) return { level: 'ADVANCED', because: 'Writing is required (Requirements of Writing (Scotland) Act 1995 s1(2)), and an electronic document that needs writing is valid with an advanced electronic signature (s9B; Electronic Documents (Scotland) Regulations 2014 reg 2).' };
  return { level: 'SIMPLE', because: 'No writing is required for this contract (Requirements of Writing (Scotland) Act 1995 s1(1)): it may be made in any form, so an electronic signature of any level executes it.' };
}

/**
 * Which execution route a form takes. The platform performs a simple contract
 * signed electronically under the law of England and Wales or Northern
 * Ireland; a deed under the law of England and Wales executed by companies
 * with advanced or qualified signatures (s44 Companies Act 2006: two
 * authorised signatories, or a director with an attesting witness), delivered
 * on execution; and a Scottish contract signed at the level Scots law requires
 * for the facts recorded. Anything else — a Northern Irish or Scottish deed,
 * another jurisdiction — is executed outside it and the instrument recorded
 * with its evidence.
 */
export function executionRoute(jurisdiction: Jurisdiction, profile: ExecutionProfile, level: SignatureLevel = 'SIMPLE', scots?: ScotsLawFacts): { route: 'ELECTRONIC' } | { route: 'ALTERNATIVE'; because: string } {
  if (jurisdiction === 'OTHER') return { route: 'ALTERNATIVE', because: 'The platform applies no execution rules for this jurisdiction.' };
  if (profile === 'DEED') {
    if (jurisdiction === 'SCOTLAND') return { route: 'ALTERNATIVE', because: 'Scots law has no English-style deed: draft it as a contract — with the facts that decide the signature it needs — or execute it outside the platform.' };
    if (jurisdiction === 'NORTHERN_IRELAND') return { route: 'ALTERNATIVE', because: 'The platform does not apply Northern Ireland’s formalities for deeds; execute it outside the platform.' };
    if (level === 'SIMPLE') return { route: 'ALTERNATIVE', because: 'A deed executed in the platform is signed with advanced or qualified signatures, so each signatory is identified beyond a consent tick. Draft it at one of those levels, or execute it outside the platform.' };
    return { route: 'ELECTRONIC' };
  }
  if (jurisdiction === 'SCOTLAND') {
    const needed = scotsRequirement(scots);
    if (LEVEL_RANK[level] < LEVEL_RANK[needed.level]) return { route: 'ALTERNATIVE', because: `${needed.because} Draft it for ${needed.level.toLowerCase()} signatures, or execute it outside the platform.` };
  }
  return { route: 'ELECTRONIC' };
}

/** Officer words in a signatory's stated capacity: who may sign for a company under s44 (and an LLP's members). */
const OFFICER = /\b(director|secretary|member)\b/i;
const DIRECTOR = /\bdirector\b/i;

/**
 * A deed's execution by each company party (Companies Act 2006 s44): by two
 * authorised signatories — directors, the secretary, an LLP's members — or by
 * one director whose signature a witness attests. Checked on the signatories
 * the draft names, so a revision is not issued with an execution the Act
 * does not recognise.
 */
export function deedFindings(agreement: Pick<SubcontractAgreement, 'reference' | 'parties'>, people: Array<{ party: 'HOST' | 'SUPPLIER'; name: string; capacity: string }>): Finding[] {
  const findings: Finding[] = [];
  for (const party of ['HOST', 'SUPPLIER'] as const) {
    const legalName = party === 'HOST' ? agreement.parties.host.legalName : agreement.parties.supplier.legalName;
    const mine = people.filter((person) => person.party === party);
    if (mine.length > 2) findings.push(finding('DEED_EXECUTION_INVALID', legalName, `${legalName} has ${mine.length} signatories; a company executes a deed by two authorised signatories, or by one director with a witness (Companies Act 2006 s44(2)).`, 'Name one director, or two authorised signatories.'));
    if (mine.length === 1 && !DIRECTOR.test(mine[0]!.capacity)) findings.push(finding('DEED_EXECUTION_INVALID', legalName, `${mine[0]!.name} signs alone as “${mine[0]!.capacity}”; signing alone, with a witness, takes a director (Companies Act 2006 s44(2)(b)).`, 'Name a director, or add a second authorised signatory.'));
    if (mine.length === 2) {
      for (const person of mine) if (!OFFICER.test(person.capacity)) findings.push(finding('DEED_EXECUTION_INVALID', legalName, `${person.name} signs as “${person.capacity}”; a deed signed by two is signed by authorised signatories — directors or the secretary (Companies Act 2006 s44(2)(a), (3)).`, 'State the capacity as Director or Company Secretary, or name someone who holds one.'));
      if (mine[0]!.name.trim().toLowerCase() === mine[1]!.name.trim().toLowerCase()) findings.push(finding('DEED_EXECUTION_INVALID', legalName, 'The two signatories are the same person.', 'Name two people.'));
    }
  }
  return findings;
}

/** The units of each package this supplier executes, as the issued scope holds them now. */
export function coverageNow(ctx: EngineContext, supplierId: string, packageIds: readonly string[], at = new Date().toISOString()): CoveredPackage[] {
  const executing = effectiveAssignments(ctx, at).filter((assignment) => assignment.role === 'EXECUTE' && assignment.supplierId === supplierId);
  return packageIds.flatMap((packageId) => {
    const scope = issuedScope(ctx, packageId);
    if (!scope) return [];
    const keys = new Set(executing.filter((assignment) => assignment.packageId === packageId).map((assignment) => assignment.scopeKey));
    const units = scope.units.filter((unit) => keys.has(unit.key)).map((unit) => ({ key: unit.key, fingerprint: unitFingerprint(unit) }));
    return units.length ? [{ packageId, packageCode: coordinationOf(packageOf(ctx, packageId)).code, scopeRevisionId: scope.id, scopeRevision: scope.revision, units }] : [];
  });
}

const finding = (code: string, subject: string, message: string, remedy: string, ids: string[] = []): Finding => ({ code, severity: 'HARD', subject, message, remedy, ids });

/** Money in the agreement's currency, for a person. */
export function money(minor: number, currency: string): string {
  const per = minorPerMajor(currency);
  return `${currency} ${(minor / per).toLocaleString('en-GB', { minimumFractionDigits: per === 1 ? 0 : 2, maximumFractionDigits: per === 1 ? 0 : 2 })}`;
}

/**
 * Everything that stops this revision being issued for signature, checked
 * against the records it names as they stand now: the award, the issued scope,
 * the price against the commitment and the approved contract draft, every
 * summary section decided, the conditions held, both organisations' main
 * addresses verified, and both signatories' authority current.
 */
export async function issueFindings(platform: Platform, ctx: EngineContext, agreement: SubcontractAgreement, at = new Date().toISOString()): Promise<Finding[]> {
  const findings: Finding[] = [];
  const route = executionRoute(agreement.jurisdiction, agreement.executionProfile, levelOf(agreement), agreement.scotsLaw);
  if (agreement.jurisdiction === 'SCOTLAND' && agreement.executionProfile !== 'DEED' && !agreement.scotsLaw) {
    // Drafted before the answers were required: they are recorded before it is issued.
    findings.push(finding('SCOTS_LAW_ANSWERS_MISSING', agreement.reference, 'This Scottish agreement records no answers to the three questions that decide the least signature Scots law accepts: is writing required, must it be self-proving, will it be registered in the Books of Council and Session.', 'Change the draft and answer the three questions.'));
  } else if (route.route === 'ALTERNATIVE') findings.push(finding('ROUTE_NOT_ELECTRONIC', agreement.reference, route.because, 'Execute it outside the platform and record the executed instrument with its evidence.'));
  if (route.route === 'ELECTRONIC' && agreement.executionProfile === 'DEED') {
    const hostName = (userId: string) => platform.user(userId)?.name ?? userId;
    findings.push(...deedFindings(agreement, [
      { party: 'HOST', name: hostName(agreement.hostSignatoryUserId), capacity: agreement.hostCapacity },
      ...(agreement.hostSecondSignatoryUserId ? [{ party: 'HOST' as const, name: hostName(agreement.hostSecondSignatoryUserId), capacity: agreement.hostSecondCapacity ?? '' }] : []),
      ...agreement.supplierSignatoryIds.map((id) => {
        const entry = signatories(ctx).find((candidate) => candidate.id === id);
        return { party: 'SUPPLIER' as const, name: entry?.name ?? id, capacity: entry?.capacity ?? '' };
      }),
    ]));
  } else if (agreement.hostSecondSignatoryUserId) {
    findings.push(finding('SECOND_SIGNATORY_NOT_NEEDED', agreement.reference, 'A second signatory for the host is for a deed executed by two authorised signatories; this is not one.', 'Remove the second signatory.'));
  }

  const supplier = ctx.ledger.get({ refType: 'Supplier', refId: agreement.supplierId });
  if (!supplier || supplier.state.status === 'SUSPENDED' || supplier.state.status === 'DO_NOT_USE') {
    findings.push(finding('SUPPLIER_NOT_ELIGIBLE', agreement.parties.supplier.legalName, `${agreement.parties.supplier.legalName} is ${String(supplier?.state.status ?? 'not registered').toLowerCase().replace(/_/g, ' ')}.`, 'Resolve its standing on the supply-chain register.', [agreement.supplierId]));
  }
  if (!agreement.parties.supplier.registrationNo) findings.push(finding('PARTY_DETAILS_MISSING', agreement.parties.supplier.legalName, 'The supplier’s company number is not on the register.', 'Record it on the supply-chain record or its prequalification.', [agreement.supplierId]));
  const host = hostParty(platform, ctx.tenantId);
  if (!host.registrationNo || !host.legalName) findings.push(finding('PARTY_DETAILS_MISSING', host.legalName || 'Host', 'The host company’s registered name or number is not on its organisation profile.', 'Complete the organisation profile.'));

  for (const packageId of agreement.packageIds) {
    const coordination = coordinationOf(packageOf(ctx, packageId));
    if (coordination.awardedSupplierId !== agreement.supplierId || ['DRAFT', 'REVIEW', 'CANCELLED', 'TERMINATED', 'CLOSED'].includes(coordination.lifecycle)) {
      findings.push(finding('AWARD_MISSING', coordination.code, `Package ${coordination.code} is not awarded to ${agreement.parties.supplier.legalName} (it is ${coordination.lifecycle.toLowerCase()}).`, 'Award the package to this organisation first.', [packageId]));
    }
  }
  const coverage = coverageNow(ctx, agreement.supplierId, agreement.packageIds, at);
  for (const packageId of agreement.packageIds) {
    if (!coverage.some((entry) => entry.packageId === packageId)) {
      findings.push(finding('SCOPE_NOT_ASSIGNED', coordinationOf(packageOf(ctx, packageId)).code, 'No issued scope of this package is assigned to the supplier to execute.', 'Issue the scope and assign the units the supplier executes.', [packageId]));
    }
  }

  for (const key of SECTION_KEYS) {
    const section = agreement.sections[key];
    if (section.applicable && section.lines.length === 0 && !['PARTIES', 'SCOPE', 'PROGRAMME', 'PRICE'].includes(key)) {
      findings.push(finding('SECTION_UNDECIDED', SECTION_TITLES[key], `“${SECTION_TITLES[key]}” has no content and no decision that it does not apply.`, 'Summarise what the terms say, or mark it not applicable with the reason.'));
    }
  }

  if (agreement.commitment) {
    const now = linksFor(ctx, { commitmentId: agreement.commitment.contractId }).commitment!;
    if (now.valueMinor !== agreement.contractSumMinor) {
      findings.push(finding('PRICE_MISMATCH', now.reference, `The agreement says ${money(agreement.contractSumMinor, agreement.currency)}; ${now.reference} says ${money(now.valueMinor, agreement.currency)}.`, 'Correct whichever is wrong.', [now.contractId]));
    }
  }
  if (agreement.contractDraft) {
    const draft = draftOf(ctx, agreement.contractDraft.draftId);
    if (draft.status !== 'APPROVED' && draft.status !== 'EXECUTED') {
      findings.push(finding('CONTRACT_NOT_APPROVED', draft.reference, `Contract draft ${draft.reference} is ${draft.status.toLowerCase().replace(/_/g, ' ')}.`, 'Approve the contract particulars in the Contracts Studio first.', [draft.id]));
    } else if (revisionHash(draft) !== agreement.contractDraft.revisionHash) {
      findings.push(finding('CONTRACT_DRAFT_CHANGED', draft.reference, `Contract draft ${draft.reference} has changed since this agreement was drafted from it.`, 'Amend the agreement so it names the approved revision.', [draft.id]));
    } else {
      const sum = draft.fields.contract_sum?.value ?? draft.fields.accepted_contract_amount?.value;
      if (sum !== undefined && Math.round(Number(sum) * minorPerMajor(draft.currency)) !== agreement.contractSumMinor) {
        findings.push(finding('PRICE_MISMATCH', draft.reference, `The approved particulars say ${draft.currency} ${sum}; the agreement says ${money(agreement.contractSumMinor, agreement.currency)}.`, 'The agreement carries the approved contract sum.', [draft.id]));
      }
      const contractor = draft.fields.contractor_legal_name?.value ?? draft.fields.subcontractor_legal_name?.value;
      if (contractor && contractor.trim().toLowerCase() !== agreement.parties.supplier.legalName.trim().toLowerCase()) {
        findings.push(finding('PARTY_MISMATCH', draft.reference, `The approved particulars name ${contractor}; the agreement is with ${agreement.parties.supplier.legalName}.`, 'The parties are the registered entities.', [draft.id]));
      }
    }
  }

  if (!agreement.annexes.some((annex) => annex.kind === 'CONDITIONS')) {
    findings.push(finding('CONDITIONS_MISSING', agreement.reference, 'No annex holds the conditions of contract — the agreement would be particulars without terms.', 'Add the conditions as an annex (kind CONDITIONS).'));
  }
  for (const annex of agreement.annexes) {
    if (!(await platform.evidence.holds(ctx.tenantId, annex.evidenceHash))) {
      findings.push(finding('ANNEX_NOT_HELD', annex.title, `“${annex.title}” is not held: the platform has no file with that hash.`, 'Upload the file, then name its hash.'));
    }
  }

  for (const party of [{ kind: 'HOST' as const, tenantId: ctx.tenantId }, { kind: 'SUPPLIER' as const, tenantId: ctx.tenantId, supplierId: agreement.supplierId }]) {
    const address = verifiedAddress(platform, party);
    if ('missing' in address) findings.push(finding('RECIPIENT_UNVERIFIED', party.kind === 'HOST' ? host.legalName : agreement.parties.supplier.legalName, address.missing, 'Save the main address and confirm it from the link sent to it.'));
  }

  findings.push(...authorityFindings(platform, ctx, agreement));
  for (const id of agreement.supplierSignatoryIds) {
    const entry = signatories(ctx).find((candidate) => candidate.id === id);
    if (entry && !(await platform.evidence.holds(ctx.tenantId, entry.evidenceHash))) {
      findings.push(finding('SIGNATORY_EVIDENCE_NOT_HELD', entry.name, `The evidence of ${entry.name}’s authority is named and its file is not held.`, 'Upload the evidence of authority.', [id]));
    }
  }
  if (levelOf(agreement) === 'ADVANCED') findings.push(...advancedFindings(platform, ctx, agreement));
  if (levelOf(agreement) === 'QUALIFIED' && !platform.qualifiedTrust.configured) {
    findings.push(finding('QUALIFIED_TRUST_UNCONFIGURED', agreement.reference, 'Qualified signatures are checked against the qualified trust services this deployment trusts, and none is configured.', 'Ask the operator to set QUALIFIED_TRUST_ANCHORS_PEM from the UK or EU trusted list, or draft it for advanced or simple signatures.'));
  }
  return findings;
}

/**
 * What an advanced signature needs before anybody is asked for one: the seal
 * the executed PDF will carry, and a passkey on every signatory's account —
 * found now, not by a signatory at the moment of signing.
 */
function advancedFindings(platform: Platform, ctx: EngineContext, agreement: SubcontractAgreement): Finding[] {
  const findings: Finding[] = [];
  if (!platform.seal.available) {
    findings.push(finding('SEAL_UNCONFIGURED', agreement.reference, 'Advanced signatures are completed by the platform’s seal on the executed PDF, and this deployment has no seal key and certificate configured.', 'Ask the operator to configure AGREEMENT_SEAL_KEY_PEM and AGREEMENT_SEAL_CERT_PEM, or draft it for simple electronic signatures.'));
  }
  const people: Array<{ userId: string; name: string }> = [{ userId: agreement.hostSignatoryUserId, name: agreement.hostSignatoryUserId }];
  for (const id of agreement.supplierSignatoryIds) {
    const entry = signatories(ctx).find((candidate) => candidate.id === id);
    if (entry?.status === 'BOUND' && entry.userId) people.push({ userId: entry.userId, name: entry.name });
  }
  for (const person of people) {
    if (passkeysFor(person.userId).length > 0) continue;
    let name = person.name;
    try {
      name = platform.user(person.userId).name;
    } catch {
      // A host signatory who is not a user is already a SIGNATORY_NOT_AUTHORISED finding.
    }
    findings.push(finding('SIGNATORY_NO_PASSKEY', name, `${name} has no passkey, and an advanced signature is made with the signatory’s own passkey.`, 'They add a passkey under Security (it takes a minute), then issue.', [person.userId]));
  }
  return findings;
}

/** Whether each named signatory's authority is current. */
export function authorityFindings(platform: Platform, ctx: EngineContext, agreement: Pick<SubcontractAgreement, 'hostSignatoryUserId' | 'hostSecondSignatoryUserId' | 'supplierSignatoryIds' | 'supplierId' | 'reference'>): Finding[] {
  const findings: Finding[] = [];
  const profile = issuerProfile(platform, ctx.tenantId);
  for (const userId of [agreement.hostSignatoryUserId, ...(agreement.hostSecondSignatoryUserId ? [agreement.hostSecondSignatoryUserId] : [])]) {
    if (!profile.signatories.some((entry) => entry.userId === userId && entry.documents.includes('contract'))) {
      findings.push(finding('SIGNATORY_NOT_AUTHORISED', userId, 'That person is not a signatory for contracts on the company’s organisation profile.', 'Name a contract signatory from the organisation profile, or add them there.'));
    }
  }
  for (const id of agreement.supplierSignatoryIds) {
    const entry = signatories(ctx).find((candidate) => candidate.id === id);
    if (!entry || entry.supplierId !== agreement.supplierId || entry.status !== 'BOUND') {
      findings.push(finding('SIGNATORY_NOT_AUTHORISED', entry?.name ?? id, entry?.status === 'REVOKED' ? `${entry.name}’s authority was revoked.` : `${entry?.name ?? id} has not accepted the signing invitation yet.`, entry?.status === 'REVOKED' ? 'Appoint a signatory with current authority.' : 'They accept the invitation sent to them; then issue.', [id]));
    }
  }
  return findings;
}

// --- Review --------------------------------------------------------------------

function move(ctx: EngineContext, agreement: SubcontractAgreement & { version_: number }, event: { eventType: string }, changes: Partial<SubcontractAgreement>, to: AgreementStatus, action: string, key?: { key: string; hash: string }, note?: string, evidenceRefs?: EntityRef[]): number {
  const next: SubcontractAgreement = {
    ...strip(agreement),
    ...changes,
    status: to,
    history: [...agreement.history, { at: new Date().toISOString(), by: ctx.auth.actorId, action, from: agreement.status, to, ...(note ? { note } : {}) }],
    commands: key ? { ...agreement.commands, [key.key]: key.hash } : agreement.commands,
  };
  write(ctx, { eventType: event.eventType, entity: AGREEMENT(agreement.id), nextState: next, ...(evidenceRefs ? { evidenceRefs } : {}) });
  return ctx.ledger.get(AGREEMENT(agreement.id))!.version;
}

/** Put a draft up for review, or return it to draft with a reason. */
export function reviewAgreement(ctx: EngineContext, agreementId: string, version: number, verb: 'submit' | 'return', input: { reason?: string }, idempotencyKey: string | undefined): { status: AgreementStatus; recordVersion: number; replayed: boolean } {
  requireCoordination(ctx);
  if (isSupplierCaller(ctx)) throw new ForbiddenError('The host reviews the agreement.', 'SUPPLIER_SCOPE');
  authorise(ctx, 'PROCUREMENT_AWARD', verb === 'submit' ? 'U' : 'A');
  const key = requireKey(idempotencyKey);
  const hash = payloadHash(`agreement.${verb}`, { agreementId, version, input });
  const agreement = revisionOf(ctx, agreementId, version);
  if (replayedTransition(agreement.commands, key, hash)) return { status: agreement.status, recordVersion: agreement.version_, replayed: true };
  requireVersion(ctx, AGREEMENT(agreement.id));
  if (verb === 'submit') {
    if (agreement.status !== 'DRAFT') throw new DomainError('AGREEMENT_STATE_CONFLICT', `Revision ${version} is ${agreement.status}; only a draft goes to review.`, 409);
    return { status: 'REVIEW', recordVersion: move(ctx, agreement, { eventType: 'SUBCONTRACT_AGREEMENT_SUBMITTED' }, { submittedBy: ctx.auth.actorId }, 'REVIEW', 'submit', { key, hash }), replayed: false };
  }
  if (agreement.status !== 'REVIEW') throw new DomainError('AGREEMENT_STATE_CONFLICT', `Revision ${version} is ${agreement.status}; only one in review is returned.`, 409);
  const reason = text(input.reason, 'reason', 10, 1000);
  return { status: 'DRAFT', recordVersion: move(ctx, agreement, { eventType: 'SUBCONTRACT_AGREEMENT_RETURNED' }, {}, 'DRAFT', 'return', { key, hash }, reason), replayed: false };
}

// --- Issue ---------------------------------------------------------------------

/** The blocks of the agreement document: particulars, summary, annex manifest and a field per signatory. */
export function agreementBlocks(agreement: SubcontractAgreement, projectName: string): DocumentBlock[] {
  const coverageRows = agreement.coverage.flatMap((entry) => entry.units.map((unit) => [entry.packageCode, `Revision ${entry.scopeRevision}`, unit.key]));
  const blocks: DocumentBlock[] = [
    { kind: 'HEADING', level: 2, text: 'Agreement' },
    {
      kind: 'KEY_VALUES',
      rows: [
        { label: 'Agreement', value: `${agreement.reference} — revision ${agreement.version}` },
        { label: 'Project', value: projectName },
        { label: 'Contract form', value: `${agreement.form.name}, ${agreement.form.edition}` },
        { label: 'Governing law', value: agreement.jurisdiction.replace(/_/g, ' ').toLowerCase().replace(/(^|\s)\S/g, (c) => c.toUpperCase()) },
        { label: 'Execution', value: agreement.executionProfile === 'DEED' ? 'As a deed' : 'Simple contract, signed electronically' },
      ],
    },
    { kind: 'HEADING', level: 2, text: 'Parties' },
    {
      kind: 'TABLE',
      headers: ['Party', 'Registered entity', 'Company number', 'Main address for notices and this agreement'],
      rows: [
        ['Contractor', agreement.parties.host.legalName, agreement.parties.host.registrationNo, agreement.recipients?.host.address ?? ''],
        ['Subcontractor', agreement.parties.supplier.legalName, agreement.parties.supplier.registrationNo, agreement.recipients?.supplier.address ?? ''],
      ],
    },
    { kind: 'HEADING', level: 2, text: 'Particulars' },
    {
      kind: 'KEY_VALUES',
      rows: [
        { label: 'Contract sum', value: money(agreement.contractSumMinor, agreement.currency) },
        { label: 'VAT', value: agreement.vatBasis },
        { label: 'Start', value: agreement.startOn },
        { label: 'Completion', value: agreement.finishOn },
        ...(agreement.commitment ? [{ label: 'Commitment', value: agreement.commitment.reference }] : []),
        ...(agreement.contractDraft ? [{ label: 'Approved particulars', value: `${agreement.contractDraft.reference} (${agreement.contractDraft.revisionHash.slice(0, 16)}…)` }] : []),
      ],
    },
    ...(agreement.amendments.length ? [{ kind: 'HEADING' as const, level: 3 as const, text: 'Amendments to the form' }, { kind: 'LIST' as const, ordered: true, items: agreement.amendments }] : []),
    { kind: 'HEADING', level: 2, text: 'Scope covered' },
    { kind: 'TABLE', caption: 'Work this agreement covers. Work not listed here is not covered and is not released under it.', headers: ['Package', 'Scope revision', 'Scope unit'], rows: coverageRows },
    { kind: 'HEADING', level: 2, text: 'Summary' },
    { kind: 'PARAGRAPH', text: 'This summary is an aid to review. It does not form part of the terms, which are the annexes below in their order of precedence.' },
  ];
  for (const key of SECTION_KEYS) {
    const section = agreement.sections[key];
    blocks.push({ kind: 'HEADING', level: 3, text: SECTION_TITLES[key] });
    if (!section.applicable) blocks.push({ kind: 'PARAGRAPH', text: `Not applicable: ${section.reason}` });
    else if (section.lines.length) blocks.push({ kind: 'LIST', ordered: false, items: section.lines });
    else blocks.push({ kind: 'PARAGRAPH', text: 'As set out in the particulars and scope above.' });
  }
  blocks.push(
    { kind: 'HEADING', level: 2, text: 'Annexes, in order of precedence' },
    { kind: 'TABLE', headers: ['Precedence', 'Annex', 'Kind', 'SHA-256'], rows: agreement.annexes.map((annex) => [String(annex.precedence), annex.title, annex.kind.toLowerCase(), annex.evidenceHash.replace(/^sha256:/, '')]) },
    { kind: 'HEADING', level: 2, text: agreement.executionProfile === 'DEED' ? 'Execution as a deed' : 'Execution' },
    ...(agreement.executionProfile === 'DEED'
      ? [{ kind: 'PARAGRAPH' as const, text: 'THIS AGREEMENT IS EXECUTED AS A DEED. Each party executes it under section 44 of the Companies Act 2006, by two authorised signatories or by a director in the presence of a witness who attests the signature, each signing with an advanced or qualified electronic signature. It is delivered as a deed by each party on the date on which the last party executes it, which the executed copy states.' }]
      : [{ kind: 'PARAGRAPH' as const, text: 'Each party signs by placing the scanned handwritten signature of its authorised signatory in its field, with the signatory’s explicit consent to this exact revision. The executed agreement is this document with every field filled.' }]),
  );
  for (const slot of agreement.slots) {
    const legalName = slot.party === 'HOST' ? agreement.parties.host.legalName : agreement.parties.supplier.legalName;
    const label = agreement.executionProfile === 'DEED' ? `Executed as a deed by ${legalName} acting by` : `Signed for ${legalName}`;
    blocks.push({ kind: 'SIGNATURE_FIELD', slotId: slot.slotId, label, signatory: slot.name, capacity: slot.witnessed ? `${slot.capacity}, in the presence of the witness` : slot.capacity, ...(slot.witnessed ? { witnessed: true } : {}) });
  }
  return blocks;
}

/** The pages and signature fields a rendition of this snapshot has. */
export function renderAgreement(snapshot: ExportDocument, fills?: Parameters<typeof renderPdf>[2]): { pdf: Buffer; pages: number; fields: FieldPlacement[] } {
  const fields: FieldPlacement[] = [];
  const pdf = Buffer.from(renderPdf(snapshot, undefined, { ...(fills ?? {}), fields }));
  const pages = (pdf.toString('latin1').match(/\/Type\s*\/Page(?![s\w])/g) ?? []).length;
  return { pdf, pages, fields };
}

/**
 * Issue the approved revision for signature.
 *
 * Re-checks everything under the command that issues, by somebody other than
 * the person who put it up for review. Freezes the coverage, the signatory
 * slots and both verified addresses into the revision, renders the one
 * authoritative PDF with a field per signatory, and keeps it — and the
 * snapshot it was rendered from, which finalisation renders again with the
 * signatures — as restricted evidence.
 */
export async function issueAgreement(platform: Platform, ctx: EngineContext, agreementId: string, version: number, idempotencyKey: string | undefined): Promise<{ status: AgreementStatus; pdfHash: string; signBy: string; recordVersion: number; replayed: boolean }> {
  requireCoordination(ctx);
  if (isSupplierCaller(ctx)) throw new ForbiddenError('The host issues the agreement.', 'SUPPLIER_SCOPE');
  authorise(ctx, 'PROCUREMENT_AWARD', 'A');
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('agreement.issue', { agreementId, version });
  const before = revisionOf(ctx, agreementId, version);
  if (replayedTransition(before.commands, key, hash)) return { status: before.status, pdfHash: before.issued!.pdfHash, signBy: before.issued!.signBy, recordVersion: before.version_, replayed: true };
  if (ctx.expectedVersion === undefined) throw new DomainError('PRECONDITION_REQUIRED', 'Send the version you read (If-Match), so this acts on what you saw and not on whatever it has become since.', 428);
  const expected = ctx.expectedVersion;
  if (before.status !== 'REVIEW') throw new DomainError('AGREEMENT_STATE_CONFLICT', `Revision ${version} is ${before.status}; a revision is issued from review.`, 409);
  if (before.submittedBy === ctx.auth.actorId) {
    throw blocked('ISSUE_BLOCKED', 'You put this revision up for review; issuing it needs somebody else with award approval.', [finding('APPROVER_REQUIRED', before.reference, 'The person who submitted the revision does not approve it.', 'Ask another person with award approval on this project.')], 403);
  }
  const at = new Date().toISOString();
  const findings = await issueFindings(platform, ctx, before, at);
  if (findings.length) throw blocked('ISSUE_BLOCKED', `Revision ${version} of ${before.reference} cannot be issued: ${findings.length} blocking finding${findings.length === 1 ? '' : 's'}.`, findings);

  // Everything after the checks is synchronous up to the store, and the record
  // is re-read after it: the precondition is asserted against what is there then.
  const host = verifiedAddress(platform, { kind: 'HOST', tenantId: ctx.tenantId }) as VerifiedAddress;
  const supplierAddress = verifiedAddress(platform, { kind: 'SUPPLIER', tenantId: ctx.tenantId, supplierId: before.supplierId }) as VerifiedAddress;
  const profile = issuerProfile(platform, ctx.tenantId);
  const hostUser = platform.user(before.hostSignatoryUserId);
  const secondHost = before.hostSecondSignatoryUserId ? platform.user(before.hostSecondSignatoryUserId) : undefined;
  const deed = before.executionProfile === 'DEED';
  const slots: SignatorySlot[] = [
    { slotId: 'HOST-1', party: 'HOST', userId: hostUser.id, name: hostUser.name, capacity: before.hostCapacity, authority: { kind: 'HOST_PROFILE', profileVersion: profile.version } },
    ...(secondHost ? [{ slotId: 'HOST-2', party: 'HOST' as const, userId: secondHost.id, name: secondHost.name, capacity: before.hostSecondCapacity ?? '', authority: { kind: 'HOST_PROFILE' as const, profileVersion: profile.version } }] : []),
    ...before.supplierSignatoryIds.map((id, index) => {
      const entry = signatories(ctx).find((candidate) => candidate.id === id)!;
      return { slotId: `SUPPLIER-${index + 1}`, party: 'SUPPLIER' as const, userId: entry.userId!, name: entry.name, capacity: entry.capacity, authority: { kind: 'SUPPLIER_SIGNATORY' as const, signatoryId: entry.id, version: ctx.ledger.get({ refType: 'AgreementSignatory', refId: entry.id })!.version } };
    }),
  ];
  // A deed: a party with one signatory executes by a director with an attesting witness (s44(2)(b)).
  if (deed) for (const slot of slots) if (slots.filter((other) => other.party === slot.party).length === 1) slot.witnessed = true;
  const frozen: SubcontractAgreement = {
    ...strip(before),
    parties: { host: hostParty(platform, ctx.tenantId), supplier: supplierParty(ctx, before.supplierId) },
    coverage: coverageNow(ctx, before.supplierId, before.packageIds, at),
    slots,
    recipients: { host, supplier: supplierAddress },
  };
  const projectName = String(ctx.ledger.get({ refType: 'Project', refId: ctx.projectId })?.state.name ?? ctx.projectId);
  const snapshot = platform.exports.document(ctx.auth, ctx.projectId, {
    title: 'Subcontract agreement',
    subtitle: `${frozen.reference} revision ${frozen.version} — ${frozen.parties.host.legalName} and ${frozen.parties.supplier.legalName}`,
    blocks: agreementBlocks(frozen, projectName),
    audience: 'SUPPLIER',
    format: 'PDF',
    correlationId: ctx.correlationId,
    preparedFor: frozen.parties.supplier.legalName,
  });
  const rendition = renderAgreement(snapshot);
  if (rendition.fields.length !== slots.length) throw new DomainError('AGREEMENT_RENDER_FAILED', 'The rendered agreement does not carry a field for every signatory.', 500);
  const snapshotBytes = Buffer.from(JSON.stringify(snapshot), 'utf8');
  const pdfHash = hashBytes(rendition.pdf);
  const snapshotHash = hashBytes(snapshotBytes);
  await platform.evidence.store(ctx.tenantId, pdfHash, rendition.pdf, 'application/pdf');
  await platform.evidence.store(ctx.tenantId, snapshotHash, snapshotBytes, 'application/json');

  const current = revisionOf(ctx, agreementId, version);
  if (current.version_ !== expected || current.status !== 'REVIEW') throw new DomainError('AGREEMENT_REVISION_STALE', 'The revision changed while it was being issued. Read it again.', 412);
  ctx.expectedVersion = expected;
  requireVersion(ctx, AGREEMENT(current.id));
  const pdfEvidence = registerEvidence(ctx, { type: 'SUBCONTRACT_AGREEMENT_ISSUED', hash: pdfHash, description: `${frozen.reference} revision ${frozen.version}, issued for signature`, linkedEntities: [AGREEMENT(current.id)] });
  const snapshotEvidence = registerEvidence(ctx, { type: 'SUBCONTRACT_AGREEMENT_SNAPSHOT', hash: snapshotHash, description: `${frozen.reference} revision ${frozen.version}, the frozen document it was rendered from`, linkedEntities: [AGREEMENT(current.id)] });
  const signBy = new Date(Date.parse(at) + config.agreements.signingDays * 86_400_000).toISOString();
  const recordVersion = move(ctx, { ...frozen, version_: current.version_ }, { eventType: 'SUBCONTRACT_AGREEMENT_ISSUED' }, {
    issued: { pdfHash, pdfBytes: rendition.pdf.length, snapshotHash, documentReference: snapshot.reference, pages: rendition.pages, fields: rendition.fields, issuedAt: at, issuedBy: ctx.auth.actorId, signBy, consentTextVersion: CONSENT_TEXT_VERSION },
  }, 'ISSUED_FOR_SIGNATURE', 'issue', { key, hash }, undefined, [pdfEvidence, snapshotEvidence]);
  await tellSignatories(platform, ctx, frozen, projectName, signBy);
  return { status: 'ISSUED_FOR_SIGNATURE', pdfHash, signBy, recordVersion, replayed: false };
}

/**
 * The signing tasks: each signatory is told there is an agreement waiting for
 * them, through the platform's notification outbox (in-app and e-mail, at the
 * address their account holds). A notice that cannot be sent does not undo
 * the issue — the agreement is in their My Work or on the Agreements card
 * either way.
 */
async function tellSignatories(platform: Platform, ctx: EngineContext, agreement: SubcontractAgreement, projectName: string, signBy: string): Promise<void> {
  const recipients = agreement.slots.map((slot) => platform.user(slot.userId)).map((user) => ({ id: user.id, name: user.name, email: user.email, tenantId: user.tenantId }));
  try {
    await notify(platform, {
      code: 'contract.pending_signature',
      recipients,
      payload: {
        item: `${agreement.reference} revision ${agreement.version} — ${projectName}`,
        title: `${agreement.reference} revision ${agreement.version} is ready for your signature`,
        project: projectName,
        projectId: ctx.projectId,
        agreementId: agreement.agreementId,
        version: agreement.version,
        detail: `Between ${agreement.parties.host.legalName} and ${agreement.parties.supplier.legalName}. Sign by ${signBy.slice(0, 10)}. Open My Work → Agreements to sign (or, for the host, Coordination → Agreements).`,
        actionUrl: '/app/mywork',
        actionLabel: 'Open it',
      },
      branding: platform.exports.brandingIfConfigured(ctx.tenantId, ctx.projectId) ?? PLATFORM_BRANDING,
      actorId: ctx.auth.actorId,
      correlationId: ctx.correlationId,
    });
  } catch (error) {
    process.stderr.write(`[agreements] signatories not notified for ${agreement.id}: ${error instanceof Error ? error.message : String(error)}\n`);
  }
}

// --- Revise, void, expire ------------------------------------------------------

/**
 * Start the next revision. Content is copied into a new DRAFT; the revision it
 * replaces, if it was out for signature, is superseded at once — its
 * signatures stay on the record and nothing more can be signed on it. An
 * executed revision keeps covering its scope until the new one executes.
 */
export function reviseAgreement(ctx: EngineContext, agreementId: string, version: number, input: { reason: string }, idempotencyKey: string | undefined): { agreementId: string; version: number; replayed: boolean } {
  requireCoordination(ctx);
  if (isSupplierCaller(ctx)) throw new ForbiddenError('The host revises the agreement.', 'SUPPLIER_SCOPE');
  authorise(ctx, 'PROCUREMENT_AWARD', 'C');
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('agreement.revise', { agreementId, version, input });
  const old = revisionOf(ctx, agreementId, version);
  const existing = revisionsOfAgreement(ctx, agreementId).find((entry) => entry.supersedes === old.id);
  if (existing && existing.createdBy.key === key) {
    if (existing.createdBy.hash !== hash) throw new DomainError('IDEMPOTENCY_CONFLICT', 'That Idempotency-Key was already used for a different request. Use a new key for a new request.', 409);
    return { agreementId, version: existing.version, replayed: true };
  }
  requireVersion(ctx, AGREEMENT(old.id));
  if (existing) throw new DomainError('AGREEMENT_ALREADY_REVISED', `Revision ${version} already has a successor (revision ${existing.version}).`, 409);
  if (!['ISSUED_FOR_SIGNATURE', 'PARTIALLY_SIGNED', 'EXECUTED', 'DECLINED', 'EXPIRED'].includes(old.status)) {
    throw new DomainError('AGREEMENT_STATE_CONFLICT', `Revision ${version} is ${old.status}. ${old.status === 'DRAFT' || old.status === 'REVIEW' ? 'Amend the draft instead.' : 'It cannot be revised.'}`, 409);
  }
  if (old.status === 'EXECUTED' && old.route === 'HISTORIC') throw new DomainError('AGREEMENT_STATE_CONFLICT', 'A verified historic contract is varied by a new agreement, not revised in the platform.', 409);
  const reason = text(input.reason, 'reason', 10, 1000);
  const latest = revisionsOfAgreement(ctx, agreementId).at(-1)!;
  if (latest.version !== old.version) throw new DomainError('AGREEMENT_REVISION_STALE', `Revision ${version} is not the latest; revision ${latest.version} is.`, 412);
  const at = new Date().toISOString();
  const nextVersion = old.version + 1;
  const next: SubcontractAgreement = {
    ...strip(old),
    id: `${agreementId}-v${nextVersion}`,
    version: nextVersion,
    status: 'DRAFT',
    route: 'ELECTRONIC',
    coverage: [],
    slots: [],
    signatures: [],
    deliveries: [],
    queries: [],
    supersedes: old.id,
    history: [{ at, by: ctx.auth.actorId, action: 'revise', to: 'DRAFT', note: reason }],
    draftedBy: ctx.auth.actorId,
    draftedAt: at,
    createdBy: { key, hash },
    commands: {},
  };
  for (const field of ['recipients', 'issued', 'finalisation', 'final', 'instrument', 'declined', 'voided', 'dispute', 'supersededBy', 'submittedBy'] as const) delete next[field];
  write(ctx, { eventType: 'SUBCONTRACT_AGREEMENT_DRAFTED', entity: AGREEMENT(next.id), nextState: next });
  // Out for signature: superseded now, so nobody signs terms no longer on offer.
  const open = SIGNABLE.includes(old.status);
  move(ctx, old, { eventType: 'SUBCONTRACT_AGREEMENT_REVISED' }, { supersededBy: next.id }, open ? 'SUPERSEDED' : old.status, 'revise', { key, hash }, reason);
  return { agreementId, version: nextVersion, replayed: false };
}

/** Withdraw a revision that has not executed. Its record and any signatures stay. */
export function voidAgreement(ctx: EngineContext, agreementId: string, version: number, input: { reason: string }, idempotencyKey: string | undefined): { status: AgreementStatus; replayed: boolean } {
  requireCoordination(ctx);
  if (isSupplierCaller(ctx)) throw new ForbiddenError('The host voids the agreement.', 'SUPPLIER_SCOPE');
  authorise(ctx, 'PROCUREMENT_AWARD', 'A');
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('agreement.void', { agreementId, version, input });
  const agreement = revisionOf(ctx, agreementId, version);
  if (replayedTransition(agreement.commands, key, hash)) return { status: agreement.status, replayed: true };
  requireVersion(ctx, AGREEMENT(agreement.id));
  if (!['DRAFT', 'REVIEW', 'ISSUED_FOR_SIGNATURE', 'PARTIALLY_SIGNED', 'DECLINED', 'EXPIRED'].includes(agreement.status)) {
    throw new DomainError('AGREEMENT_STATE_CONFLICT', agreement.status === 'EXECUTED' ? 'An executed agreement is not voided here; dispute its coverage, or bring it to an end under its own terms.' : `Revision ${version} is ${agreement.status}.`, 409);
  }
  const reason = text(input.reason, 'reason', 10, 1000);
  move(ctx, agreement, { eventType: 'SUBCONTRACT_AGREEMENT_VOIDED' }, { voided: { by: ctx.auth.actorId, at: new Date().toISOString(), reason } }, 'VOID', 'void', { key, hash }, reason);
  return { status: 'VOID', replayed: false };
}

/** Revisions whose signing window closed with signatures still outstanding. Run by the sweep, and lazily on read. */
export function expireLapsed(ctx: EngineContext, at = new Date().toISOString()): number {
  let expired = 0;
  for (const agreement of agreements(ctx)) {
    if (!SIGNABLE.includes(agreement.status) || !agreement.issued || agreement.issued.signBy > at) continue;
    move(ctx, agreement, { eventType: 'SUBCONTRACT_AGREEMENT_EXPIRED' }, {}, 'EXPIRED', 'expire', undefined, `Not signed by ${agreement.issued.signBy}`);
    expired += 1;
  }
  return expired;
}

// --- The supplier's side: query and decline --------------------------------------

function assertSupplierParty(ctx: EngineContext, agreement: SubcontractAgreement): void {
  requireCoordination(ctx);
  if (!isSupplierCaller(ctx)) throw new ForbiddenError('A query or a refusal comes from the supplier the agreement is with.', 'HOST_SCOPE');
  if (!supplierMaySee(ctx, agreement)) throw new DomainError('AGREEMENT_NOT_FOUND', 'No such agreement revision on this project.', 404);
}

/** The supplier asks about the terms. The revision stays open; a change to the terms is a new revision. */
export function queryAgreement(ctx: EngineContext, agreementId: string, version: number, input: { text: string }, idempotencyKey: string | undefined): { queryId: string; replayed: boolean } {
  const agreement = revisionOf(ctx, agreementId, version);
  assertSupplierParty(ctx, agreement);
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('agreement.query', { agreementId, version, input });
  if (replayedTransition(agreement.commands, key, hash)) return { queryId: agreement.queries.at(-1)!.queryId, replayed: true };
  if (!SIGNABLE.includes(agreement.status)) throw new DomainError('AGREEMENT_STATE_CONFLICT', `Revision ${version} is ${agreement.status}; it is not open for comment.`, 409);
  const queryId = `Q-${agreement.queries.length + 1}`;
  move(ctx, agreement, { eventType: 'SUBCONTRACT_AGREEMENT_QUERIED' }, { queries: [...agreement.queries, { queryId, by: ctx.auth.actorId, at: new Date().toISOString(), text: text(input.text, 'text', 10, 4000) }] }, agreement.status, 'query', { key, hash });
  return { queryId, replayed: false };
}

/** The host answers a query. A change to the terms is made by revising, not by the answer. */
export function answerQuery(ctx: EngineContext, agreementId: string, version: number, queryId: string, input: { answer: string }): { queryId: string } {
  requireCoordination(ctx);
  if (isSupplierCaller(ctx)) throw new ForbiddenError('The host answers a query.', 'SUPPLIER_SCOPE');
  authorise(ctx, 'PROCUREMENT_AWARD', 'U');
  const agreement = revisionOf(ctx, agreementId, version);
  const query = agreement.queries.find((entry) => entry.queryId === queryId);
  if (!query) throw new DomainError('QUERY_NOT_FOUND', 'No such query on this revision.', 404);
  if (query.answer) throw new DomainError('QUERY_ANSWERED', 'That query has been answered.', 409);
  const answer = text(input.answer, 'answer', 5, 4000);
  move(ctx, agreement, { eventType: 'SUBCONTRACT_AGREEMENT_QUERY_ANSWERED' }, { queries: agreement.queries.map((entry) => (entry.queryId === queryId ? { ...entry, answer, answeredBy: ctx.auth.actorId, answeredAt: new Date().toISOString() } : entry)) }, agreement.status, 'answer');
  return { queryId };
}

/** The supplier declines to sign, with its reasons. The host revises, or voids. */
export function declineAgreement(ctx: EngineContext, agreementId: string, version: number, input: { reason: string }, idempotencyKey: string | undefined): { status: AgreementStatus; replayed: boolean } {
  const agreement = revisionOf(ctx, agreementId, version);
  assertSupplierParty(ctx, agreement);
  if (!callerSignatories(ctx).some((entry) => entry.supplierId === agreement.supplierId)) throw new ForbiddenError('Only the supplier’s signatory declines the agreement for it.', 'SIGNATORY_NOT_AUTHORISED');
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('agreement.decline', { agreementId, version, input });
  if (replayedTransition(agreement.commands, key, hash)) return { status: agreement.status, replayed: true };
  if (!SIGNABLE.includes(agreement.status)) throw new DomainError('AGREEMENT_STATE_CONFLICT', `Revision ${version} is ${agreement.status}; it is not open for signature.`, 409);
  const reason = text(input.reason, 'reason', 10, 2000);
  move(ctx, agreement, { eventType: 'SUBCONTRACT_AGREEMENT_DECLINED' }, { declined: { by: ctx.auth.actorId, at: new Date().toISOString(), reason } }, 'DECLINED', 'decline', { key, hash }, reason);
  return { status: 'DECLINED', replayed: false };
}

// --- Coverage: dispute, restore, and the instrument executed outside --------------

/** Mark an executed agreement's coverage as disputed: its work is not released until restored. */
export function disputeCoverage(ctx: EngineContext, agreementId: string, version: number, input: { reason: string }): { disputed: true } {
  requireCoordination(ctx);
  if (isSupplierCaller(ctx)) throw new ForbiddenError('The host records a dispute over coverage.', 'SUPPLIER_SCOPE');
  authorise(ctx, 'PROCUREMENT_AWARD', 'A');
  const agreement = revisionOf(ctx, agreementId, version);
  if (agreement.status !== 'EXECUTED') throw new DomainError('AGREEMENT_STATE_CONFLICT', 'Only an executed agreement’s coverage is disputed.', 409);
  if (agreement.dispute && !agreement.dispute.restored) throw new DomainError('AGREEMENT_DISPUTED', 'Its coverage is already disputed.', 409);
  const reason = text(input.reason, 'reason', 10, 1000);
  move(ctx, agreement, { eventType: 'AGREEMENT_COVERAGE_DISPUTED' }, { dispute: { by: ctx.auth.actorId, at: new Date().toISOString(), reason } }, 'EXECUTED', 'dispute', undefined, reason);
  return { disputed: true };
}

export function restoreCoverage(ctx: EngineContext, agreementId: string, version: number, input: { reason: string }): { restored: true } {
  requireCoordination(ctx);
  if (isSupplierCaller(ctx)) throw new ForbiddenError('The host restores coverage.', 'SUPPLIER_SCOPE');
  authorise(ctx, 'PROCUREMENT_AWARD', 'A');
  const agreement = revisionOf(ctx, agreementId, version);
  if (!agreement.dispute || agreement.dispute.restored) throw new DomainError('AGREEMENT_NOT_DISPUTED', 'Its coverage is not disputed.', 409);
  if (agreement.dispute.by === ctx.auth.actorId) throw new ForbiddenError('Somebody other than the person who raised the dispute restores the coverage.', 'APPROVER_REQUIRED');
  const reason = text(input.reason, 'reason', 10, 1000);
  move(ctx, agreement, { eventType: 'AGREEMENT_COVERAGE_RESTORED' }, { dispute: { ...agreement.dispute, restored: { by: ctx.auth.actorId, at: new Date().toISOString(), reason } } }, 'EXECUTED', 'restore', undefined, reason);
  return { restored: true };
}

/**
 * An agreement executed outside the platform, in two acts by two people.
 *
 * **Record** (award update authority): the instrument is named by the hash of
 * its file, which registers it as restricted evidence so its bytes can be
 * stored against it, and the scope it covers is stated. **Verify** (award
 * approval, somebody else): once the platform holds the file, an authorised
 * reviewer confirms it is the executed instrument for exactly that scope, and
 * only then does it count as executed.
 *
 * Two routes. **ALTERNATIVE**: a revision the platform cannot execute (a deed,
 * an unsupported jurisdiction), approved in review and executed on paper or by
 * another provider. **HISTORIC**: a contract executed before the platform,
 * brought in during migration as a new agreement against the exact scope the
 * reviewer confirms it covers.
 */
export type InstrumentInput =
  | { route: 'ALTERNATIVE'; agreementId: string; version: number; evidenceHash: string; executedOn: string; note: string }
  | ({ route: 'HISTORIC'; evidenceHash: string; executedOn: string; note: string } & Omit<AgreementDraftInput, 'hostSignatoryUserId' | 'hostCapacity' | 'supplierSignatoryIds' | 'annexes' | 'sections'> & { scopeKeys?: Record<string, string[]> });

export function recordExecutedInstrument(platform: Platform, ctx: EngineContext, input: InstrumentInput, idempotencyKey: string | undefined): { agreementId: string; version: number; status: AgreementStatus; replayed: boolean } {
  requireCoordination(ctx);
  if (isSupplierCaller(ctx)) throw new ForbiddenError('The host records an executed instrument.', 'SUPPLIER_SCOPE');
  authorise(ctx, 'PROCUREMENT_AWARD', 'U');
  const key = requireKey(idempotencyKey);
  const hash = payloadHash(`agreement.instrument.${input?.route}`, input);
  const evidenceHash = String(input?.evidenceHash ?? '');
  if (!HASH.test(evidenceHash)) throw new DomainError('FIELD_INVALID', 'evidenceHash is the sha256: hash of the executed instrument.', 422, [{ field: 'evidenceHash', message: 'Not a hash' }]);
  const executedOn = DATE(input.executedOn, 'executedOn');
  if (executedOn > new Date().toISOString().slice(0, 10)) throw new DomainError('FIELD_INVALID', 'An instrument is not executed in the future.', 422, [{ field: 'executedOn', message: 'In the future' }]);
  const note = text(input.note, 'note', 10, 2000);
  const at = new Date().toISOString();
  const instrumentOf = (agreementRef: EntityRef, reference: string): NonNullable<SubcontractAgreement['instrument']> => {
    const evidence = registerEvidence(ctx, { type: 'SUBCONTRACT_AGREEMENT_EXECUTED', hash: evidenceHash, description: `${reference}, executed outside the platform on ${executedOn}`, linkedEntities: [agreementRef] });
    return { evidenceHash, evidenceId: evidence.refId, executedOn, recordedBy: ctx.auth.actorId, recordedAt: at, note };
  };

  if (input.route === 'ALTERNATIVE') {
    const agreement = revisionOf(ctx, input.agreementId, Number(input.version));
    if (replayedTransition(agreement.commands, key, hash)) return { agreementId: agreement.agreementId, version: agreement.version, status: agreement.status, replayed: true };
    if (agreement.status !== 'REVIEW') throw new DomainError('AGREEMENT_STATE_CONFLICT', `Revision ${agreement.version} is ${agreement.status}; the executed instrument is recorded against a revision approved in review.`, 409);
    if (executionRoute(agreement.jurisdiction, agreement.executionProfile, levelOf(agreement), agreement.scotsLaw).route === 'ELECTRONIC') throw new DomainError('ROUTE_ELECTRONIC', 'This form is executed in the platform. Issue it for signature.', 409);
    if (agreement.instrument && !agreement.instrument.verifiedBy) throw new DomainError('INSTRUMENT_RECORDED', 'An instrument is already recorded and waiting to be verified.', 409);
    move(ctx, agreement, { eventType: 'SUBCONTRACT_AGREEMENT_AMENDED' }, { route: 'ALTERNATIVE', instrument: instrumentOf(AGREEMENT(agreement.id), agreement.reference) }, 'REVIEW', 'record-instrument', { key, hash }, note);
    return { agreementId: agreement.agreementId, version: agreement.version, status: 'REVIEW', replayed: false };
  }
  if (input.route !== 'HISTORIC') throw new DomainError('FIELD_INVALID', 'route is ALTERNATIVE or HISTORIC.', 422, [{ field: 'route', message: 'ALTERNATIVE or HISTORIC' }]);

  // HISTORIC: a new agreement, its scope stated now and verified next.
  const earlier = replayedCreation(agreements(ctx), key, hash);
  if (earlier) return { agreementId: earlier.agreementId, version: earlier.version, status: earlier.status, replayed: true };
  const supplier = ctx.ledger.get({ refType: 'Supplier', refId: String(input.supplierId ?? '') });
  if (!supplier || supplier.state.tenantId !== ctx.tenantId) throw new DomainError('SUPPLIER_NOT_FOUND', 'That organisation is not on the supply-chain register.', 404, [{ field: 'supplierId', message: 'Not on the register' }]);
  const packageIds = [...new Set((input.packageIds ?? []).map(String))];
  if (packageIds.length === 0) throw new DomainError('FIELD_INVALID', 'Name the packages the contract covers.', 422, [{ field: 'packageIds', message: 'At least one' }]);
  for (const packageId of packageIds) coordinationOf(packageOf(ctx, packageId));
  // The reviewer names the exact units the contract covers; unnamed means every unit the supplier executes now.
  const coverage = coverageNow(ctx, supplier.refId, packageIds, at).map((entry) => {
    const named = input.scopeKeys?.[entry.packageId];
    if (!named) return entry;
    const unknown = named.filter((keyName) => !entry.units.some((unit) => unit.key === keyName));
    if (unknown.length) throw new DomainError('SCOPE_UNIT_UNKNOWN', `${unknown.join(', ')} ${unknown.length === 1 ? 'is' : 'are'} not issued scope of ${entry.packageCode} executed by this supplier.`, 422, [{ field: `scopeKeys.${entry.packageId}`, message: 'Not in the scope' }]);
    return { ...entry, units: entry.units.filter((unit) => named.includes(unit.key)) };
  }).filter((entry) => entry.units.length);
  if (coverage.length === 0) throw new DomainError('SCOPE_NOT_ASSIGNED', 'None of the issued scope of those packages is assigned to this supplier to execute.', 422);
  const sum = Number(input.contractSumMinor);
  if (!Number.isSafeInteger(sum) || sum <= 0) throw new DomainError('FIELD_INVALID', 'contractSumMinor is the contract sum in minor units, above zero.', 422, [{ field: 'contractSumMinor', message: 'A positive whole number' }]);
  if (!(JURISDICTIONS as readonly string[]).includes(input.jurisdiction)) throw new DomainError('FIELD_INVALID', `jurisdiction is one of ${JURISDICTIONS.join(', ')}.`, 422, [{ field: 'jurisdiction', message: 'Unknown' }]);
  if (!(EXECUTION_PROFILES as readonly string[]).includes(input.executionProfile)) throw new DomainError('FIELD_INVALID', `executionProfile is one of ${EXECUTION_PROFILES.join(', ')}.`, 422, [{ field: 'executionProfile', message: 'Unknown' }]);
  const agreementId = `AGR-${ulid()}`;
  const reference = `SA-${String(new Set(agreements(ctx).map((entry) => entry.agreementId)).size + 1).padStart(4, '0')}`;
  const sections = {} as Record<SectionKey, AgreementSection>;
  for (const sectionKey of SECTION_KEYS) sections[sectionKey] = { applicable: false, lines: [], reason: 'Executed outside the platform; the terms are the instrument.' };
  const id = `${agreementId}-v1`;
  const state: SubcontractAgreement = {
    id,
    agreementId,
    reference,
    version: 1,
    projectId: ctx.projectId,
    hostTenantId: ctx.tenantId,
    supplierId: supplier.refId,
    status: 'REVIEW',
    route: 'HISTORIC',
    form: { name: text(input.form?.name, 'form.name', 2, 160), edition: text(input.form?.edition, 'form.edition', 1, 60) },
    jurisdiction: input.jurisdiction,
    executionProfile: input.executionProfile,
    amendments: [],
    contractSumMinor: sum,
    currency: String(input.currency ?? ctx.ledger.get({ refType: 'Project', refId: ctx.projectId })?.state.currency ?? 'GBP').toUpperCase(),
    vatBasis: text(input.vatBasis, 'vatBasis', 2, 300),
    startOn: DATE(input.startOn, 'startOn'),
    finishOn: DATE(input.finishOn, 'finishOn'),
    packageIds,
    parties: { host: hostParty(platform, ctx.tenantId), supplier: supplierParty(ctx, supplier.refId) },
    coverage,
    sections,
    annexes: [],
    hostSignatoryUserId: ctx.auth.actorId,
    hostCapacity: 'Not signed in the platform',
    supplierSignatoryIds: [],
    slots: [],
    signatures: [],
    deliveries: [],
    queries: [],
    history: [{ at, by: ctx.auth.actorId, action: 'record-historic', to: 'REVIEW', note }],
    draftedBy: ctx.auth.actorId,
    draftedAt: at,
    submittedBy: ctx.auth.actorId,
    createdBy: { key, hash },
    commands: {},
  };
  state.instrument = instrumentOf(AGREEMENT(id), reference);
  write(ctx, { eventType: 'SUBCONTRACT_AGREEMENT_DRAFTED', entity: AGREEMENT(id), nextState: state });
  return { agreementId, version: 1, status: 'REVIEW', replayed: false };
}

/**
 * Verify a recorded instrument: the file is held, the reviewer is not the
 * person who recorded it, and (for a revision approved here) nothing has moved
 * since. Only then is the agreement executed and its scope covered.
 */
export async function verifyExecutedInstrument(platform: Platform, ctx: EngineContext, agreementId: string, version: number, input: { note: string }): Promise<{ status: AgreementStatus }> {
  requireCoordination(ctx);
  if (isSupplierCaller(ctx)) throw new ForbiddenError('The host verifies an executed instrument.', 'SUPPLIER_SCOPE');
  authorise(ctx, 'PROCUREMENT_AWARD', 'A');
  const note = text(input?.note, 'note', 10, 2000);
  const agreement = revisionOf(ctx, agreementId, version);
  const instrument = agreement.instrument;
  if (agreement.status !== 'REVIEW' || !instrument || instrument.verifiedBy) throw new DomainError('AGREEMENT_STATE_CONFLICT', `Revision ${version} has no recorded instrument waiting to be verified.`, 409);
  if (instrument.recordedBy === ctx.auth.actorId || agreement.submittedBy === ctx.auth.actorId) throw new ForbiddenError('Somebody other than the person who recorded or submitted it verifies the instrument.', 'APPROVER_REQUIRED');
  if (!(await platform.evidence.holds(ctx.tenantId, instrument.evidenceHash))) throw new DomainError('INSTRUMENT_NOT_HELD', 'The platform does not hold the instrument’s file yet. Upload it, read it, then verify.', 409);
  const at = new Date().toISOString();
  let coverage = agreement.coverage;
  if (agreement.route === 'ALTERNATIVE') {
    const findings = (await issueFindings(platform, ctx, agreement, at)).filter((entry) => !['ROUTE_NOT_ELECTRONIC', 'SIGNATORY_NOT_AUTHORISED', 'SIGNATORY_EVIDENCE_NOT_HELD', 'RECIPIENT_UNVERIFIED', 'SEAL_UNCONFIGURED', 'SIGNATORY_NO_PASSKEY'].includes(entry.code));
    if (findings.length) throw blocked('INSTRUMENT_BLOCKED', `Revision ${version} cannot be recorded as executed: ${findings.length} blocking finding${findings.length === 1 ? '' : 's'}.`, findings);
    coverage = coverageNow(ctx, agreement.supplierId, agreement.packageIds, at);
  }
  const current = revisionOf(ctx, agreementId, version);
  if (current.version_ !== agreement.version_) throw new DomainError('AGREEMENT_REVISION_STALE', 'The revision changed while it was being verified. Read it again.', 412);
  const filed = fileContract(ctx, current, { fileHash: instrument.evidenceHash, executedVia: 'OUTSIDE_PLATFORM', evidence: { refType: 'EvidenceItem', refId: instrument.evidenceId } });
  move(ctx, current, { eventType: 'AGREEMENT_EXECUTED' }, { coverage, filed, instrument: { ...instrument, verifiedBy: ctx.auth.actorId, verifiedAt: at, verificationNote: note } }, 'EXECUTED', 'verify-instrument', undefined, note, [{ refType: 'EvidenceItem', refId: instrument.evidenceId }]);
  supersedePrevious(ctx, current);
  return { status: 'EXECUTED' };
}

// --- The CDE's contracts area ------------------------------------------------------

/**
 * An executed agreement as filed in the common data environment.
 *
 * The CDE's design-information register (`domain/cde.ts`) is read by every
 * trade on the project, so an executed subcontract cannot go there without one
 * supplier reading another's price. It is filed instead in the CDE's contracts
 * area: the same discipline — one reference, numbered revisions, a published
 * container holding the file by its hash, the previous revision superseded in
 * the same act — under the access an agreement already has: the host's award
 * readers (PROCUREMENT_AWARD R at COMMERCIAL_L3) and the supplier it binds.
 * Nobody else sees that a container exists.
 *
 * Filing is part of execution, not a step after it: the container is written
 * before the revision is recorded as executed, so a revision that is executed
 * is always filed.
 */
export type ContractContainer = {
  containerId: string;
  projectId: string;
  kind: 'CONTRACT';
  reference: string;
  revision: number;
  title: string;
  state: 'PUBLISHED' | 'SUPERSEDED';
  /** The executed PDF, or the instrument executed outside the platform. */
  fileHash: string;
  executedVia: 'PLATFORM' | 'OUTSIDE_PLATFORM';
  /** What the container holds: the executed document and every annex, each by hash. */
  contents: Array<{ role: 'EXECUTED' | 'SIGNATURES' | 'ANNEX'; title: string; hash: string }>;
  agreement: { agreementId: string; version: number; recordId: string };
  supplierId: string;
  parties: { host: string; supplier: string };
  filedAt: string;
  filedBy: string;
  supersededAt?: string;
  supersededByRevision?: number;
};

export const CONTRACT_CONTAINER = (containerId: string): EntityRef => ({ refType: 'ContractContainer', refId: containerId });

/** Called by the two acts that execute a revision; each has already authorised its caller. */
export function fileContract(ctx: EngineContext, agreement: SubcontractAgreement, file: { fileHash: string; executedVia: ContractContainer['executedVia']; evidence: EntityRef; signatures?: { hash: string; filename: string } }): { containerId: string; filedAt: string } {
  const containerId = `CTR-${agreement.id}`;
  const filedAt = new Date().toISOString();
  const container: ContractContainer = {
    containerId,
    projectId: agreement.projectId,
    kind: 'CONTRACT',
    reference: agreement.reference,
    revision: agreement.version,
    title: `${agreement.form.name} — ${agreement.parties.supplier.legalName}`,
    state: 'PUBLISHED',
    fileHash: file.fileHash,
    executedVia: file.executedVia,
    contents: [
      { role: 'EXECUTED', title: `${agreement.reference} revision ${agreement.version}, executed`, hash: file.fileHash },
      ...(file.signatures ? [{ role: 'SIGNATURES' as const, title: `${file.signatures.filename} — the issued PDF and its qualified signatures`, hash: file.signatures.hash }] : []),
      ...agreement.annexes.map((annex) => ({ role: 'ANNEX' as const, title: annex.title, hash: annex.evidenceHash }))],
    agreement: { agreementId: agreement.agreementId, version: agreement.version, recordId: agreement.id },
    supplierId: agreement.supplierId,
    parties: { host: agreement.parties.host.legalName, supplier: agreement.parties.supplier.legalName },
    filedAt,
    filedBy: ctx.auth.actorId,
  };
  for (const record of ctx.ledger.list(ctx.projectId, 'ContractContainer')) {
    const earlier = record.state as unknown as ContractContainer;
    if (earlier.agreement.agreementId !== agreement.agreementId || earlier.state !== 'PUBLISHED' || earlier.revision >= agreement.version) continue;
    write(ctx, { eventType: 'CONTRACT_CONTAINER_SUPERSEDED', entity: CONTRACT_CONTAINER(earlier.containerId), nextState: { ...earlier, state: 'SUPERSEDED', supersededAt: filedAt, supersededByRevision: agreement.version } });
  }
  write(ctx, { eventType: 'CONTRACT_CONTAINER_FILED', entity: CONTRACT_CONTAINER(containerId), nextState: container, evidenceRefs: [file.evidence, AGREEMENT(agreement.id)] });
  return { containerId, filedAt };
}

/**
 * The CDE's contracts area as the caller may see it: every container to the
 * host's award readers, only its own to a supplier party, and a refusal to
 * anyone else on the host's side (a design-only role reads the design register,
 * not this).
 */
export function contractRegister(ctx: EngineContext): { contracts: ContractContainer[]; viewer: 'HOST' | 'SUPPLIER' } {
  const all = ctx.ledger.list(ctx.projectId, 'ContractContainer').map((record) => record.state as unknown as ContractContainer);
  const order = (a: ContractContainer, b: ContractContainer) => a.reference.localeCompare(b.reference) || b.revision - a.revision;
  if (isSupplierCaller(ctx)) {
    const visible = all.filter((container) => {
      const record = ctx.ledger.get(AGREEMENT(container.agreement.recordId));
      return record ? supplierMaySee(ctx, record.state as unknown as SubcontractAgreement) : false;
    });
    return { contracts: visible.sort(order), viewer: 'SUPPLIER' };
  }
  authorise(ctx, 'PROCUREMENT_AWARD', 'R', { dataSensitivity: 'COMMERCIAL_L3' });
  return { contracts: all.sort(order), viewer: 'HOST' };
}

/** When a revision executes, the executed one it replaces stops covering: it is superseded. */
export function supersedePrevious(ctx: EngineContext, executed: SubcontractAgreement): void {
  if (!executed.supersedes) return;
  const previous = ctx.ledger.get(AGREEMENT(executed.supersedes));
  if (!previous || previous.state.status !== 'EXECUTED') return;
  move(ctx, { ...(previous.state as unknown as SubcontractAgreement), version_: previous.version }, { eventType: 'SUBCONTRACT_AGREEMENT_REVISED' }, {}, 'SUPERSEDED', 'superseded', undefined, `Replaced by revision ${executed.version}, executed`);
}

// --- The gate ----------------------------------------------------------------------

/** Agreements whose coverage counts now: executed, and not disputed. */
export function liveCoverage(ctx: EngineContext, supplierId: string): Array<SubcontractAgreement & { version_: number }> {
  return agreements(ctx).filter((entry) => entry.supplierId === supplierId && entry.status === 'EXECUTED' && !(entry.dispute && !entry.dispute.restored));
}

/**
 * What stops a supplier being released these units for want of an executed
 * agreement: one finding per unit not covered, saying why — no agreement, one
 * not yet executed, a disputed one, or a unit changed since it was signed.
 */
export function coverageFindings(ctx: EngineContext, packageId: string, supplierId: string, keys: readonly string[]): Finding[] {
  const scope = issuedScope(ctx, packageId);
  if (!scope) return [];
  const live = liveCoverage(ctx, supplierId);
  const all = agreements(ctx).filter((entry) => entry.supplierId === supplierId && entry.packageIds.includes(packageId));
  const legalName = String(ctx.ledger.get({ refType: 'Supplier', refId: supplierId })?.state.legalName ?? supplierId);
  const findings: Finding[] = [];
  for (const keyName of keys) {
    const unit = scope.units.find((candidate) => candidate.key === keyName);
    if (!unit) continue;
    const fingerprint = unitFingerprint(unit);
    const covering = live.find((entry) => entry.coverage.some((pkg) => pkg.packageId === packageId && pkg.units.some((covered) => covered.key === keyName && covered.fingerprint === fingerprint)));
    if (covering) continue;
    const named = live.find((entry) => entry.coverage.some((pkg) => pkg.packageId === packageId && pkg.units.some((covered) => covered.key === keyName)));
    const disputed = all.find((entry) => entry.status === 'EXECUTED' && entry.dispute && !entry.dispute.restored && entry.coverage.some((pkg) => pkg.packageId === packageId && pkg.units.some((covered) => covered.key === keyName)));
    const pending = all.find((entry) => ['DRAFT', 'REVIEW', 'ISSUED_FOR_SIGNATURE', 'PARTIALLY_SIGNED', 'FINALISING'].includes(entry.status));
    const message = disputed
      ? `${legalName}’s agreement ${disputed.reference} covering ${keyName} is disputed: ${disputed.dispute!.reason}`
      : named
        ? `${keyName} has changed since ${named.reference} revision ${named.version} was executed; the change is not covered.`
        : pending
          ? `${legalName} has no executed agreement covering ${keyName}: ${pending.reference} revision ${pending.version} is ${pending.status.toLowerCase().replace(/_/g, ' ')}.`
          : `${legalName} has no executed agreement covering ${keyName}.`;
    const remedy = disputed
      ? 'Resolve the dispute and restore the coverage.'
      : named
        ? 'Revise the agreement to cover the changed scope and have it signed.'
        : pending
          ? 'Complete the agreement: issue it and have both parties sign.'
          : 'Draft, issue and execute an agreement covering this work.';
    findings.push({ code: 'AGREEMENT_NOT_EXECUTED', severity: 'HARD', subject: keyName, message, remedy, ids: [disputed?.id ?? named?.id ?? pending?.id ?? supplierId] });
  }
  return findings;
}

/** At mobilisation: the awarded supplier holds an executed agreement that covers this package at all. */
export function mobilisationFindings(ctx: EngineContext, packageId: string, supplierId: string | null | undefined): Finding[] {
  if (!supplierId) return [];
  const code = coordinationOf(packageOf(ctx, packageId)).code;
  if (liveCoverage(ctx, supplierId).some((entry) => entry.coverage.some((pkg) => pkg.packageId === packageId))) return [];
  const legalName = String(ctx.ledger.get({ refType: 'Supplier', refId: supplierId })?.state.legalName ?? supplierId);
  return [{ code: 'AGREEMENT_NOT_EXECUTED', severity: 'HARD', subject: code, message: `${legalName} has no executed agreement covering package ${code}.`, remedy: 'Execute the subcontract agreement (Packages → Commercial → Agreements) before mobilising.', ids: [packageId] }];
}

/** For screens: the agreement rows, with what each needs next. */
export function agreementRegister(ctx: EngineContext): { agreements: Array<Record<string, unknown>> } {
  requireCoordination(ctx);
  if (isSupplierCaller(ctx)) throw new ForbiddenError('A supplier sees its agreements under My Work.', 'SUPPLIER_SCOPE');
  authorise(ctx, 'PROCUREMENT_AWARD', 'R', { dataSensitivity: 'COMMERCIAL_L3' });
  return { agreements: agreements(ctx).sort((a, b) => a.reference.localeCompare(b.reference) || a.version - b.version).map((entry) => summaryOf(entry, 'HOST')) };
}

/** What a party sees of a revision. The other party's signature image is never here; only that it was given. */
export function summaryOf(agreement: SubcontractAgreement & { version_: number }, viewer: 'HOST' | 'SUPPLIER'): Record<string, unknown> {
  return {
    agreementId: agreement.agreementId,
    id: agreement.id,
    reference: agreement.reference,
    version: agreement.version,
    recordVersion: agreement.version_,
    status: agreement.status,
    route: agreement.route,
    supplierId: agreement.supplierId,
    parties: agreement.parties,
    form: agreement.form,
    jurisdiction: agreement.jurisdiction,
    executionProfile: agreement.executionProfile,
    signatureLevel: levelOf(agreement),
    ...(agreement.jurisdiction === 'SCOTLAND' ? { scotsLaw: agreement.scotsLaw ?? null, scotsRequirement: scotsRequirement(agreement.scotsLaw) } : {}),
    // How the qualified signatures so far were made, which is how the rest are made.
    qualifiedMode: agreement.signedPdf ? 'INSIDE_PDF' : agreement.signatures.some((entry) => entry.qualified) ? 'DETACHED' : null,
    amendments: agreement.amendments,
    contractSum: money(agreement.contractSumMinor, agreement.currency),
    contractSumMinor: agreement.contractSumMinor,
    currency: agreement.currency,
    vatBasis: agreement.vatBasis,
    startOn: agreement.startOn,
    finishOn: agreement.finishOn,
    packageIds: agreement.packageIds,
    coverage: agreement.coverage,
    sections: SECTION_KEYS.map((key) => ({ key, title: SECTION_TITLES[key], ...agreement.sections[key] })),
    annexes: agreement.annexes,
    slots: agreement.slots.map((slot) => {
      const signed = agreement.signatures.find((entry) => entry.slotId === slot.slotId);
      return { ...slot, signed: signed ? { name: signed.name, capacity: signed.capacity, signedAt: signed.signedAt, level: signed.level ?? 'SIMPLE', ...(signed.qualified ? { qualified: { signer: signed.qualified.signer.subject, issuer: signed.qualified.signer.issuer, verifiedAt: signed.qualified.verifiedAt } } : {}), ...(signed.witness ? { witness: { name: signed.witness.name, attestedAt: signed.witness.attestedAt } } : {}) } : null };
    }),
    issued: agreement.issued ? { pdfHash: agreement.issued.pdfHash, pages: agreement.issued.pages, issuedAt: agreement.issued.issuedAt, signBy: agreement.issued.signBy, consentTextVersion: agreement.issued.consentTextVersion } : null,
    final: agreement.final ? { pdfHash: agreement.final.pdfHash, pages: agreement.final.pages, executedAt: agreement.final.executedAt, seal: agreement.final.seal ?? null, container: agreement.final.container ?? null, deed: agreement.final.deed ?? null } : null,
    instrument: agreement.instrument ?? null,
    filed: agreement.filed ?? null,
    finalisation: agreement.finalisation ?? null,
    deliveries: agreement.deliveries.map((delivery) => ({ deliveryId: delivery.deliveryId, party: delivery.party, legalName: delivery.legalName, address: delivery.address, status: delivery.status, attached: delivery.attached ?? null, attempts: delivery.attempts.length, lastAttemptAt: delivery.attempts.at(-1)?.at ?? null, lastResponse: delivery.attempts.at(-1)?.response ?? null, bounce: delivery.bounce ?? null })),
    queries: agreement.queries,
    declined: agreement.declined ?? null,
    voided: agreement.voided ?? null,
    dispute: agreement.dispute ?? null,
    supersedes: agreement.supersedes ?? null,
    supersededBy: agreement.supersededBy ?? null,
    history: viewer === 'HOST' ? agreement.history : agreement.history.map(({ at, action, from, to }) => ({ at, action, from, to })),
    ...(viewer === 'HOST' ? { contractDraft: agreement.contractDraft ?? null, commitment: agreement.commitment ?? null, submittedBy: agreement.submittedBy ?? null, hostSignatoryUserId: agreement.hostSignatoryUserId, hostCapacity: agreement.hostCapacity, hostSecondSignatoryUserId: agreement.hostSecondSignatoryUserId ?? null, hostSecondCapacity: agreement.hostSecondCapacity ?? null, supplierSignatoryIds: agreement.supplierSignatoryIds } : {}),
  };
}

