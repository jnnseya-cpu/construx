import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from '../config.ts';
import { DomainError } from '../core/errors.ts';
import { ulid } from '../core/ids.ts';
import { authorise, write, type EngineContext } from '../engines/context.ts';
import { issuerProfile } from '../group/profile.ts';
import { buildTransactionalMime } from '../messaging/render.ts';
import { sendMail } from '../messaging/smtp.ts';
import type { Platform } from '../platform.ts';

/**
 * An organisation's verified main e-mail address.
 *
 * An executed subcontract agreement is sent to each party's saved main address
 * (§13.3): the host company's from its organisation profile, the supplier's
 * from the supply-chain register. Saved is not enough — an address typed wrong
 * sends somebody's contract to a stranger — so an address counts only once a
 * link sent to that exact address has been opened and confirmed. Change the
 * saved address and it is unverified again: verification is of an address, not
 * of an organisation.
 *
 * The link carries a one-time token; only its hash is kept. It is confirmed by
 * a deliberate press on the page it opens, not by opening it, because mail
 * scanners fetch every link in a message and would otherwise "verify" it.
 */

export type OrgSubject = { kind: 'HOST'; tenantId: string } | { kind: 'SUPPLIER'; tenantId: string; supplierId: string };

export type OrganisationEmail = {
  id: string;
  tenantId: string;
  subject: { kind: 'HOST' | 'SUPPLIER'; entityId: string };
  address: string;
  tokenHash: string;
  status: 'PENDING' | 'VERIFIED';
  sentAt: string;
  expiresAt: string;
  requestedBy: string;
  messageId: string;
  verifiedAt?: string;
};

/** The verified address an agreement records and sends to. */
export type VerifiedAddress = { kind: 'HOST' | 'SUPPLIER'; entityId: string; legalName: string; address: string; verificationId: string; verifiedAt: string };

const VALID_HOURS = 72;
const RESEND_SECONDS = 60;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const governance = (tenantId: string): string => `${tenantId}-governance`;
const entityOf = (subject: OrgSubject): string => (subject.kind === 'HOST' ? subject.tenantId : subject.supplierId);
const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

/** The address saved on the organisation's own profile, and its legal name. */
export function savedMainEmail(platform: Platform, subject: OrgSubject): { address: string; legalName: string } {
  if (subject.kind === 'HOST') {
    const profile = issuerProfile(platform, subject.tenantId);
    return { address: String(profile.issuer.contact.email ?? '').trim().toLowerCase(), legalName: profile.issuer.registeredName || platform.tenant(subject.tenantId).legalName };
  }
  const supplier = platform.ledger.get({ refType: 'Supplier', refId: subject.supplierId });
  if (!supplier || supplier.state.tenantId !== subject.tenantId) throw new DomainError('SUPPLIER_NOT_FOUND', 'That organisation is not on the supply-chain register.', 404);
  return { address: String(supplier.state.contactEmail ?? '').trim().toLowerCase(), legalName: String(supplier.state.legalName) };
}

function records(platform: Platform, tenantId: string): OrganisationEmail[] {
  return platform.ledger.listByTenant(tenantId, 'OrganisationEmail').map((record) => record.state as unknown as OrganisationEmail);
}

/**
 * Where the organisation's main address stands: what is saved, and whether that
 * exact address has been verified.
 */
export function mainEmailStatus(platform: Platform, subject: OrgSubject, at = new Date().toISOString()) {
  const saved = savedMainEmail(platform, subject);
  const mine = records(platform, subject.tenantId).filter((entry) => entry.subject.kind === subject.kind && entry.subject.entityId === entityOf(subject) && entry.address === saved.address);
  const verified = [...mine].reverse().find((entry) => entry.status === 'VERIFIED');
  const pending = [...mine].reverse().find((entry) => entry.status === 'PENDING' && entry.expiresAt > at);
  return {
    kind: subject.kind,
    entityId: entityOf(subject),
    legalName: saved.legalName,
    address: saved.address || null,
    verified: Boolean(saved.address && verified),
    ...(verified ? { verificationId: verified.id, verifiedAt: verified.verifiedAt! } : {}),
    ...(pending && !verified ? { pending: { sentAt: pending.sentAt, expiresAt: pending.expiresAt } } : {}),
  };
}

/** The verified address, or why there is none — what an agreement needs before it is issued. */
export function verifiedAddress(platform: Platform, subject: OrgSubject): VerifiedAddress | { missing: string } {
  const status = mainEmailStatus(platform, subject);
  if (!status.address) return { missing: `${status.legalName} has no main e-mail address saved on its ${subject.kind === 'HOST' ? 'organisation profile' : 'supply-chain record'}.` };
  if (!status.verified) return { missing: `${status.legalName}'s main address ${status.address} has not been verified${status.pending ? ' — a link was sent and has not been confirmed' : ''}.` };
  return { kind: subject.kind, entityId: status.entityId, legalName: status.legalName, address: status.address, verificationId: status.verificationId!, verifiedAt: status.verifiedAt! };
}

/**
 * Send a verification link to the organisation's saved main address.
 *
 * Refused where no mail relay is configured: an address cannot be shown to
 * belong to somebody without sending to it, and the link would otherwise be
 * written somewhere a person could read it instead.
 */
export async function requestVerification(platform: Platform, ctx: EngineContext, subject: OrgSubject): Promise<{ verificationId: string; address: string; expiresAt: string }> {
  authorise(ctx, 'PROCUREMENT_AWARD', 'U');
  if (subject.tenantId !== ctx.tenantId) throw new DomainError('NOT_FOUND', 'No such organisation here.', 404);
  const saved = savedMainEmail(platform, subject);
  if (!saved.address) throw new DomainError('MAIN_EMAIL_MISSING', `${saved.legalName} has no main e-mail address saved. Save one first.`, 409);
  if (!EMAIL.test(saved.address)) throw new DomainError('MAIN_EMAIL_INVALID', `${saved.address} is not an e-mail address.`, 422);
  if (!config.smtp.host) throw new DomainError('MAIL_NOT_CONFIGURED', 'No mail relay is configured on this deployment, so no verification link can be sent. Set SMTP_HOST.', 503);
  const now = new Date();
  const recent = records(platform, subject.tenantId).filter((entry) => entry.subject.entityId === entityOf(subject) && entry.address === saved.address && entry.status === 'PENDING').at(-1);
  if (recent && now.getTime() - Date.parse(recent.sentAt) < RESEND_SECONDS * 1000) {
    throw new DomainError('VERIFICATION_RECENTLY_SENT', `A link went to ${saved.address} less than a minute ago. Wait for it, or try again shortly.`, 429);
  }
  // The tenancy is in the token so the confirmation can find the record without
  // a cross-tenancy search; the secret half is what proves the mailbox.
  const secret = randomBytes(32).toString('base64url');
  const token = `${subject.tenantId}.${secret}`;
  const id = `ORGMAIL-${ulid()}`;
  const expiresAt = new Date(now.getTime() + VALID_HOURS * 3_600_000).toISOString();
  const link = `${config.publicBaseUrl.replace(/\/$/, '')}/v1/organisation-email/verify?token=${encodeURIComponent(token)}`;
  const raw = buildTransactionalMime({
    to: saved.address,
    toName: saved.legalName,
    subject: `Confirm ${saved.legalName}'s main e-mail address`,
    text:
      `This address has been saved as the main e-mail address of ${saved.legalName} on CONSTRUX.\n\n` +
      `Executed contracts and other formal documents for ${saved.legalName} will be sent here. To confirm that this mailbox belongs to ${saved.legalName}, open this link and press Confirm:\n\n${link}\n\n` +
      `The link works once and expires in ${VALID_HOURS} hours. If this is not your organisation's address, ignore this message and nothing will be sent here.`,
    messageId: id,
  });
  const result = await sendMail({ from: config.notifications.fromAddress, to: saved.address, raw });
  if (!result.accepted && !result.indeterminate) throw new DomainError('MAIL_REFUSED', `The mail relay refused the message: ${result.response}`, 502);
  write(ctx, {
    projectId: governance(subject.tenantId),
    eventType: 'ORGANISATION_EMAIL_VERIFICATION_SENT',
    entity: { refType: 'OrganisationEmail', refId: id },
    nextState: {
      id,
      tenantId: subject.tenantId,
      subject: { kind: subject.kind, entityId: entityOf(subject) },
      address: saved.address,
      tokenHash: sha256(secret),
      status: 'PENDING',
      sentAt: now.toISOString(),
      expiresAt,
      requestedBy: ctx.auth.actorId,
      messageId: id,
    } satisfies OrganisationEmail,
  });
  return { verificationId: id, address: saved.address, expiresAt };
}

/**
 * Confirm a link. Public: the person holding the mailbox is not necessarily a
 * user of the platform. Refused if the saved address has changed since the link
 * was sent — the link proved a mailbox that is no longer the one on record.
 */
export function confirmVerification(platform: Platform, token: string): { address: string; legalName: string } {
  const [tenantId, secret] = String(token ?? '').split('.');
  const invalid = () => new DomainError('VERIFICATION_INVALID', 'This link is not valid. Ask for a new one.', 404);
  if (!tenantId || !secret || !/^[0-9A-Za-z_-]{1,64}$/.test(tenantId) || secret.length < 20 || !platform.tenants().some((tenant) => tenant.id === tenantId)) throw invalid();
  const offered = Buffer.from(sha256(secret), 'hex');
  const entry = records(platform, tenantId).find((candidate) => {
    const held = Buffer.from(candidate.tokenHash, 'hex');
    return held.length === offered.length && timingSafeEqual(held, offered);
  });
  if (!entry) throw invalid();
  if (entry.status === 'VERIFIED') return { address: entry.address, legalName: savedName(platform, entry) };
  if (entry.expiresAt <= new Date().toISOString()) throw new DomainError('VERIFICATION_EXPIRED', 'This link has expired. Ask for a new one.', 410);
  const subject: OrgSubject = entry.subject.kind === 'HOST' ? { kind: 'HOST', tenantId } : { kind: 'SUPPLIER', tenantId, supplierId: entry.subject.entityId };
  const saved = savedMainEmail(platform, subject);
  if (saved.address !== entry.address) throw new DomainError('VERIFICATION_STALE', `The main address on record is no longer ${entry.address}, so this link proves nothing about it. Ask for a new link.`, 409);
  const ctx = platform.context(
    { actorId: 'email-verification', tenantId, roles: ['PM'], scopes: [], tokenId: `orgmail-${ulid()}`, mfaSatisfied: false, regulatorAiEnabled: false, expiresAt: Math.floor(Date.now() / 1000) + 60 },
    governance(tenantId),
    { source: 'SYSTEM', correlationId: `orgmail-${entry.id}` },
  );
  write(ctx, {
    projectId: governance(tenantId),
    eventType: 'ORGANISATION_EMAIL_VERIFIED',
    entity: { refType: 'OrganisationEmail', refId: entry.id },
    nextState: { ...entry, status: 'VERIFIED', verifiedAt: new Date().toISOString() } satisfies OrganisationEmail,
  });
  return { address: entry.address, legalName: saved.legalName };
}

function savedName(platform: Platform, entry: OrganisationEmail): string {
  const subject: OrgSubject = entry.subject.kind === 'HOST' ? { kind: 'HOST', tenantId: entry.tenantId } : { kind: 'SUPPLIER', tenantId: entry.tenantId, supplierId: entry.subject.entityId };
  return savedMainEmail(platform, subject).legalName;
}
