import { createHash, randomBytes } from 'node:crypto';
import { canonicalize } from '../../core/canonical.ts';
import { DomainError, ForbiddenError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import { authorise, registerEvidence, write, type EngineContext } from '../../engines/context.ts';
import { config } from '../../config.ts';
import { scan, ScannerUnreachableError } from '../../evidence/scanner.ts';
import { hashBytes } from '../../evidence/store.ts';
import type { ExportDocument } from '../../export/exporter.ts';
import type { FieldPlacement, SignatureFill } from '../../export/pdf.ts';
import { issuerProfile } from '../../group/profile.ts';
import type { AuthContext } from '../../identity/auth.ts';
import { beginBoundAssertion, checkBoundEvidence, passkeysFor, verifyBoundAssertion, type AssertionInput, type BoundAssertionOptions } from '../../identity/passkeys.ts';
import { stepUpSatisfied } from '../../identity/risk.ts';
import { scopesForRoles } from '../../identity/scopes.ts';
import { buildTransactionalMime } from '../../messaging/render.ts';
import { sendMail } from '../../messaging/smtp.ts';
import type { Platform } from '../../platform.ts';
import { normaliseSignature, SIGNATURE_IMAGE, SignatureImageError, type Crop } from '../../signing/handwritten.ts';
import { checkSignature, comparableName, parseDetached, signatureContainer, withSignatureTimestamp, type RevalidationReport } from '../../signing/cades.ts';
import { verifySeal } from '../../signing/pades.ts';
import { isPdf, readEmbeddedSignature, signedRange } from '../../signing/pdfsignature.ts';
import { inviteToProject } from '../invitation.ts';
import { verifiedAddress } from '../orgemail.ts';
import { payloadHash, replayedCreation, requireKey } from '../purchasing/commands.ts';
import {
  AGREEMENT,
  agreements,
  CONSENT_TEXT_VERSION,
  consentText,
  renderAgreement,
  revisionOf,
  SIGNABLE,
  signatories,
  supersedePrevious,
  supplierMaySee,
  summaryOf,
  type AgreementDelivery,
  type AgreementSignatory,
  type AgreementStatus,
  type SignatorySlot,
  type SigningEvidence,
  type SubcontractAgreement,
  expireLapsed,
  fileContract,
  levelOf,
  type QualifiedEvidence,
} from './agreements.ts';
import { isSupplierCaller, requireCoordination, states, text } from './shared.ts';

/**
 * Signing a subcontract agreement, and what follows the last signature
 * (specification §13.2–§13.4).
 *
 * **Authority.** Each party signs by a named person. The host's signatory is a
 * contract signatory on the company's organisation profile; the supplier's is
 * an `AgreementSignatory` the host appointed on the supplier's evidence of
 * authority and that the person bound to their own account. Authority is read
 * again at every step, so a revocation stops a signature not yet given.
 *
 * **The session.** Signing happens inside a short-lived session opened by the
 * signatory, bound to their account, the organisation they act for, the
 * authority they act under, the revision and the hash of the PDF they are
 * signing. Opening it, and signing in it, need a verification made within the
 * step-up window: a fresh sign-in with a second factor, or a step-up.
 *
 * **The signature.** The signatory's own handwritten signature, scanned or
 * photographed. The upload is held in memory and checked before anything is
 * kept: the file is read as an image, malware-scanned where a scanner is
 * configured, its metadata dropped by rebuilding it from its pixels, cropped
 * to the ink and normalised. Only the rebuilt image is kept, encrypted, in a
 * namespace of its own that no evidence route, export, search or assistant can
 * reach. If the scanner is down the original is quarantined (encrypted, never
 * served) and nothing can be signed with it until it has been scanned.
 *
 * **The sign command.** Needs `consent: true`, the consent text version shown,
 * the hash of the PDF the signatory reviewed, a live session and a clean scan.
 * One signature per slot; a replay with the same key returns the same receipt.
 * The command runs to completion against the chain without yielding, so two
 * signatories signing at once are two commits, in order.
 *
 * **Finalisation.** When every slot is signed the revision is FINALISING. The
 * final PDF is rendered again from the immutable snapshot the issued PDF came
 * from, with each signature placed once in its field; the page count and every
 * field's position are checked against the issued rendition; the bytes are
 * stored; and only then is the revision EXECUTED. A failure leaves it
 * FINALISING with the reason on the record — no release, no e-mail — and the
 * sweep tries again.
 *
 * **Delivery.** Two jobs, created with the execution: one to each
 * organisation's verified main address, each carrying the identical executed
 * PDF (or, over the attachment limit, the authenticated link to it). Each is
 * tracked on its own. A bounce never touches the executed status; only the
 * recipient that failed is retried, and only after its address is verified
 * again. A relay that took the message and never answered is AMBIGUOUS and is
 * reconciled by a person before anything is resent.
 */

export type SigningSession = {
  id: string;
  projectId: string;
  agreementRevisionId: string;
  slotId: string;
  userId: string;
  actingOrgId: string;
  authority: SignatorySlot['authority'];
  pdfHash: string;
  openedAt: string;
  expiresAt: string;
  verification: 'FRESH_SIGN_IN' | 'STEP_UP';
};

export type SignatureArtifact = {
  id: string;
  projectId: string;
  agreementRevisionId: string;
  slotId: string;
  userId: string;
  actingOrgId: string;
  sessionId: string;
  /** The namespace the rebuilt image is kept in: never the tenancy's evidence namespace. */
  blobNamespace: string;
  imageHash?: string;
  width?: number;
  height?: number;
  sourceFormat: string;
  scanState: 'CLEAN' | 'NOT_SCANNED' | 'PENDING_SCAN' | 'INFECTED';
  scanner?: string;
  quarantineHash?: string;
  crop?: Crop;
  createdAt: string;
  retentionClass: 'AGREEMENT_EVIDENCE';
};

/** Where signature images are kept, and where an unscanned upload waits. */
export const signatureNamespace = (tenantId: string): string => `sig_${tenantId}`;
const quarantineNamespace = (tenantId: string): string => `sigq_${tenantId}`;

const SYSTEM_ACTOR = 'agreement-worker';

function systemAuth(tenantId: string): AuthContext {
  return {
    actorId: SYSTEM_ACTOR,
    tenantId,
    roles: ['PM'],
    scopes: scopesForRoles(['PM']),
    tokenId: `agreement-${ulid()}`,
    mfaSatisfied: true,
    regulatorAiEnabled: false,
    expiresAt: Math.floor(Date.now() / 1000) + 300,
  };
}

function systemContext(platform: Platform, tenantId: string, projectId: string, correlationId: string): EngineContext {
  return platform.context(systemAuth(tenantId), projectId, { source: 'SYSTEM', correlationId });
}

const strip = (agreement: SubcontractAgreement & { version_?: number }): SubcontractAgreement => {
  const { version_: _v, ...state } = agreement;
  return state;
};

function commit(ctx: EngineContext, agreement: SubcontractAgreement & { version_?: number }, event: { eventType: string }, changes: Partial<SubcontractAgreement>, to: AgreementStatus, action: string, note?: string, evidenceRefs?: Array<{ refType: string; refId: string }>, key?: { key: string; hash: string }): void {
  write(ctx, {
    eventType: event.eventType,
    entity: AGREEMENT(agreement.id),
    nextState: {
      ...strip(agreement),
      ...changes,
      status: to,
      history: [...agreement.history, { at: new Date().toISOString(), by: ctx.auth.actorId, action, from: agreement.status, to, ...(note ? { note } : {}) }],
      commands: key ? { ...agreement.commands, [key.key]: key.hash } : agreement.commands,
    } satisfies SubcontractAgreement,
    ...(evidenceRefs ? { evidenceRefs } : {}),
  });
}

// --- Signatories -----------------------------------------------------------------

/**
 * Appoint a person to sign for a supplier, on its evidence of their authority.
 * Bound at once to an account of the supplier's that already holds that
 * address; otherwise a signing-only invitation is sent and the authority is
 * bound when it is accepted. No seat is used: signing is not delivery work.
 */
export function appointSignatory(
  platform: Platform,
  ctx: EngineContext,
  input: { supplierId: string; name: string; email: string; capacity: string; evidenceHash: string },
  idempotencyKey: string | undefined,
): { signatoryId: string; status: AgreementSignatory['status']; invitationId?: string; replayed: boolean } {
  requireCoordination(ctx);
  if (isSupplierCaller(ctx)) throw new ForbiddenError('The host records who may sign for a supplier.', 'SUPPLIER_SCOPE');
  authorise(ctx, 'PROCUREMENT_AWARD', 'A');
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('agreement.signatory.appoint', input);
  const earlier = replayedCreation(signatories(ctx), key, hash);
  if (earlier) return { signatoryId: earlier.id, status: earlier.status, ...(earlier.invitationId ? { invitationId: earlier.invitationId } : {}), replayed: true };
  const supplier = ctx.ledger.get({ refType: 'Supplier', refId: String(input.supplierId ?? '') });
  if (!supplier || supplier.state.tenantId !== ctx.tenantId) throw new DomainError('SUPPLIER_NOT_FOUND', 'That organisation is not on the supply-chain register.', 404, [{ field: 'supplierId', message: 'Not on the register' }]);
  const email = String(input.email ?? '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new DomainError('FIELD_INVALID', 'email is the signatory’s own e-mail address.', 422, [{ field: 'email', message: 'Not an address' }]);
  const name = text(input.name, 'name', 2, 120);
  const capacity = text(input.capacity, 'capacity', 2, 120);
  const evidenceHash = String(input.evidenceHash ?? '');
  if (!/^sha256:[0-9a-f]{64}$/.test(evidenceHash)) throw new DomainError('FIELD_INVALID', 'evidenceHash is the sha256: hash of the evidence of authority.', 422, [{ field: 'evidenceHash', message: 'Not a hash' }]);
  if (signatories(ctx).some((entry) => entry.supplierId === supplier.refId && entry.email === email && entry.status !== 'REVOKED')) {
    throw new DomainError('SIGNATORY_EXISTS', `${email} is already a signatory for ${String(supplier.state.legalName)} on this project.`, 409, [{ field: 'email', message: 'Already appointed' }]);
  }
  const existing = platform.userByEmail(email);
  if (existing && (existing.tenantId !== ctx.tenantId || existing.partyId !== supplier.state.partyId || !existing.roles.includes('SUPPLIER'))) {
    throw new DomainError('SIGNATORY_IDENTITY_CONFLICT', `${email} belongs to an account that is not ${String(supplier.state.legalName)}’s on this platform.`, 409, [{ field: 'email', message: 'Another organisation’s account' }]);
  }
  let invitationId: string | undefined;
  if (!existing) {
    invitationId = inviteToProject(platform, ctx, {
      name,
      email,
      roles: ['SUPPLIER'],
      organisation: String(supplier.state.legalName),
      external: true,
      supplierId: supplier.refId,
      because: `Signs subcontract agreements for ${String(supplier.state.legalName)} as ${capacity}`,
    }).invitationId;
  }
  const id = `SIG-${ulid()}`;
  const at = new Date().toISOString();
  const evidence = registerEvidence(ctx, { type: 'SIGNING_AUTHORITY', hash: evidenceHash, description: `${name}’s authority to sign for ${String(supplier.state.legalName)}`, linkedEntities: [{ refType: 'AgreementSignatory', refId: id }] });
  const state: AgreementSignatory = {
    id,
    projectId: ctx.projectId,
    supplierId: supplier.refId,
    name,
    email,
    capacity,
    evidenceHash,
    status: 'APPOINTED',
    ...(invitationId ? { invitationId } : {}),
    appointedBy: ctx.auth.actorId,
    appointedAt: at,
    createdBy: { key, hash },
  };
  write(ctx, { eventType: 'AGREEMENT_SIGNATORY_APPOINTED', entity: { refType: 'AgreementSignatory', refId: id }, nextState: state, evidenceRefs: [evidence] });
  if (existing) {
    write(ctx, { eventType: 'AGREEMENT_SIGNATORY_BOUND', entity: { refType: 'AgreementSignatory', refId: id }, nextState: { ...state, status: 'BOUND', userId: existing.id, boundAt: at } satisfies AgreementSignatory });
    return { signatoryId: id, status: 'BOUND', replayed: false };
  }
  return { signatoryId: id, status: 'APPOINTED', invitationId: invitationId!, replayed: false };
}

/** Called when an invitation is accepted: binds any signatory appointment it carried to the new account. */
export function bindSignatoryOnAcceptance(ctx: EngineContext, invitationId: string, userId: string): { signatoryId: string } | undefined {
  const entry = signatories(ctx).find((candidate) => candidate.invitationId === invitationId && candidate.status === 'APPOINTED');
  if (!entry) return undefined;
  const { version: _v, ...state } = entry;
  write(ctx, { eventType: 'AGREEMENT_SIGNATORY_BOUND', entity: { refType: 'AgreementSignatory', refId: entry.id }, nextState: { ...state, status: 'BOUND', userId, boundAt: new Date().toISOString() } satisfies AgreementSignatory });
  return { signatoryId: entry.id };
}

/** End a signatory's authority. Signatures already given stand; none can be given under it from now. */
export function revokeSignatory(ctx: EngineContext, signatoryId: string, input: { reason: string }): { signatoryId: string; status: 'REVOKED' } {
  requireCoordination(ctx);
  if (isSupplierCaller(ctx)) throw new ForbiddenError('The host records the end of a signatory’s authority.', 'SUPPLIER_SCOPE');
  authorise(ctx, 'PROCUREMENT_AWARD', 'A');
  const entry = signatories(ctx).find((candidate) => candidate.id === signatoryId);
  if (!entry) throw new DomainError('SIGNATORY_NOT_FOUND', 'No such signatory on this project.', 404);
  if (entry.status === 'REVOKED') throw new DomainError('SIGNATORY_REVOKED', 'That authority has already ended.', 409);
  const { version: _v, ...state } = entry;
  write(ctx, { eventType: 'AGREEMENT_SIGNATORY_REVOKED', entity: { refType: 'AgreementSignatory', refId: signatoryId }, nextState: { ...state, status: 'REVOKED', revoked: { by: ctx.auth.actorId, at: new Date().toISOString(), reason: text(input.reason, 'reason', 10, 1000) } } satisfies AgreementSignatory });
  return { signatoryId, status: 'REVOKED' };
}

/** Whether the authority a slot was issued under still stands. */
export function authorityCurrent(platform: Platform, ctx: EngineContext, agreement: SubcontractAgreement, slot: SignatorySlot): boolean {
  if (slot.authority.kind === 'HOST_PROFILE') {
    return issuerProfile(platform, agreement.hostTenantId).signatories.some((entry) => entry.userId === slot.userId && entry.documents.includes('contract'));
  }
  const id = slot.authority.signatoryId;
  const entry = signatories(ctx).find((candidate) => candidate.id === id);
  return Boolean(entry && entry.status === 'BOUND' && entry.userId === slot.userId && entry.supplierId === agreement.supplierId);
}

// --- The signatory's own access ----------------------------------------------------

/**
 * The slot the caller signs in, on this revision. A supplier who is not a party
 * is told there is no such agreement; a person of a party who holds no slot is
 * refused as not authorised.
 */
function callerSlot(platform: Platform, ctx: EngineContext, agreement: SubcontractAgreement): SignatorySlot {
  requireCoordination(ctx);
  // The person a slot names already knows the agreement: told their authority ended, not that it does not exist.
  const slot = agreement.slots.find((candidate) => candidate.userId === ctx.auth.actorId && (candidate.party === 'SUPPLIER') === isSupplierCaller(ctx));
  if (!slot && isSupplierCaller(ctx) && !supplierMaySee(ctx, agreement)) throw new DomainError('AGREEMENT_NOT_FOUND', 'No such agreement revision on this project.', 404);
  if (!slot) throw new ForbiddenError('You are not a signatory of this agreement revision.', 'SIGNATORY_NOT_AUTHORISED');
  if (!authorityCurrent(platform, ctx, agreement, slot)) throw new ForbiddenError('Your authority to sign for this organisation is no longer current.', 'SIGNATORY_NOT_AUTHORISED');
  return slot;
}

/** A verification within the step-up window, or a refusal saying how to give one. */
function verification(ctx: EngineContext): 'FRESH_SIGN_IN' | 'STEP_UP' {
  if (ctx.auth.mfaSatisfied) {
    if (stepUpSatisfied(ctx.auth.tokenId)) return 'STEP_UP';
    const at = ctx.auth.authenticatedAt;
    if (at !== undefined && Date.now() - at <= config.auth.stepUpWindowMinutes * 60_000) return 'FRESH_SIGN_IN';
  }
  throw new DomainError('STEP_UP_REQUIRED', `Signing needs a verification made in the last ${config.auth.stepUpWindowMinutes} minutes. Verify again with your second factor, then sign.`, 403);
}

const actingOrg = (agreement: SubcontractAgreement, slot: SignatorySlot): string => (slot.party === 'HOST' ? agreement.hostTenantId : agreement.supplierId);

/** Open a signing session on this revision, for the caller's slot. */
export function openSigningSession(platform: Platform, ctx: EngineContext, agreementId: string, version: number): { sessionId: string; expiresAt: string; slotId: string; pdfHash: string; consentText: string; consentTextVersion: string } {
  const agreement = revisionOf(ctx, agreementId, version);
  const slot = callerSlot(platform, ctx, agreement);
  if (!SIGNABLE.includes(agreement.status) || !agreement.issued) throw new DomainError('AGREEMENT_REVISION_STALE', `Revision ${version} is ${agreement.status.toLowerCase().replace(/_/g, ' ')}; it is not open for signature.`, 412);
  if (agreement.issued.signBy <= new Date().toISOString()) throw new DomainError('AGREEMENT_REVISION_STALE', 'The signing window for this revision has closed.', 412);
  if (agreement.signatures.some((entry) => entry.slotId === slot.slotId)) throw new DomainError('SIGNATURE_ALREADY_RECORDED', 'You have already signed this revision.', 409);
  const how = verification(ctx);
  const at = new Date();
  const session: SigningSession = {
    id: `SGS-${ulid()}`,
    projectId: ctx.projectId,
    agreementRevisionId: agreement.id,
    slotId: slot.slotId,
    userId: ctx.auth.actorId,
    actingOrgId: actingOrg(agreement, slot),
    authority: slot.authority,
    pdfHash: agreement.issued.pdfHash,
    openedAt: at.toISOString(),
    expiresAt: new Date(at.getTime() + config.agreements.sessionMinutes * 60_000).toISOString(),
    verification: how,
  };
  write(ctx, { eventType: 'AGREEMENT_SIGNING_SESSION_OPENED', entity: { refType: 'AgreementSigningSession', refId: session.id }, nextState: session });
  const legalName = slot.party === 'HOST' ? agreement.parties.host.legalName : agreement.parties.supplier.legalName;
  return { sessionId: session.id, expiresAt: session.expiresAt, slotId: slot.slotId, pdfHash: session.pdfHash, consentText: consentText(legalName), consentTextVersion: CONSENT_TEXT_VERSION };
}

function liveSession(ctx: EngineContext, agreement: SubcontractAgreement, slot: SignatorySlot, sessionId: string): SigningSession {
  const record = ctx.ledger.get({ refType: 'AgreementSigningSession', refId: String(sessionId ?? '') });
  const session = record?.state as unknown as SigningSession | undefined;
  if (!session || record!.projectId !== ctx.projectId || session.userId !== ctx.auth.actorId || session.agreementRevisionId !== agreement.id || session.slotId !== slot.slotId) {
    throw new DomainError('SIGNING_SESSION_INVALID', 'That signing session is not yours for this revision. Open a new one.', 409);
  }
  if (session.pdfHash !== agreement.issued?.pdfHash || session.actingOrgId !== actingOrg(agreement, slot) || JSON.stringify(session.authority) !== JSON.stringify(slot.authority)) {
    throw new DomainError('AGREEMENT_REVISION_STALE', 'The agreement has changed since this session was opened.', 412);
  }
  if (session.expiresAt <= new Date().toISOString()) throw new DomainError('SIGNING_SESSION_EXPIRED', 'This signing session has expired. Open a new one.', 409);
  return session;
}

// --- The scanned signature ---------------------------------------------------------

export function artifacts(ctx: EngineContext): Array<SignatureArtifact & { version: number }> {
  return states<SignatureArtifact>(ctx, 'AgreementSignatureArtifact');
}

function imageError(error: unknown): never {
  if (error instanceof SignatureImageError) {
    throw new DomainError(error.code, error.message, error.code === 'SIGNATURE_TOO_LARGE' ? 413 : 422, [{ field: 'file', message: error.message }]);
  }
  throw error;
}

/**
 * Take the signatory's scanned or photographed signature. The upload is kept
 * only as the image rebuilt from its pixels; the response carries that image
 * once, for the person to check before they sign, and it is not cached.
 */
export async function uploadSignature(
  platform: Platform,
  ctx: EngineContext,
  agreementId: string,
  version: number,
  input: { sessionId: string; bytes: Buffer; contentType?: string; crop?: Crop },
): Promise<{ artifactId: string; scanState: SignatureArtifact['scanState']; width?: number; height?: number; preview?: string; strippedMetadata?: string[] }> {
  const agreement = revisionOf(ctx, agreementId, version);
  const slot = callerSlot(platform, ctx, agreement);
  if (!SIGNABLE.includes(agreement.status)) throw new DomainError('AGREEMENT_REVISION_STALE', `Revision ${version} is not open for signature.`, 412);
  const session = liveSession(ctx, agreement, slot, input.sessionId);
  const bytes = input.bytes;
  if (!bytes?.length) throw new DomainError('SIGNATURE_EMPTY', 'The file is empty.', 422, [{ field: 'file', message: 'Empty' }]);
  if (bytes.length > SIGNATURE_IMAGE.maxBytes) throw new DomainError('SIGNATURE_TOO_LARGE', `A signature image is at most ${Math.round(SIGNATURE_IMAGE.maxBytes / 1_048_576)}MB.`, 413, [{ field: 'file', message: 'Too large' }]);
  // Read as an image first: a file that is not one is refused before it goes anywhere.
  let normalised;
  try {
    normalised = normaliseSignature(bytes, input.crop);
  } catch (error) {
    imageError(error);
  }
  const id = `SGA-${ulid()}`;
  const base: SignatureArtifact = {
    id,
    projectId: ctx.projectId,
    agreementRevisionId: agreement.id,
    slotId: slot.slotId,
    userId: ctx.auth.actorId,
    actingOrgId: session.actingOrgId,
    sessionId: session.id,
    blobNamespace: signatureNamespace(ctx.tenantId),
    sourceFormat: `PNG ${normalised.source.width}×${normalised.source.height}`,
    scanState: 'NOT_SCANNED',
    ...(input.crop ? { crop: input.crop } : {}),
    createdAt: new Date().toISOString(),
    retentionClass: 'AGREEMENT_EVIDENCE',
  };
  let outcome;
  try {
    outcome = await scan(bytes);
  } catch (error) {
    if (!(error instanceof ScannerUnreachableError)) throw error;
    // Quarantined: the original is kept encrypted where nothing serves it, and
    // nothing is signed with it until the scanner has seen it.
    const quarantineHash = hashBytes(bytes);
    await platform.evidence.store(quarantineNamespace(ctx.tenantId), quarantineHash, bytes, 'application/octet-stream');
    write(ctx, { eventType: 'AGREEMENT_SIGNATURE_ARTIFACT_STORED', entity: { refType: 'AgreementSignatureArtifact', refId: id }, nextState: { ...base, scanState: 'PENDING_SCAN', quarantineHash } satisfies SignatureArtifact });
    return { artifactId: id, scanState: 'PENDING_SCAN' };
  }
  if (outcome.scanned && !outcome.clean) {
    throw new DomainError('SIGNATURE_INFECTED', `The scanner found ${outcome.signature} in that file. It has not been kept. Scan your signature again with a clean device.`, 422, [{ field: 'file', message: 'Refused by the malware scanner' }]);
  }
  const imageHash = hashBytes(normalised.png);
  await platform.evidence.store(signatureNamespace(ctx.tenantId), imageHash, normalised.png, 'image/png');
  write(ctx, {
    eventType: 'AGREEMENT_SIGNATURE_ARTIFACT_STORED',
    entity: { refType: 'AgreementSignatureArtifact', refId: id },
    nextState: { ...base, imageHash, width: normalised.width, height: normalised.height, scanState: outcome.scanned ? 'CLEAN' : 'NOT_SCANNED', ...(outcome.scanned ? { scanner: outcome.scanner } : {}) } satisfies SignatureArtifact,
  });
  return { artifactId: id, scanState: outcome.scanned ? 'CLEAN' : 'NOT_SCANNED', width: normalised.width, height: normalised.height, preview: `data:image/png;base64,${normalised.png.toString('base64')}`, strippedMetadata: normalised.stripped };
}

/** Scan a quarantined upload now the scanner answers. Run by the sweep, and by the uploader asking again. */
export async function rescanArtifact(platform: Platform, ctx: EngineContext, artifact: SignatureArtifact): Promise<SignatureArtifact['scanState']> {
  if (artifact.scanState !== 'PENDING_SCAN' || !artifact.quarantineHash) return artifact.scanState;
  const held = await platform.evidence.fetch(quarantineNamespace(ctx.tenantId), artifact.quarantineHash);
  const outcome = await scan(held.bytes);
  const record = ctx.ledger.get({ refType: 'AgreementSignatureArtifact', refId: artifact.id })!;
  const current = record.state as unknown as SignatureArtifact;
  if (current.scanState !== 'PENDING_SCAN') return current.scanState;
  if (outcome.scanned && !outcome.clean) {
    write(ctx, { eventType: 'AGREEMENT_SIGNATURE_ARTIFACT_SCANNED', entity: { refType: 'AgreementSignatureArtifact', refId: artifact.id }, nextState: { ...current, scanState: 'INFECTED', scanner: outcome.scanner } satisfies SignatureArtifact });
    return 'INFECTED';
  }
  const normalised = normaliseSignature(held.bytes, current.crop);
  const imageHash = hashBytes(normalised.png);
  await platform.evidence.store(signatureNamespace(ctx.tenantId), imageHash, normalised.png, 'image/png');
  const next: SignatureArtifact = { ...current, imageHash, width: normalised.width, height: normalised.height, scanState: outcome.scanned ? 'CLEAN' : 'NOT_SCANNED', ...(outcome.scanned ? { scanner: outcome.scanner } : {}) };
  write(ctx, { eventType: 'AGREEMENT_SIGNATURE_ARTIFACT_SCANNED', entity: { refType: 'AgreementSignatureArtifact', refId: artifact.id }, nextState: next });
  return next.scanState;
}

/** The caller asking whether their quarantined upload has been scanned yet. */
export async function artifactStatus(platform: Platform, ctx: EngineContext, agreementId: string, version: number, artifactId: string): Promise<{ artifactId: string; scanState: SignatureArtifact['scanState']; preview?: string }> {
  const agreement = revisionOf(ctx, agreementId, version);
  callerSlot(platform, ctx, agreement);
  const artifact = artifacts(ctx).find((entry) => entry.id === artifactId && entry.userId === ctx.auth.actorId && entry.agreementRevisionId === agreement.id);
  if (!artifact) throw new DomainError('SIGNATURE_ARTIFACT_NOT_FOUND', 'No such signature upload of yours on this revision.', 404);
  let scanState = artifact.scanState;
  if (scanState === 'PENDING_SCAN') {
    try {
      scanState = await rescanArtifact(platform, ctx, artifact);
    } catch (error) {
      if (!(error instanceof ScannerUnreachableError)) throw error;
    }
  }
  if (scanState !== 'CLEAN' && scanState !== 'NOT_SCANNED') return { artifactId, scanState };
  const latest = artifacts(ctx).find((entry) => entry.id === artifactId)!;
  const png = await platform.evidence.fetch(signatureNamespace(ctx.tenantId), latest.imageHash!);
  return { artifactId, scanState, preview: `data:image/png;base64,${png.bytes.toString('base64')}` };
}

// --- The sign command ----------------------------------------------------------------

export type SignInput = {
  signingSessionId: string;
  artifactId: string;
  issuedPdfHash: string;
  consentTextVersion: string;
  consent: boolean;
  /** For an advanced signature: the passkey assertion over the binding `signatureChallenge` returned. */
  passkey?: AssertionInput & { binding: string };
};
export type SignatureReceipt = { receiptId: string; agreementId: string; version: number; slotId: string; name: string; capacity: string; signedAt: string; status: AgreementStatus; finalising: boolean; replayed: boolean };

const receipt = (agreement: SubcontractAgreement, evidence: SigningEvidence, status: AgreementStatus, replayed: boolean): SignatureReceipt => ({
  receiptId: `${agreement.id}:${evidence.slotId}`,
  agreementId: agreement.agreementId,
  version: agreement.version,
  slotId: evidence.slotId,
  name: evidence.name,
  capacity: evidence.capacity,
  signedAt: evidence.signedAt,
  status,
  finalising: status === 'FINALISING',
  replayed,
});

/**
 * Sign. Every check runs again here, in the command that records the
 * signature, and nothing yields between reading the revision and writing it.
 */
export function signAgreement(platform: Platform, ctx: EngineContext, agreementId: string, version: number, input: SignInput, idempotencyKey: string | undefined): SignatureReceipt {
  requireCoordination(ctx);
  if (input?.consent !== true) {
    throw new DomainError('SIGNING_CONSENT_REQUIRED', 'Tick the statement to sign: your consent is what places your signature.', 422, [{ field: 'consent', message: 'Must be ticked' }]);
  }
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('agreement.sign', { agreementId, version, input });
  const agreement = revisionOf(ctx, agreementId, version);
  // A replay returns the receipt the first call gave, whatever has happened since.
  const prior = agreement.signatures.find((entry) => entry.commandKey === key);
  if (prior) {
    if (agreement.commands[key] !== hash) throw new DomainError('IDEMPOTENCY_CONFLICT', 'That Idempotency-Key was already used for a different request. Use a new key for a new request.', 409);
    return receipt(agreement, prior, agreement.status, true);
  }
  const level = levelOf(agreement);
  if (level === 'QUALIFIED') throw new DomainError('QUALIFIED_SIGNATURE_REQUIRED', 'This agreement is signed with qualified signatures: sign the issued PDF with your trust service and upload the signature.', 409);
  const { slot, session, how, artifact, legalName } = readyToSign(platform, ctx, agreement, input);
  let passkey: SigningEvidence['passkey'];
  if (level === 'ADVANCED') {
    // Last, because verifying spends the challenge: nothing after it can refuse.
    if (!input.passkey) throw new DomainError('PASSKEY_SIGNATURE_REQUIRED', 'This agreement is signed with an advanced signature: confirm it with your passkey.', 422, [{ field: 'passkey', message: 'Required' }]);
    const expected = signingBinding(agreement, slot, legalName, artifact.imageHash!, session.id, ctx.auth.actorId, bindingNonce(input.passkey.binding));
    if (input.passkey.binding !== expected) throw new DomainError('PASSKEY_BINDING_MISMATCH', 'Your passkey confirmed a different signature from this one. Start the signature again.', 422, [{ field: 'passkey', message: 'For another signature' }]);
    passkey = verifyBoundAssertion(input.passkey, { actorId: ctx.auth.actorId, binding: expected });
  }
  const evidence: SigningEvidence = {
    slotId: slot.slotId,
    party: slot.party,
    userId: ctx.auth.actorId,
    actingOrgId: session.actingOrgId,
    name: slot.name,
    capacity: slot.capacity,
    authority: slot.authority,
    consentTextVersion: agreement.issued!.consentTextVersion,
    consentText: consentText(legalName),
    signedPdfBasisHash: agreement.issued!.pdfHash,
    artifactId: artifact.id,
    imageHash: artifact.imageHash!,
    sessionId: session.id,
    signedAt: new Date().toISOString(),
    stepUp: how,
    correlationId: ctx.correlationId,
    commandKey: key,
    level,
    ...(passkey ? { passkey } : {}),
  };
  const signatures = [...agreement.signatures, evidence];
  const status: AgreementStatus = executionComplete(agreement, signatures) ? 'FINALISING' : 'PARTIALLY_SIGNED';
  commit(ctx, agreement, { eventType: 'AGREEMENT_SIGNATURE_RECORDED' }, { signatures }, status, 'sign', `${slot.name} signed for ${legalName}${level === 'ADVANCED' ? ' (advanced, by passkey)' : ''}`, undefined, { key, hash });
  return receipt(agreement, evidence, status, false);
}

/**
 * Whether every party has executed: every field signed, and every witnessed
 * signature attested by its witness.
 */
export function executionComplete(agreement: SubcontractAgreement, signatures: SigningEvidence[]): boolean {
  return agreement.slots.every((slot) => {
    const signed = signatures.find((entry) => entry.slotId === slot.slotId);
    return Boolean(signed && (!slot.witnessed || signed.witness));
  });
}

export type WitnessInput = { signingSessionId: string; name: string; address: string; occupation?: string; declaration: boolean };

/** What the witness declares, word for word. */
export const witnessDeclaration = (witness: string, signatory: string, legalName: string): string =>
  `I, ${witness}, was physically present with ${signatory} when they signed this deed for ${legalName}, and I attest their signature. I am not a party to this deed and I am not signing it for any party.`;

/**
 * The witness attests a deed signature (Companies Act 2006 s44(2)(b)): in the
 * signatory's own signing session, still live, straight after the signature,
 * with the witness present to read and accept the declaration. The witness
 * is a person other than every signatory; the platform records who they say
 * they are and what they declared — it does not and cannot see that they
 * were in the room, and the record says so.
 */
export function attestWitness(platform: Platform, ctx: EngineContext, agreementId: string, version: number, input: WitnessInput, idempotencyKey: string | undefined): SignatureReceipt {
  requireCoordination(ctx);
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('agreement.witness', { agreementId, version, input });
  const agreement = revisionOf(ctx, agreementId, version);
  if (agreement.commands[key]) {
    if (agreement.commands[key] !== hash) throw new DomainError('IDEMPOTENCY_CONFLICT', 'That Idempotency-Key was already used for a different request. Use a new key for a new request.', 409);
    const done = agreement.signatures.find((entry) => entry.userId === ctx.auth.actorId && entry.witness);
    if (done) return receipt(agreement, done, agreement.status, true);
  }
  if (input?.declaration !== true) throw new DomainError('WITNESS_DECLARATION_REQUIRED', 'The witness reads the declaration and ticks it: that is the attestation.', 422, [{ field: 'declaration', message: 'Must be ticked' }]);
  const slot = agreement.slots.find((candidate) => candidate.userId === ctx.auth.actorId && candidate.witnessed);
  if (!slot) throw new DomainError('WITNESS_NOT_NEEDED', 'None of your signatures on this revision is one a witness attests.', 409);
  const signed = agreement.signatures.find((entry) => entry.slotId === slot.slotId);
  if (!signed) throw new DomainError('WITNESS_BEFORE_SIGNATURE', 'Sign first: the witness attests a signature they saw made.', 409);
  if (signed.witness) throw new DomainError('WITNESS_ALREADY_RECORDED', `${signed.witness.name} attested this signature at ${signed.witness.attestedAt}.`, 409);
  if (!SIGNABLE.includes(agreement.status)) throw new DomainError('AGREEMENT_REVISION_STALE', `Revision ${agreement.version} is ${agreement.status.toLowerCase().replace(/_/g, ' ')}.`, 412);
  let session: SigningSession;
  try {
    session = liveSession(ctx, agreement, slot, input.signingSessionId);
  } catch (error) {
    if (error instanceof DomainError && error.code === 'SIGNING_SESSION_EXPIRED') {
      throw new DomainError('WITNESS_TOO_LATE', 'The witness attests within the session the signature was made in, and it has closed. Without the attestation this execution is incomplete: the host revises the agreement and it is signed again with the witness present.', 409);
    }
    throw error;
  }
  if (session.id !== signed.sessionId) throw new DomainError('WITNESS_SESSION_MISMATCH', 'The witness attests in the session the signature was made in, straight after it. That session is not this one.', 409);
  const name = text(input.name, 'name', 3, 160);
  const address = text(input.address, 'address', 10, 400);
  const occupation = input.occupation ? text(input.occupation, 'occupation', 2, 160) : undefined;
  if (agreement.slots.some((candidate) => comparableName(candidate.name) === comparableName(name))) {
    throw new DomainError('WITNESS_IS_A_SIGNATORY', 'The witness is a signatory to this deed. A witness is somebody else.', 422, [{ field: 'name', message: 'A signatory' }]);
  }
  const legalName = slot.party === 'HOST' ? agreement.parties.host.legalName : agreement.parties.supplier.legalName;
  const witness = { name, address, ...(occupation ? { occupation } : {}), declaration: witnessDeclaration(name, slot.name, legalName), attestedAt: new Date().toISOString(), sessionId: session.id, recordedBy: ctx.auth.actorId };
  const signatures = agreement.signatures.map((entry) => (entry.slotId === slot.slotId ? { ...entry, witness } : entry));
  const status: AgreementStatus = executionComplete(agreement, signatures) ? 'FINALISING' : 'PARTIALLY_SIGNED';
  commit(ctx, agreement, { eventType: 'AGREEMENT_SIGNATURE_RECORDED' }, { signatures }, status, 'witness', `${name} attested ${slot.name}’s signature for ${legalName}`, undefined, { key, hash });
  return receipt(agreement, { ...signed, witness }, status, false);
}

/**
 * Everything that must be true before a signature is placed or a passkey is
 * asked to confirm one: the caller's slot, the revision open for signature
 * within its window, the issued PDF the caller read, no signature already in
 * the slot, a live session, the caller's own scanned and clean upload, and the
 * current consent statement.
 */
function readyToSign(platform: Platform, ctx: EngineContext, agreement: SubcontractAgreement & { version_: number }, input: Pick<SignInput, 'signingSessionId' | 'artifactId' | 'issuedPdfHash' | 'consentTextVersion'>) {
  const { slot, session, how } = readySlot(platform, ctx, agreement, input.signingSessionId, input.issuedPdfHash);
  const artifact = artifacts(ctx).find((entry) => entry.id === String(input.artifactId ?? ''));
  // Another person's scan, or one for another revision, is not acknowledged to exist.
  if (!artifact || artifact.userId !== ctx.auth.actorId || artifact.agreementRevisionId !== agreement.id || artifact.slotId !== slot.slotId) {
    throw new DomainError('SIGNATURE_ARTIFACT_NOT_FOUND', 'No such signature upload of yours on this revision.', 404, [{ field: 'artifactId', message: 'Not yours' }]);
  }
  if ((artifact.scanState !== 'CLEAN' && artifact.scanState !== 'NOT_SCANNED') || !artifact.imageHash) {
    throw new DomainError('SCAN_NOT_READY', artifact.scanState === 'INFECTED' ? 'That upload was refused by the malware scanner. Upload your signature again.' : 'Your signature has not been scanned yet. Try again shortly.', 409);
  }
  if (input.consentTextVersion !== agreement.issued!.consentTextVersion) {
    throw new DomainError('SIGNING_CONSENT_REQUIRED', 'The consent statement has changed since you read it. Read it again and tick it.', 422, [{ field: 'consentTextVersion', message: 'Not the current statement' }]);
  }
  const legalName = slot.party === 'HOST' ? agreement.parties.host.legalName : agreement.parties.supplier.legalName;
  return { slot, session, how, artifact, legalName };
}

/**
 * The caller's slot, open for signature within its window, not yet signed,
 * under a live signing session — what every way of signing needs. Where the
 * caller names the issued PDF it reviewed, that is checked too.
 */
function readySlot(platform: Platform, ctx: EngineContext, agreement: SubcontractAgreement & { version_: number }, sessionId: string, issuedPdfHash?: string) {
  const slot = callerSlot(platform, ctx, agreement);
  if (!SIGNABLE.includes(agreement.status) || !agreement.issued) {
    throw new DomainError('AGREEMENT_REVISION_STALE', `Revision ${agreement.version} is ${agreement.status.toLowerCase().replace(/_/g, ' ')}; it is not open for signature.${agreement.supersededBy ? ' A newer revision replaces it.' : ''}`, 412);
  }
  if (agreement.issued.signBy <= new Date().toISOString()) throw new DomainError('AGREEMENT_REVISION_STALE', 'The signing window for this revision has closed.', 412);
  if (issuedPdfHash !== undefined && String(issuedPdfHash ?? '') !== agreement.issued.pdfHash) {
    throw new DomainError('AGREEMENT_REVISION_STALE', 'The PDF you reviewed is not the one issued for signature. Open the agreement again.', 412, [{ field: 'issuedPdfHash', message: 'Not the issued PDF' }]);
  }
  const already = agreement.signatures.find((entry) => entry.slotId === slot.slotId);
  if (already) throw new DomainError('SIGNATURE_ALREADY_RECORDED', `You signed this revision at ${already.signedAt}.`, 409);
  const session = liveSession(ctx, agreement, slot, sessionId);
  const how = verification(ctx);
  return { slot, session, how };
}

/**
 * Sign with a qualified electronic signature made with the signatory's own
 * trust service: the detached CAdES signature over the issued PDF, uploaded.
 * Verified in full (`signing/cades.ts`) — over exactly the issued PDF, a
 * qualified certificate from a trusted service, not revoked — and issued to
 * the person whose field it is. Kept as restricted evidence; the receipt is
 * the same as any signature's.
 */
export async function signQualified(platform: Platform, ctx: EngineContext, agreementId: string, version: number, input: { signingSessionId: string; bytes: Buffer }, idempotencyKey: string | undefined): Promise<SignatureReceipt> {
  requireCoordination(ctx);
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('agreement.sign-qualified', { agreementId, version, signingSessionId: input.signingSessionId, cms: hashBytes(input.bytes) });
  const agreement = revisionOf(ctx, agreementId, version);
  const prior = agreement.signatures.find((entry) => entry.commandKey === key);
  if (prior) {
    if (agreement.commands[key] !== hash) throw new DomainError('IDEMPOTENCY_CONFLICT', 'That Idempotency-Key was already used for a different request. Use a new key for a new request.', 409);
    return receipt(agreement, prior, agreement.status, true);
  }
  if (levelOf(agreement) !== 'QUALIFIED') throw new DomainError('QUALIFIED_NOT_USED', 'This agreement is not signed with qualified signatures. Sign it in the signing panel.', 409);
  const { slot } = readySlot(platform, ctx, agreement, input.signingSessionId);
  const issued = await platform.evidence.fetch(ctx.tenantId, agreement.issued!.pdfHash);

  // Two ways to sign: a detached .p7s over the issued PDF, or the PDF itself
  // signed inside (PAdES), each signatory signing the PDF as the one before left it.
  // A revision takes one way, so every signature is over the same thing.
  const inside = isPdf(input.bytes);
  const detachedAlready = agreement.signatures.some((entry) => entry.qualified && !entry.qualified.embedded);
  if (inside && detachedAlready) throw new DomainError('QUALIFIED_MODE_MISMATCH', 'The signatures already on this revision are separate signature files over the issued PDF. Sign it the same way: upload the .p7s your signing tool makes over the issued PDF, not a signed PDF.', 409);
  if (!inside && agreement.signedPdf) throw new DomainError('QUALIFIED_MODE_MISMATCH', 'The signatures already on this revision are inside the PDF. Download the PDF as it now stands, sign inside it, and upload the signed PDF.', 409);
  const baseHash = agreement.signedPdf?.hash ?? agreement.issued!.pdfHash;
  let signedInside: { read: ReturnType<typeof readEmbeddedSignature>; pdfHash: string } | undefined;
  let content = issued.bytes;
  let signature = input.bytes;
  if (inside) {
    const base = agreement.signedPdf ? (await platform.evidence.fetch(ctx.tenantId, baseHash)).bytes : issued.bytes;
    if (agreement.signedPdf && !input.bytes.subarray(0, base.length).equals(base) && input.bytes.subarray(0, issued.bytes.length).equals(issued.bytes)) {
      throw new DomainError('AGREEMENT_SIGNED_PDF_STALE', 'Another signatory has signed inside the PDF since you downloaded it, and your copy does not have their signature. Download the PDF as it now stands and sign that.', 409);
    }
    const box = agreement.issued!.fields.find((field) => field.slotId === slot.slotId);
    if (!box) throw new DomainError('AGREEMENT_FIELD_MISSING', 'Your signature field is not in the issued PDF.', 409);
    const read = readEmbeddedSignature(base, input.bytes, box);
    signedInside = { read, pdfHash: hashBytes(input.bytes) };
    content = read.content;
    signature = read.cms;
  }
  const verified = await platform.qualifiedTrust.verify(signature, content);
  if (comparableName(verified.signer.name) !== comparableName(slot.name)) {
    throw new DomainError('QUALIFIED_NAME_MISMATCH', `The qualified certificate is ${verified.signer.name}’s, and this field is for ${slot.name}. The signatory signs with their own certificate; if that is their name, the host appoints them under it.`, 422);
  }
  // Time-stamped as it is received, where an authority is configured and the signature carries none:
  // added to a detached signature (CAdES-T); kept beside one inside a PDF, which cannot change.
  let cms = parseDetached(signature).cms;
  let stampedOnReceipt: QualifiedEvidence['stampedOnReceipt'];
  let archiveTimestampHash: string | undefined;
  if (platform.qualifiedTrust.stamps && !verified.timestamp) {
    const stamped = await platform.qualifiedTrust.stamp(checkSignature(parseDetached(cms), content).signatureValue);
    if (signedInside) {
      archiveTimestampHash = hashBytes(stamped.token);
      await platform.evidence.store(ctx.tenantId, archiveTimestampHash, stamped.token, 'application/pkcs7-mime');
    } else cms = withSignatureTimestamp(cms, stamped.token);
    stampedOnReceipt = { genTime: stamped.check.genTime, tsa: stamped.check.tsa };
  }
  const cmsHash = hashBytes(cms);
  await platform.evidence.store(ctx.tenantId, cmsHash, cms, 'application/pkcs7-signature');
  if (signedInside) await platform.evidence.store(ctx.tenantId, signedInside.pdfHash, input.bytes, 'application/pdf');
  const kept = { ...(await keepValidationData(platform, ctx.tenantId, verified.kept)), ...(archiveTimestampHash ? { archiveTimestampHash } : {}) };

  // Read again after the awaits: recorded only against the revision as it stands now.
  const current = revisionOf(ctx, agreementId, version);
  const again = current.signatures.find((entry) => entry.commandKey === key);
  if (again) return receipt(current, again, current.status, true);
  if (signedInside && (current.signedPdf?.hash ?? current.issued!.pdfHash) !== baseHash) {
    throw new DomainError('AGREEMENT_SIGNED_PDF_STALE', 'Another signatory signed inside the PDF while yours was being checked. Download the PDF as it now stands and sign that.', 409);
  }
  const { session, how } = readySlot(platform, ctx, current, input.signingSessionId);
  const legalName = slot.party === 'HOST' ? current.parties.host.legalName : current.parties.supplier.legalName;
  const evidenceRef = registerEvidence(ctx, { type: 'AGREEMENT_QUALIFIED_SIGNATURE', hash: cmsHash, description: `${current.reference} revision ${current.version}: ${slot.name}’s qualified signature for ${legalName}`, linkedEntities: [AGREEMENT(current.id)] });
  const evidence: SigningEvidence = {
    slotId: slot.slotId,
    party: slot.party,
    userId: ctx.auth.actorId,
    actingOrgId: session.actingOrgId,
    name: slot.name,
    capacity: slot.capacity,
    authority: slot.authority,
    consentTextVersion: 'QUALIFIED-SIGNATURE',
    consentText: `${slot.name} signed the issued PDF for ${legalName} with a qualified electronic signature.`,
    signedPdfBasisHash: current.issued!.pdfHash,
    sessionId: session.id,
    signedAt: new Date().toISOString(),
    stepUp: how,
    correlationId: ctx.correlationId,
    commandKey: key,
    level: 'QUALIFIED',
    qualified: {
      cmsHash,
      evidenceId: evidenceRef.refId,
      signer: verified.signer,
      chain: verified.chain,
      anchor: verified.anchor,
      revocation: verified.revocation,
      digestAlgorithm: verified.digestAlgorithm,
      ...(verified.signingTime ? { signingTime: verified.signingTime } : {}),
      ...(verified.timestamp ? { timestamp: verified.timestamp } : {}),
      validationTime: verified.validationTime,
      proofOfTime: verified.proofOfTime,
      ...(stampedOnReceipt ? { stampedOnReceipt } : {}),
      kept,
      ...(signedInside
        ? { embedded: { signedPdfHash: signedInside.pdfHash, byteRange: signedInside.read.byteRange, fieldName: signedInside.read.fieldName, appearance: signedInside.read.appearance, subFilter: signedInside.read.subFilter } }
        : {}),
      verifiedAt: verified.verifiedAt,
    },
  };
  const signatures = [...current.signatures, evidence];
  const status: AgreementStatus = executionComplete(current, signatures) ? 'FINALISING' : 'PARTIALLY_SIGNED';
  const signedPdf = signedInside ? { signedPdf: { hash: signedInside.pdfHash, bytes: input.bytes.length, signatures: (current.signedPdf?.signatures ?? 0) + 1 } } : {};
  commit(ctx, current, { eventType: 'AGREEMENT_SIGNATURE_RECORDED' }, { signatures, ...signedPdf }, status, 'sign', `${slot.name} signed for ${legalName} (qualified${signedInside ? ', inside the PDF' : ''}, certificate from ${verified.signer.issuer})`, [evidenceRef], { key, hash });
  return receipt(current, evidence, status, false);
}

/**
 * The exact statement a signatory's passkey signs for an advanced signature:
 * this revision, this field, the issued PDF by its hash, the consent statement
 * by its version and hash, the scan by its hash, the session and the person —
 * and a server nonce, so no two statements are alike. Canonical JSON, so it is
 * the same text whoever composes it.
 */
function signingBinding(agreement: SubcontractAgreement, slot: SignatorySlot, legalName: string, imageHash: string, sessionId: string, userId: string, nonce: string): string {
  return canonicalize({
    purpose: 'Sign subcontract agreement',
    agreementRevisionId: agreement.id,
    reference: agreement.reference,
    revision: agreement.version,
    slotId: slot.slotId,
    signsFor: legalName,
    signatoryUserId: userId,
    issuedPdfHash: agreement.issued!.pdfHash,
    consentTextVersion: agreement.issued!.consentTextVersion,
    consentTextHash: `sha256:${createHash('sha256').update(consentText(legalName), 'utf8').digest('hex')}`,
    imageHash,
    signingSessionId: sessionId,
    nonce,
  });
}

function bindingNonce(binding: unknown): string {
  try {
    const nonce = (JSON.parse(String(binding)) as { nonce?: unknown }).nonce;
    return typeof nonce === 'string' ? nonce : '';
  } catch {
    return '';
  }
}

/**
 * Ask the signatory's passkey to confirm an advanced signature: every check
 * signing makes, then a challenge derived from the binding. The browser hands
 * the options to the authenticator and sends the assertion with the signature.
 */
export function signatureChallenge(platform: Platform, ctx: EngineContext, agreementId: string, version: number, input: Pick<SignInput, 'signingSessionId' | 'artifactId' | 'issuedPdfHash' | 'consentTextVersion'>): { binding: string; publicKey: BoundAssertionOptions } {
  requireCoordination(ctx);
  const agreement = revisionOf(ctx, agreementId, version);
  const { slot, session, artifact, legalName } = readyToSign(platform, ctx, agreement, input);
  if (levelOf(agreement) !== 'ADVANCED') throw new DomainError('PASSKEY_NOT_USED', 'This agreement is signed with a simple electronic signature; no passkey confirmation is asked for.', 409);
  const binding = signingBinding(agreement, slot, legalName, artifact.imageHash!, session.id, ctx.auth.actorId, randomBytes(16).toString('base64url'));
  return { binding, publicKey: beginBoundAssertion(ctx.auth.actorId, binding) };
}

/**
 * Keep what a qualified signature's validation relied on — the anchor, the
 * chain, every revocation answer as received — in the tenancy's store by
 * hash, so it can be validated again later without asking anybody.
 */
async function keepValidationData(platform: Platform, tenantId: string, kept: { anchorDer: Buffer; chainDer: Buffer[]; revocation: Array<{ evidence: { kind: 'OCSP' | 'CRL'; url: string }; bytes: Buffer }> }): Promise<NonNullable<QualifiedEvidence['kept']>> {
  const store = async (bytes: Buffer, type: string) => {
    const hash = hashBytes(bytes);
    if (!(await platform.evidence.holds(tenantId, hash))) await platform.evidence.store(tenantId, hash, bytes, type);
    return hash;
  };
  return {
    anchorHash: await store(kept.anchorDer, 'application/pkix-cert'),
    chainHashes: await Promise.all(kept.chainDer.map((der) => store(der, 'application/pkix-cert'))),
    revocation: await Promise.all(kept.revocation.map(async (answer) => ({ kind: answer.evidence.kind, url: answer.evidence.url, hash: await store(answer.bytes, answer.evidence.kind === 'OCSP' ? 'application/ocsp-response' : 'application/pkix-crl') }))),
  };
}

/** The witness's attestation, for the right-hand column of a witnessed field. */
function witnessLines(entry: SigningEvidence): { witness?: string[] } {
  if (!entry.witness) return {};
  const address = entry.witness.address.length > 46 ? `${entry.witness.address.slice(0, 45)}…` : entry.witness.address;
  return { witness: [`Attested by ${entry.witness.name}`, ...(entry.witness.occupation ? [entry.witness.occupation] : []), address, `${entry.witness.attestedAt.slice(0, 19).replace('T', ' ')} UTC`, 'Presence declared by the witness'] };
}

/** The kept revocation answers of a qualified signature, as bytes. */
async function keptRevocation(platform: Platform, tenantId: string, entry: QualifiedEvidence): Promise<Array<{ kind: 'OCSP' | 'CRL'; url: string; bytes: Buffer }>> {
  return Promise.all((entry.kept?.revocation ?? []).map(async (answer) => ({ kind: answer.kind, url: answer.url, bytes: (await platform.evidence.fetch(tenantId, answer.hash)).bytes })));
}

/**
 * A qualified signature's CMS and the bytes it covers: a detached one and the
 * issued PDF, or one inside a signed PDF and its byte ranges, read from the
 * PDF as it stood after that signature.
 */
async function signedBytes(platform: Platform, tenantId: string, qualified: QualifiedEvidence, issued: Buffer): Promise<{ cms: Buffer; content: Buffer }> {
  if (qualified.embedded) return signedRange((await platform.evidence.fetch(tenantId, qualified.embedded.signedPdfHash)).bytes, qualified.embedded.byteRange);
  return { cms: (await platform.evidence.fetch(tenantId, qualified.cmsHash)).bytes, content: issued };
}

/**
 * Every qualified signature on a revision, validated again from what was kept
 * when it was accepted, as at the time it was validated — offline. For a
 * party to the agreement, or a reader of awards.
 */
export async function signatureValidation(platform: Platform, ctx: EngineContext, agreementId: string, version: number): Promise<{ reports: Array<{ slotId: string; name: string; report: RevalidationReport }> }> {
  requireCoordination(ctx);
  const agreement = revisionOf(ctx, agreementId, version);
  if (isSupplierCaller(ctx)) {
    if (!supplierMaySee(ctx, agreement)) throw new DomainError('AGREEMENT_NOT_FOUND', 'No such agreement revision on this project.', 404);
  } else if (!agreement.slots.some((slot) => slot.userId === ctx.auth.actorId && slot.party === 'HOST')) {
    authorise(ctx, 'PROCUREMENT_AWARD', 'R', { dataSensitivity: 'COMMERCIAL_L3' });
  }
  const issued = agreement.issued ? (await platform.evidence.fetch(ctx.tenantId, agreement.issued.pdfHash)).bytes : Buffer.alloc(0);
  const reports: Array<{ slotId: string; name: string; report: RevalidationReport }> = [];
  for (const entry of agreement.signatures) {
    const qualified = entry.qualified;
    if (!qualified?.kept) continue;
    const { cms, content } = await signedBytes(platform, ctx.tenantId, qualified, issued);
    const report = platform.qualifiedTrust.revalidate(cms, content, {
      revocation: await keptRevocation(platform, ctx.tenantId, qualified),
      anchorDer: (await platform.evidence.fetch(ctx.tenantId, qualified.kept.anchorHash)).bytes,
      chainDer: await Promise.all(qualified.kept.chainHashes.map(async (hash) => (await platform.evidence.fetch(ctx.tenantId, hash)).bytes)),
      ...(qualified.kept.archiveTimestampHash ? { archiveTimestamp: (await platform.evidence.fetch(ctx.tenantId, qualified.kept.archiveTimestampHash)).bytes } : {}),
    }, new Date(qualified.verifiedAt));
    reports.push({ slotId: entry.slotId, name: entry.name, report });
  }
  return { reports };
}

// --- Finalisation ---------------------------------------------------------------------

const inFlight = new Set<string>();

function placementsEqual(a: FieldPlacement[], b: FieldPlacement[]): boolean {
  if (a.length !== b.length) return false;
  const close = (x: number, y: number) => Math.abs(x - y) < 0.01;
  return a.every((field, index) => {
    const other = b[index]!;
    return field.slotId === other.slotId && field.page === other.page && close(field.x, other.x) && close(field.y, other.y) && close(field.width, other.width) && close(field.height, other.height);
  });
}

/** A test seam for the renderer only: finalisation is otherwise exactly what runs in production. */
export type FinaliseOptions = { render?: typeof renderAgreement };

/**
 * Render, verify, store and record the executed agreement. Safe to run twice:
 * a second run finds it executed and does nothing; two at once in one process
 * are one run.
 */
export async function finaliseAgreement(platform: Platform, where: { tenantId: string; projectId: string; id: string }, options: FinaliseOptions = {}): Promise<{ executed: boolean; error?: string }> {
  if (inFlight.has(where.id)) return { executed: false, error: 'Already finalising.' };
  inFlight.add(where.id);
  const ctx = systemContext(platform, where.tenantId, where.projectId, `agreement-finalise-${where.id}`);
  try {
    const record = ctx.ledger.get(AGREEMENT(where.id));
    if (!record) return { executed: false, error: 'No such agreement.' };
    const agreement = { ...(record.state as unknown as SubcontractAgreement), version_: record.version };
    if (agreement.status === 'EXECUTED') return { executed: true };
    if (agreement.status !== 'FINALISING' || !agreement.issued) return { executed: false, error: `It is ${agreement.status}.` };
    try {
      const snapshotHeld = await platform.evidence.fetch(where.tenantId, agreement.issued.snapshotHash);
      const snapshot = JSON.parse(snapshotHeld.bytes.toString('utf8')) as ExportDocument;
      const level = levelOf(agreement);
      const fills = new Map<string, SignatureFill>();
      const qualified: Array<{ cms: Buffer; revocation: Array<{ kind: 'OCSP' | 'CRL'; bytes: Buffer }> }> = [];
      let issuedPdf: Buffer | undefined;
      let signedHead: Buffer | undefined;
      for (const entry of agreement.signatures) {
        // An advanced signature is checked again from its own evidence before it is placed.
        if (level === 'ADVANCED' && !(entry.passkey && checkBoundEvidence(entry.passkey))) throw new Error(`${entry.name}’s passkey confirmation does not verify.`);
        if (entry.qualified) {
          // A qualified signature is the signature file itself: checked again over what it signs, and the field says so.
          issuedPdf ??= (await platform.evidence.fetch(where.tenantId, agreement.issued.pdfHash)).bytes;
          const { cms, content } = await signedBytes(platform, where.tenantId, entry.qualified, issuedPdf);
          try {
            checkSignature(parseDetached(cms), content);
          } catch {
            throw new Error(`${entry.name}’s qualified signature no longer verifies over what it signed.`);
          }
          if (entry.qualified.embedded) {
            // Every signature inside the PDF is in the final signed PDF: each file is a prefix of the last.
            signedHead ??= agreement.signedPdf ? (await platform.evidence.fetch(where.tenantId, agreement.signedPdf.hash)).bytes : undefined;
            const own = (await platform.evidence.fetch(where.tenantId, entry.qualified.embedded.signedPdfHash)).bytes;
            if (!signedHead || !signedHead.subarray(0, own.length).equals(own)) throw new Error(`${entry.name}’s signature is not in the signed PDF as it now stands.`);
          } else qualified.push({ cms, revocation: await keptRevocation(platform, where.tenantId, entry.qualified) });
          const service = /CN=([^,]+)/.exec(entry.qualified.signer.issuer)?.[1] ?? entry.qualified.signer.issuer;
          fills.set(entry.slotId, { mark: 'Qualified electronic signature', lines: [`Signed by ${entry.name}, ${entry.capacity}`, `${entry.signedAt.slice(0, 19).replace('T', ' ')} UTC · certificate from ${service}`], ...witnessLines(entry) });
          continue;
        }
        if (!entry.imageHash) throw new Error(`${entry.name}’s signature has no image to place.`);
        const image = await platform.evidence.fetch(signatureNamespace(where.tenantId), entry.imageHash);
        fills.set(entry.slotId, { png: image.bytes, lines: [`Signed by ${entry.name}, ${entry.capacity}`, `${entry.signedAt.slice(0, 19).replace('T', ' ')} UTC · consent ${entry.consentTextVersion}${entry.level === 'ADVANCED' ? ' · advanced, confirmed by passkey' : ''}`], ...witnessLines(entry) });
      }
      if (agreement.slots.some((slot) => !fills.has(slot.slotId))) throw new Error('A signature is missing.');
      if (!executionComplete(agreement, agreement.signatures)) throw new Error('A witnessed signature has not been attested.');
      for (const annex of agreement.annexes) {
        if (!(await platform.evidence.holds(where.tenantId, annex.evidenceHash))) throw new Error(`Annex “${annex.title}” is no longer held.`);
      }
      const rendition = (options.render ?? renderAgreement)(snapshot, { fills });
      if (rendition.pages !== agreement.issued.pages) throw new Error(`The executed rendition has ${rendition.pages} pages; the issued one has ${agreement.issued.pages}.`);
      if (!placementsEqual(rendition.fields, agreement.issued.fields)) throw new Error('A signature field is not where the issued rendition put it.');
      if (rendition.fields.some((field) => !field.filled)) throw new Error('A signature field was left empty.');
      // Sealed where a seal is configured, and always for advanced signatures;
      // the seal is checked as a reader would check it before anything is kept.
      let pdf = rendition.pdf;
      let seal: NonNullable<SubcontractAgreement['final']>['seal'];
      if (platform.seal.configured || level === 'ADVANCED') {
        const sealedAt = new Date();
        // Time-stamped (PAdES B-T) where an authority is configured.
        let stampedAt: string | undefined;
        const stamp = platform.qualifiedTrust.stamps
          ? async (signatureValue: Buffer) => {
              const stamped = await platform.qualifiedTrust.stamp(signatureValue);
              stampedAt = stamped.check.genTime;
              return stamped.token;
            }
          : undefined;
        pdf = await platform.seal.seal(rendition.pdf, { name: agreement.parties.host.legalName, reason: `${agreement.reference} revision ${agreement.version}, executed`, at: sealedAt, ...(stamp ? { stamp } : {}) });
        const described = platform.seal.describe();
        const check = verifySeal(pdf);
        if (!check.valid || check.fingerprint256 !== described.fingerprint256) throw new Error('The seal on the executed PDF does not verify.');
        seal = { subject: described.subject, issuer: described.issuer, selfSigned: described.selfSigned, fingerprint256: described.fingerprint256, sealedAt: sealedAt.toISOString(), qualified: described.qualified, device: described.device, ...(stampedAt ? { timestampedAt: stampedAt } : {}) };
      }
      const pdfHash = hashBytes(pdf);
      await platform.evidence.store(where.tenantId, pdfHash, pdf, 'application/pdf');
      // Qualified signatures travel with what they sign: detached ones in an
      // ASiC-S container with the issued PDF; ones inside the PDF are the signed PDF.
      let container: NonNullable<SubcontractAgreement['final']>['container'];
      if (qualified.length) {
        const bytes = signatureContainer(qualified, issuedPdf!, `${agreement.reference}-rev${agreement.version}.pdf`);
        container = { hash: hashBytes(bytes), bytes: bytes.length, filename: `${agreement.reference}-rev${agreement.version}-signed.asics`, contentType: 'application/vnd.etsi.asic-s+zip' };
        await platform.evidence.store(where.tenantId, container.hash, bytes, 'application/vnd.etsi.asic-s+zip');
      } else if (signedHead && agreement.signedPdf) {
        container = { hash: agreement.signedPdf.hash, bytes: signedHead.length, filename: `${agreement.reference}-rev${agreement.version}-signed.pdf`, contentType: 'application/pdf' };
      }

      // Re-read after the store: recorded only if it is still waiting for this.
      const now = ctx.ledger.get(AGREEMENT(where.id))!;
      const current = { ...(now.state as unknown as SubcontractAgreement), version_: now.version };
      if (current.status !== 'FINALISING') return { executed: current.status === 'EXECUTED' };
      const at = new Date().toISOString();
      const evidence = registerEvidence(ctx, { type: 'SUBCONTRACT_AGREEMENT_EXECUTED', hash: pdfHash, description: `${current.reference} revision ${current.version}, executed`, linkedEntities: [AGREEMENT(current.id)] });
      const deliveries: AgreementDelivery[] = (['HOST', 'SUPPLIER'] as const).map((party) => {
        const recipient = party === 'HOST' ? current.recipients!.host : current.recipients!.supplier;
        return { deliveryId: `${current.id}-${party}`, party, entityId: recipient.entityId, legalName: recipient.legalName, address: recipient.address, verificationId: recipient.verificationId, status: 'PENDING', attempts: [] };
      });
      const containerEvidence = container ? registerEvidence(ctx, { type: 'AGREEMENT_SIGNATURE_CONTAINER', hash: container.hash, description: container.contentType === 'application/pdf' ? `${current.reference} revision ${current.version}: the issued PDF with every qualified signature inside it (PAdES)` : `${current.reference} revision ${current.version}: the issued PDF and its qualified signatures (ASiC-S)`, linkedEntities: [AGREEMENT(current.id)] }) : undefined;
      const filed = fileContract(ctx, current, { fileHash: pdfHash, executedVia: 'PLATFORM', evidence, ...(container ? { signatures: { hash: container.hash, filename: container.filename } } : {}) });
      commit(ctx, current, { eventType: 'AGREEMENT_EXECUTED' }, {
        filed,
        final: {
          pdfHash,
          bytes: pdf.length,
          pages: rendition.pages,
          executedAt: at,
          renditionVersion: 1,
          manifest: {
            issuedPdfHash: current.issued!.pdfHash,
            snapshotHash: current.issued!.snapshotHash,
            annexes: current.annexes.map((annex) => ({ title: annex.title, kind: annex.kind, hash: annex.evidenceHash })),
            signatures: current.signatures.map((entry) => ({ slotId: entry.slotId, ...(entry.imageHash ? { imageHash: entry.imageHash } : {}), ...(entry.qualified ? { cmsHash: entry.qualified.cmsHash } : {}), signedAt: entry.signedAt })),
          },
          ...(seal ? { seal } : {}),
          ...(container ? { container } : {}),
          ...(current.executionProfile === 'DEED' ? { deed: { deliveredAt: at, statement: `Delivered as a deed by ${current.parties.host.legalName} and ${current.parties.supplier.legalName} on ${at.slice(0, 10)}, the date the last party executed it, as its face states.` } } : {}),
        },
        deliveries,
        finalisation: { attempts: (current.finalisation?.attempts ?? 0) + 1, lastAttemptAt: at },
      }, 'EXECUTED', 'execute', undefined, [evidence, ...(containerEvidence ? [containerEvidence] : [])]);
      supersedePrevious(ctx, current);
      return { executed: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const now = ctx.ledger.get(AGREEMENT(where.id))!;
      const current = { ...(now.state as unknown as SubcontractAgreement), version_: now.version };
      if (current.status === 'FINALISING') {
        commit(ctx, current, { eventType: 'AGREEMENT_FINALISATION_FAILED' }, { finalisation: { attempts: (current.finalisation?.attempts ?? 0) + 1, lastError: message.slice(0, 500), lastAttemptAt: new Date().toISOString() } }, 'FINALISING', 'finalise-failed', message.slice(0, 200));
      }
      return { executed: false, error: message };
    }
  } finally {
    inFlight.delete(where.id);
  }
}

/** A person asking for finalisation to run again, after the cause of a failure is fixed. */
export async function retryFinalisation(platform: Platform, ctx: EngineContext, agreementId: string, version: number): Promise<{ executed: boolean; error?: string }> {
  requireCoordination(ctx);
  if (isSupplierCaller(ctx)) throw new ForbiddenError('The host runs finalisation again.', 'SUPPLIER_SCOPE');
  authorise(ctx, 'PROCUREMENT_AWARD', 'U');
  const agreement = revisionOf(ctx, agreementId, version);
  if (agreement.status !== 'FINALISING') throw new DomainError('AGREEMENT_STATE_CONFLICT', `Revision ${version} is ${agreement.status}; only a revision waiting for finalisation is finalised.`, 409);
  const result = await finaliseAgreement(platform, { tenantId: ctx.tenantId, projectId: ctx.projectId, id: agreement.id });
  if (result.executed) await dispatchDeliveries(platform, { tenantId: ctx.tenantId, projectId: ctx.projectId, id: agreement.id });
  return result;
}

// --- Delivery ---------------------------------------------------------------------------

const sending = new Set<string>();

/**
 * The organisation's main address as it stands at dispatch. Changed since the
 * agreement was issued and verified, the recipient snapshot is refreshed on the
 * record and the copy goes there; missing or not verified, nothing is sent and
 * the delivery says why, for the host to resolve and send again.
 */
function reviewRecipient(platform: Platform, ctx: EngineContext, id: string, delivery: AgreementDelivery): AgreementDelivery | undefined {
  const record = ctx.ledger.get(AGREEMENT(id))!;
  const agreement = { ...(record.state as unknown as SubcontractAgreement), version_: record.version };
  const subject = delivery.party === 'HOST' ? { kind: 'HOST' as const, tenantId: ctx.tenantId } : { kind: 'SUPPLIER' as const, tenantId: ctx.tenantId, supplierId: agreement.supplierId };
  const now = verifiedAddress(platform, subject);
  if ('missing' in now) {
    const attempt: DeliveryAttempt = { attemptId: ulid(), messageId: '', at: new Date().toISOString(), by: SYSTEM_ACTOR, address: delivery.address, verificationId: delivery.verificationId, attached: false, outcome: 'FAILED', response: `Not sent: recipient review needed. ${now.missing}`.slice(0, 500) };
    const deliveries = agreement.deliveries.map((entry) => (entry.deliveryId === delivery.deliveryId ? { ...entry, status: 'FAILED' as const, attempts: [...entry.attempts, attempt] } : entry));
    commit(ctx, agreement, { eventType: 'AGREEMENT_DELIVERY_FAILED' }, { deliveries }, agreement.status, 'recipient-review', `${delivery.party.toLowerCase()} copy held: ${now.missing}`);
    return undefined;
  }
  if (now.address === delivery.address) return delivery;
  const recipients = { ...agreement.recipients!, [delivery.party === 'HOST' ? 'host' : 'supplier']: now };
  const deliveries = agreement.deliveries.map((entry) => (entry.deliveryId === delivery.deliveryId ? { ...entry, address: now.address, verificationId: now.verificationId } : entry));
  commit(ctx, agreement, { eventType: 'AGREEMENT_DELIVERY_RECONCILED' }, { recipients, deliveries }, agreement.status, 'recipient-review', `${delivery.party.toLowerCase()} recipient ${delivery.address} → ${now.address}, verified ${now.verifiedAt.slice(0, 10)}`);
  return { ...delivery, address: now.address, verificationId: now.verificationId };
}

/** The local part of the Message-ID: how a bounce finds its delivery again. */
export const deliveryMessageId = (tenantId: string, attemptId: string): string => `agr.${tenantId}.${attemptId}`;

async function sendOne(platform: Platform, ctx: EngineContext, agreement: SubcontractAgreement, delivery: AgreementDelivery, by: string): Promise<void> {
  const final = agreement.final!;
  const held = await platform.evidence.fetch(ctx.tenantId, final.pdfHash);
  // Qualified signatures go with it: the container is the signed instrument, the PDF its readable record.
  const container = final.container ? await platform.evidence.fetch(ctx.tenantId, final.container.hash) : undefined;
  const attach = held.bytes.length + (container?.bytes.length ?? 0) <= config.agreements.attachmentMaxBytes;
  const attemptId = ulid();
  const messageId = deliveryMessageId(ctx.tenantId, attemptId);
  const projectName = String(ctx.ledger.get({ refType: 'Project', refId: ctx.projectId })?.state.name ?? ctx.projectId);
  const packages = agreement.coverage.map((entry) => entry.packageCode).join(', ');
  const link = `${config.publicBaseUrl.replace(/\/$/, '')}/app/${delivery.party === 'HOST' ? 'coordination' : 'mywork'}`;
  const raw = buildTransactionalMime({
    to: delivery.address,
    toName: delivery.legalName,
    subject: `Executed subcontract agreement ${agreement.reference} revision ${agreement.version} — ${projectName}`,
    text:
      `The subcontract agreement between ${agreement.parties.host.legalName} and ${agreement.parties.supplier.legalName} has been signed by both parties.\n\n` +
      `Project: ${projectName}\nPackages: ${packages}\nAgreement: ${agreement.reference}, revision ${agreement.version}\nExecuted: ${final.executedAt.slice(0, 19).replace('T', ' ')} UTC\n` +
      `SHA-256 of the executed PDF: ${final.pdfHash.replace(/^sha256:/, '')}\n` +
      (final.seal ? `Sealed by ${final.seal.subject}, certificate fingerprint ${final.seal.fingerprint256}. How to check the seal: ${config.publicBaseUrl.replace(/\/$/, '')}/v1/agreement-seal/verify\n` : '') +
      (final.container
        ? final.container.contentType === 'application/pdf'
          ? `Signed with qualified electronic signatures inside the PDF. ${final.container.filename} is the PDF issued for signature with every signature in it (PAdES, SHA-256 ${final.container.hash.replace(/^sha256:/, '')}); any PDF reader that checks signatures shows them.\n`
          : `Signed with qualified electronic signatures. ${final.container.filename} holds the PDF issued for signature and every signature over it (ASiC-S, SHA-256 ${final.container.hash.replace(/^sha256:/, '')}); a qualified-signature validator opens it as it is.\n`
        : '') +
      '\n' +
      (attach
        ? 'The executed agreement is attached. The same PDF is in your workspace on CONSTRUX:\n'
        : `The executed agreement is ${Math.round(held.bytes.length / 1_048_576)}MB, over what this message can carry. Download the same PDF from your workspace on CONSTRUX (sign-in required):\n`) +
      `${link}\n\nThis message is sent to ${delivery.legalName}'s verified main address. It is not formal service of any notice under the agreement.`,
    messageId,
    ...(attach
      ? {
          attachments: [
            { filename: `${agreement.reference}-rev${agreement.version}-executed.pdf`, contentType: 'application/pdf', bytes: held.bytes },
            ...(container && final.container ? [{ filename: final.container.filename, contentType: final.container.contentType ?? 'application/vnd.etsi.asic-s+zip', bytes: container.bytes }] : []),
          ],
        }
      : {}),
  });
  let outcome: DeliveryAttempt['outcome'];
  let response: string;
  if (!config.smtp.host) {
    outcome = 'FAILED';
    response = 'No mail relay is configured on this deployment (SMTP_HOST).';
  } else {
    try {
      const result = await sendMail({ from: config.notifications.fromAddress, to: delivery.address, raw });
      outcome = result.indeterminate ? 'AMBIGUOUS' : result.accepted ? 'SENT' : 'FAILED';
      response = result.response;
    } catch (error) {
      outcome = 'FAILED';
      response = error instanceof Error ? error.message : String(error);
    }
  }
  const now = ctx.ledger.get(AGREEMENT(agreement.id))!;
  const current = { ...(now.state as unknown as SubcontractAgreement), version_: now.version };
  const attempt: DeliveryAttempt = { attemptId, messageId, at: new Date().toISOString(), by, address: delivery.address, verificationId: delivery.verificationId, attached: attach, outcome, response: response.slice(0, 500) };
  const deliveries = current.deliveries.map((entry) => (entry.deliveryId === delivery.deliveryId ? { ...entry, address: delivery.address, verificationId: delivery.verificationId, status: outcome, attached: attach, attempts: [...entry.attempts, attempt] } : entry));
  commit(ctx, current, { eventType: outcome === 'FAILED' ? 'AGREEMENT_DELIVERY_FAILED' : 'AGREEMENT_DELIVERY_ATTEMPTED' }, { deliveries }, current.status, 'deliver', `${delivery.party.toLowerCase()} ${outcome.toLowerCase()}${attach ? '' : ' (link only, over the attachment limit)'}`);
}

type DeliveryAttempt = AgreementDelivery['attempts'][number];

/** Send every delivery still PENDING on an executed revision — or, on a retry, the one named, to the address verified now. */
export async function dispatchDeliveries(platform: Platform, where: { tenantId: string; projectId: string; id: string }, only?: { deliveryId: string; by: string; address: string; verificationId: string }): Promise<void> {
  const ctx = systemContext(platform, where.tenantId, where.projectId, `agreement-deliver-${where.id}`);
  const record = ctx.ledger.get(AGREEMENT(where.id));
  if (!record) return;
  const agreement = record.state as unknown as SubcontractAgreement;
  if ((agreement.status !== 'EXECUTED' && agreement.status !== 'SUPERSEDED') || !agreement.final) return;
  for (const delivery of agreement.deliveries) {
    if (only ? delivery.deliveryId !== only.deliveryId : delivery.status !== 'PENDING') continue;
    const lock = `${where.id}:${delivery.deliveryId}`;
    if (sending.has(lock)) continue;
    sending.add(lock);
    try {
      const fresh = (ctx.ledger.get(AGREEMENT(where.id))!.state as unknown as SubcontractAgreement).deliveries.find((entry) => entry.deliveryId === delivery.deliveryId)!;
      if (!only && fresh.status !== 'PENDING') continue;
      if (only) {
        await sendOne(platform, ctx, agreement, { ...fresh, address: only.address, verificationId: only.verificationId }, only.by);
        continue;
      }
      // Recipient review before dispatch: the address on record now, verified, or nothing is sent.
      const reviewed = reviewRecipient(platform, ctx, where.id, fresh);
      if (reviewed) await sendOne(platform, ctx, agreement, reviewed, SYSTEM_ACTOR);
    } finally {
      sending.delete(lock);
    }
  }
}

/**
 * Send one recipient again: after a failure, or a bounce once the address has
 * been verified again. The address is re-read from the organisation's profile;
 * if it changed, the agreement's recipient is refreshed to the newly verified
 * one and the change is on the record.
 */
export async function retryDelivery(platform: Platform, ctx: EngineContext, agreementId: string, version: number, deliveryId: string, input: { reason: string }): Promise<{ deliveryId: string; status: DeliveryAttempt['outcome'] | 'PENDING'; address: string }> {
  requireCoordination(ctx);
  if (isSupplierCaller(ctx)) throw new ForbiddenError('The host retries a delivery.', 'SUPPLIER_SCOPE');
  authorise(ctx, 'PROCUREMENT_AWARD', 'U');
  const reason = text(input.reason, 'reason', 5, 500);
  const agreement = revisionOf(ctx, agreementId, version);
  const delivery = agreement.deliveries.find((entry) => entry.deliveryId === deliveryId);
  if (!delivery) throw new DomainError('DELIVERY_NOT_FOUND', 'No such delivery on this revision.', 404);
  if (delivery.status === 'AMBIGUOUS') throw new DomainError('DELIVERY_NEEDS_RECONCILIATION', 'The relay took this message and never confirmed it. Find out whether it arrived, and record that, before sending again.', 409);
  if (delivery.status === 'SENT' || delivery.status === 'PENDING') throw new DomainError('DELIVERY_STATE_CONFLICT', `This delivery is ${delivery.status.toLowerCase()}; only a failed or bounced one is sent again.`, 409);
  const subject = delivery.party === 'HOST' ? { kind: 'HOST' as const, tenantId: ctx.tenantId } : { kind: 'SUPPLIER' as const, tenantId: ctx.tenantId, supplierId: agreement.supplierId };
  const address = verifiedAddress(platform, subject);
  if ('missing' in address) throw new DomainError('RECIPIENT_UNVERIFIED', `${address.missing} Verify it, then retry.`, 409);
  if (delivery.status === 'BOUNCED' && delivery.bounce && address.verifiedAt <= delivery.bounce.at) {
    throw new DomainError('RECIPIENT_NOT_CORRECTED', `${delivery.address} bounced at ${delivery.bounce.at}. Correct the address and verify it (or verify it again), then retry.`, 409);
  }
  if (address.address !== delivery.address) {
    // Recipient review: the snapshot is refreshed to the address verified now, on the record.
    const recipients = { ...agreement.recipients!, [delivery.party === 'HOST' ? 'host' : 'supplier']: address };
    commit(ctx, agreement, { eventType: 'AGREEMENT_DELIVERY_RECONCILED' }, { recipients }, agreement.status, 'recipient-review', `${delivery.party.toLowerCase()} recipient ${delivery.address} → ${address.address}: ${reason}`);
  }
  await dispatchDeliveries(platform, { tenantId: ctx.tenantId, projectId: ctx.projectId, id: agreement.id }, { deliveryId, by: ctx.auth.actorId, address: address.address, verificationId: address.verificationId });
  const after = revisionOf(ctx, agreementId, version).deliveries.find((entry) => entry.deliveryId === deliveryId)!;
  return { deliveryId, status: after.status as DeliveryAttempt['outcome'], address: after.address };
}

/** A person's finding on an AMBIGUOUS send: it arrived, or it did not (and may then be retried). */
export function reconcileDelivery(ctx: EngineContext, agreementId: string, version: number, deliveryId: string, input: { decision: 'DELIVERED' | 'NOT_DELIVERED'; reason: string }): { deliveryId: string; status: 'SENT' | 'FAILED' } {
  requireCoordination(ctx);
  if (isSupplierCaller(ctx)) throw new ForbiddenError('The host reconciles a delivery.', 'SUPPLIER_SCOPE');
  authorise(ctx, 'PROCUREMENT_AWARD', 'U');
  if (input.decision !== 'DELIVERED' && input.decision !== 'NOT_DELIVERED') throw new DomainError('FIELD_INVALID', 'decision is DELIVERED or NOT_DELIVERED.', 422, [{ field: 'decision', message: 'DELIVERED or NOT_DELIVERED' }]);
  const reason = text(input.reason, 'reason', 10, 1000);
  const agreement = revisionOf(ctx, agreementId, version);
  const delivery = agreement.deliveries.find((entry) => entry.deliveryId === deliveryId);
  if (!delivery) throw new DomainError('DELIVERY_NOT_FOUND', 'No such delivery on this revision.', 404);
  if (delivery.status !== 'AMBIGUOUS') throw new DomainError('DELIVERY_STATE_CONFLICT', 'Only a delivery the relay never confirmed is reconciled.', 409);
  const status = input.decision === 'DELIVERED' ? 'SENT' : 'FAILED';
  const deliveries = agreement.deliveries.map((entry) => (entry.deliveryId === deliveryId ? { ...entry, status, reconciled: [...(entry.reconciled ?? []), { at: new Date().toISOString(), by: ctx.auth.actorId, decision: input.decision, reason }] } : entry)) as AgreementDelivery[];
  commit(ctx, agreement, { eventType: 'AGREEMENT_DELIVERY_RECONCILED' }, { deliveries }, agreement.status, 'reconcile', reason);
  return { deliveryId, status };
}

/**
 * A bounce report naming an agreement delivery (from the relay's DSN). Marks
 * that recipient BOUNCED; the executed status, the PDF and the other
 * recipient are untouched.
 */
export function recordAgreementBounce(platform: Platform, messageId: string, input: { email: string; diagnostic: string }): { outcome: 'RECORDED' | 'ALREADY_RECORDED' | 'NOT_OURS'; detail: string } {
  const match = /^agr\.([0-9A-Za-z_-]{1,64})\.([0-9A-Z]{26})$/.exec(messageId);
  if (!match || !platform.tenants().some((tenant) => tenant.id === match[1])) return { outcome: 'NOT_OURS', detail: 'No agreement delivery has that message id.' };
  const [, tenantId, attemptId] = match;
  for (const record of platform.ledger.listByTenant(tenantId!, 'SubcontractAgreement')) {
    const agreement = record.state as unknown as SubcontractAgreement;
    const delivery = agreement.deliveries.find((entry) => entry.attempts.some((attempt) => attempt.attemptId === attemptId));
    if (!delivery) continue;
    const attempt = delivery.attempts.find((entry) => entry.attemptId === attemptId)!;
    if (attempt.address !== input.email.trim().toLowerCase()) return { outcome: 'NOT_OURS', detail: 'The bounced address is not the one that delivery went to.' };
    if (delivery.attempts.at(-1)!.attemptId !== attemptId) return { outcome: 'ALREADY_RECORDED', detail: 'A later attempt has been made since that message.' };
    if (delivery.status === 'BOUNCED') return { outcome: 'ALREADY_RECORDED', detail: 'That bounce is already recorded.' };
    const ctx = systemContext(platform, tenantId!, record.projectId, `agreement-bounce-${attemptId}`);
    const deliveries = agreement.deliveries.map((entry) => (entry.deliveryId === delivery.deliveryId ? { ...entry, status: 'BOUNCED' as const, bounce: { at: new Date().toISOString(), diagnostic: input.diagnostic.slice(0, 500) } } : entry));
    commit(ctx, { ...agreement, version_: record.version }, { eventType: 'AGREEMENT_DELIVERY_FAILED' }, { deliveries }, agreement.status, 'bounce', `${delivery.party.toLowerCase()} copy bounced`);
    return { outcome: 'RECORDED', detail: `Recorded against ${agreement.reference} revision ${agreement.version}, ${delivery.party.toLowerCase()} copy.` };
  }
  return { outcome: 'NOT_OURS', detail: 'No agreement delivery has that message id.' };
}

// --- Reads for the parties ------------------------------------------------------------

/** One revision as the caller may see it, with what they can do next. */
export function agreementView(platform: Platform, ctx: EngineContext, agreementId: string, version: number): Record<string, unknown> {
  requireCoordination(ctx);
  const agreement = revisionOf(ctx, agreementId, version);
  const viewer = isSupplierCaller(ctx) ? 'SUPPLIER' : 'HOST';
  if (viewer === 'SUPPLIER') {
    if (!supplierMaySee(ctx, agreement)) throw new DomainError('AGREEMENT_NOT_FOUND', 'No such agreement revision on this project.', 404);
  } else {
    const mine = agreement.slots.some((slot) => slot.userId === ctx.auth.actorId && slot.party === 'HOST');
    if (!mine) authorise(ctx, 'PROCUREMENT_AWARD', 'R', { dataSensitivity: 'COMMERCIAL_L3' });
  }
  const slot = agreement.slots.find((candidate) => candidate.userId === ctx.auth.actorId && (candidate.party === 'SUPPLIER') === (viewer === 'SUPPLIER'));
  const signed = slot ? agreement.signatures.find((entry) => entry.slotId === slot.slotId) : undefined;
  const legalName = slot ? (slot.party === 'HOST' ? agreement.parties.host.legalName : agreement.parties.supplier.legalName) : undefined;
  return {
    ...summaryOf(agreement, viewer),
    mySlot: slot ? { slotId: slot.slotId, party: slot.party, name: slot.name, capacity: slot.capacity, witnessed: Boolean(slot.witnessed), signed: signed ? { signedAt: signed.signedAt, sessionId: signed.sessionId, witnessed: Boolean(signed.witness) } : null, authorityCurrent: authorityCurrent(platform, ctx, agreement, slot), canSign: !signed && SIGNABLE.includes(agreement.status) && authorityCurrent(platform, ctx, agreement, slot), hasPasskey: passkeysFor(ctx.auth.actorId).length > 0 } : null,
    ...(slot && legalName ? { consentText: consentText(legalName), consentTextVersion: agreement.issued?.consentTextVersion ?? CONSENT_TEXT_VERSION } : {}),
    supplierActions: viewer === 'SUPPLIER' && SIGNABLE.includes(agreement.status) ? ['query', ...(slot ? ['decline', 'sign'] : [])] : [],
  };
}

/** The agreements a supplier caller is a party to, for My Work → Agreements to Sign. */
export function myAgreements(platform: Platform, ctx: EngineContext): { agreements: Array<Record<string, unknown>> } {
  requireCoordination(ctx);
  if (!isSupplierCaller(ctx)) throw new ForbiddenError('A supplier’s agreements are listed under My Work.', 'HOST_SCOPE');
  return {
    agreements: agreements(ctx)
      .filter((entry) => !['DRAFT', 'REVIEW'].includes(entry.status) && supplierMaySee(ctx, entry))
      .sort((a, b) => a.reference.localeCompare(b.reference) || b.version - a.version)
      .map((entry) => agreementView(platform, ctx, entry.agreementId, entry.version)),
  };
}

/** The bytes of the issued or executed PDF, or of an annex, for a party. Never another party's signature on its own. */
export async function agreementPdf(platform: Platform, ctx: EngineContext, agreementId: string, version: number, which: 'issued' | 'signed' | 'executed' | 'container' | 'annex', annexId?: string): Promise<{ bytes: Buffer; filename: string; contentType: string }> {
  requireCoordination(ctx);
  const agreement = revisionOf(ctx, agreementId, version);
  if (isSupplierCaller(ctx)) {
    if (!supplierMaySee(ctx, agreement) || agreement.status === 'DRAFT' || agreement.status === 'REVIEW') throw new DomainError('AGREEMENT_NOT_FOUND', 'No such agreement revision on this project.', 404);
  } else if (!agreement.slots.some((slot) => slot.userId === ctx.auth.actorId && slot.party === 'HOST')) {
    authorise(ctx, 'PROCUREMENT_AWARD', 'R', { dataSensitivity: 'COMMERCIAL_L3' });
  }
  let hash: string | undefined;
  let filename = `${agreement.reference}-rev${agreement.version}-${which}.pdf`;
  if (which === 'issued') hash = agreement.issued?.pdfHash;
  else if (which === 'signed') {
    // The PDF with the qualified signatures made inside it so far: what the next signatory signs.
    hash = agreement.signedPdf?.hash;
    filename = `${agreement.reference}-rev${agreement.version}-signed.pdf`;
  }
  else if (which === 'executed') hash = agreement.status === 'EXECUTED' || agreement.status === 'SUPERSEDED' ? (agreement.final?.pdfHash ?? (agreement.instrument?.verifiedBy ? agreement.instrument.evidenceHash : undefined)) : undefined;
  else if (which === 'container') {
    hash = agreement.status === 'EXECUTED' || agreement.status === 'SUPERSEDED' ? agreement.final?.container?.hash : undefined;
    filename = agreement.final?.container?.filename ?? filename;
  } else {
    const annex = agreement.annexes.find((entry) => entry.annexId === annexId);
    if (!annex) throw new DomainError('ANNEX_NOT_FOUND', 'No such annex on this revision.', 404);
    hash = annex.evidenceHash;
    filename = `${agreement.reference}-rev${agreement.version}-${annex.annexId}`;
  }
  if (!hash) throw new DomainError('AGREEMENT_PDF_NOT_AVAILABLE', which === 'issued' ? 'This revision has not been issued.' : which === 'signed' ? 'Nobody has signed inside this revision’s PDF yet: sign the issued PDF.' : which === 'executed' ? 'This revision has not been executed.' : which === 'container' ? 'This revision has no qualified signatures to hold.' : 'That annex is not available.', 404);
  const held = await platform.evidence.fetch(ctx.tenantId, hash);
  return { bytes: held.bytes, filename: which === 'annex' && held.contentType === 'application/pdf' ? `${filename}.pdf` : filename, contentType: held.contentType };
}

// --- The sweep --------------------------------------------------------------------------

/**
 * Pick up what was left unfinished: lapsed signing windows, revisions waiting
 * for finalisation (after a crash or a store outage), deliveries not yet sent,
 * and quarantined uploads whose scan can now run.
 */
export async function sweepAgreements(platform: Platform, options: { projectId?: string } = {}): Promise<{ expired: number; finalised: number; failed: number; delivered: number; rescanned: number }> {
  const outcome = { expired: 0, finalised: 0, failed: 0, delivered: 0, rescanned: 0 };
  const projects = new Map<string, string>();
  for (const record of platform.ledger.entitiesOfType('SubcontractAgreement')) {
    if (!options.projectId || record.projectId === options.projectId) projects.set(record.projectId, record.tenantId);
  }
  for (const record of platform.ledger.entitiesOfType('AgreementSignatureArtifact')) {
    if (!options.projectId || record.projectId === options.projectId) projects.set(record.projectId, record.tenantId);
  }
  for (const [projectId, tenantId] of projects) {
    const ctx = systemContext(platform, tenantId, projectId, `agreement-sweep-${Date.now()}`);
    outcome.expired += expireLapsed(ctx);
    for (const agreement of agreements(ctx)) {
      if (agreement.status === 'FINALISING') {
        const result = await finaliseAgreement(platform, { tenantId, projectId, id: agreement.id });
        if (result.executed) outcome.finalised += 1;
        else outcome.failed += 1;
      }
    }
    for (const agreement of agreements(ctx)) {
      if (agreement.final && agreement.deliveries.some((entry) => entry.status === 'PENDING')) {
        await dispatchDeliveries(platform, { tenantId, projectId, id: agreement.id });
        outcome.delivered += 1;
      }
    }
    for (const artifact of artifacts(ctx).filter((entry) => entry.scanState === 'PENDING_SCAN')) {
      try {
        await rescanArtifact(platform, ctx, artifact);
        outcome.rescanned += 1;
      } catch (error) {
        if (!(error instanceof ScannerUnreachableError)) throw error;
      }
    }
  }
  return outcome;
}

let timer: ReturnType<typeof setInterval> | undefined;

export function startAgreementSweep(platform: Platform): () => void {
  if (config.agreements.sweepMinutes <= 0 || timer) return () => {};
  timer = setInterval(() => {
    void sweepAgreements(platform).catch((error: unknown) => {
      process.stderr.write(`[agreements] sweep failed: ${error instanceof Error ? error.message : String(error)}\n`);
    });
  }, config.agreements.sweepMinutes * 60_000);
  timer.unref();
  return () => {
    if (timer) clearInterval(timer);
    timer = undefined;
  };
}
