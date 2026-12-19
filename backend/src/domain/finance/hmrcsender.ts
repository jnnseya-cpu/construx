import { DomainError, ForbiddenError } from '../../core/errors.ts';
import { write, type EngineContext } from '../../engines/context.ts';
import { openValue, sealValue, type SealedValue } from '../../identity/secrets.ts';
import { oneOf, text } from '../commercialrisk/common.ts';
import { mask, seal, unseal } from '../purchasing/treasury.ts';
import { entityOf, guard, guardRead, nowIso, personOnly, requireFunction, stateOf } from './common.ts';
import { ENVIRONMENT_LABELS, govTalkConfigured, govTalkOptions, type GovTalkSender } from './govtalk.ts';

/**
 * The company's own sign-in to HMRC's Transaction Engine.
 *
 * HMRC's GovTalk returns are sent under a Government Gateway user ID and its
 * password, and the return is the company's: the CIS monthly return names the
 * contractor's own scheme, and HMRC checks that the user ID sending it is
 * enrolled for that scheme (as the contractor, or as an agent the contractor
 * authorised). So the sign-in is the company's, entered by one of its
 * directors — never a platform-wide one, which would file every tenancy's
 * returns as the platform operator.
 *
 * The password is sealed (AES-256-GCM under a key derived for this purpose
 * from the platform secret) and is never returned by any read; it is opened
 * only to build a submission. The user ID is sealed with the tenancy's key and
 * shown by its last four characters. Setting or replacing it needs a sign-in
 * completed with a second factor, as a supplier's bank details do.
 */

export const HMRC_SENDER = 'FinanceHmrcSender';
const SENDER_ID = 'GATEWAY';

/** The capacities the CIS return's IRheader `Sender` names. */
export const SENDER_CAPACITIES = ['Company', 'Individual', 'Partnership', 'Trust', 'Agent', 'Bureau', 'Government', 'Other'] as const;
export type SenderCapacity = (typeof SENDER_CAPACITIES)[number];

type SenderRecord = {
  id: string;
  status: 'ACTIVE' | 'REMOVED';
  sealedUserId: string;
  userIdMasked: string;
  sealedPassword: SealedValue;
  capacity: SenderCapacity;
  setBy: string;
  setAt: string;
  reason: string;
  removedBy?: string;
  removedAt?: string;
};

export type HmrcSenderView = { userIdMasked: string; capacity: SenderCapacity; setBy: string; setAt: string };

function strongAuth(ctx: EngineContext, act: string): void {
  if (!ctx.auth.mfaSatisfied) throw new ForbiddenError(`${act} needs a sign-in completed with a second factor. Sign in again with your authenticator.`, 'STRONG_AUTH_REQUIRED');
}

function current(ctx: EngineContext) {
  const record = stateOf<SenderRecord>(ctx, HMRC_SENDER, SENDER_ID);
  return record && record.status === 'ACTIVE' ? record : undefined;
}

const view = (record: SenderRecord): HmrcSenderView => ({ userIdMasked: record.userIdMasked, capacity: record.capacity, setBy: record.setBy, setAt: record.setAt });

/** Hold (or replace) the company's Government Gateway sign-in for filing with HMRC. */
export function setHmrcSender(ctx: EngineContext, input: { userId: string; password: string; capacity: string; reason: string }): HmrcSenderView {
  guard(ctx, 'U');
  personOnly(ctx, 'Holding the company’s HMRC sign-in');
  requireFunction(ctx, 'DIRECTOR', 'Holding the company’s HMRC sign-in');
  strongAuth(ctx, 'Holding the company’s HMRC sign-in');
  const userId = String(input.userId ?? '').trim();
  // A Government Gateway user ID is twelve characters; agents' and older IDs vary, so the bound is loose and the check is HMRC's.
  if (!/^[A-Za-z0-9]{6,20}$/.test(userId)) throw new DomainError('FIELD_INVALID', 'A Government Gateway user ID is letters and digits, usually twelve of them.', 422, [{ field: 'userId', message: 'Letters and digits' }]);
  const password = String(input.password ?? '');
  if (password.length < 8 || password.length > 128) throw new DomainError('FIELD_INVALID', 'The Government Gateway password as HMRC holds it: at least eight characters.', 422, [{ field: 'password', message: 'At least 8 characters' }]);
  const capacity = oneOf(input.capacity, 'capacity', SENDER_CAPACITIES);
  const reason = text(input.reason, 'reason', 5, 500);
  const previous = stateOf<SenderRecord>(ctx, HMRC_SENDER, SENDER_ID);
  const record: SenderRecord = {
    id: SENDER_ID,
    status: 'ACTIVE',
    sealedUserId: seal(ctx.tenantId, userId),
    userIdMasked: mask(userId),
    sealedPassword: sealValue('hmrc-credential', password),
    capacity,
    setBy: ctx.auth.actorId,
    setAt: nowIso(),
    reason,
  };
  write(ctx, { eventType: 'FINANCE_HMRC_SENDER_SET', entity: entityOf(ctx, HMRC_SENDER, SENDER_ID), nextState: record, reason: `${previous ? 'Replaced' : 'Held'} the HMRC sign-in ${record.userIdMasked} (${capacity}): ${reason}` });
  return view(record);
}

/** Stop holding it — a director leaving, a password changed at HMRC. Filing waits until it is held again. */
export function removeHmrcSender(ctx: EngineContext, input: { reason: string }): { removed: true } {
  guard(ctx, 'U');
  personOnly(ctx, 'Removing the company’s HMRC sign-in');
  requireFunction(ctx, 'DIRECTOR', 'Removing the company’s HMRC sign-in');
  const held = current(ctx);
  if (!held) throw new DomainError('FINANCE_HMRC_SENDER_NONE', 'No HMRC sign-in is held for this company.', 409);
  const reason = text(input.reason, 'reason', 5, 500);
  const { version: _version, ...rest } = held;
  const next: SenderRecord = { ...rest, status: 'REMOVED', removedBy: ctx.auth.actorId, removedAt: nowIso() };
  write(ctx, { eventType: 'FINANCE_HMRC_SENDER_REMOVED', entity: entityOf(ctx, HMRC_SENDER, SENDER_ID), nextState: next, reason });
  return { removed: true };
}

/** What a reader may know about filing with HMRC from these books: never the sign-in itself. */
export function hmrcFilingView(ctx: EngineContext) {
  guardRead(ctx);
  const options = govTalkOptions();
  const held = current(ctx);
  const available = govTalkConfigured(options);
  return {
    available,
    environment: options?.environment ?? null,
    environmentLabel: options ? ENVIRONMENT_LABELS[options.environment] : null,
    reason: available ? null : options === null ? 'HMRC_TE_ENVIRONMENT names no environment this platform knows; filing with HMRC is off.' : 'Filing with HMRC from CONSTRUX is off on this deployment: the operator has not configured HMRC’s vendor ID (HMRC_TE_VENDOR_ID). Returns are submitted elsewhere and recorded here.',
    sender: held ? view(held) : null,
    senderCapacities: SENDER_CAPACITIES,
    recognition: 'Submitted through HMRC’s Transaction Engine. HMRC lists software as recognised only after its own tests, and makes no such listing for CONSTRUX.',
  };
}

/**
 * The sign-in, opened to build one submission. Only the submitting code calls
 * this; nothing that answers a read does.
 */
export function openHmrcSender(ctx: EngineContext): GovTalkSender & { capacity: SenderCapacity } {
  const held = current(ctx);
  if (!held) throw new DomainError('FINANCE_HMRC_SENDER_NONE', 'No HMRC sign-in is held for this company: a director enters the company’s Government Gateway user ID and password first.', 409);
  const password = openValue('hmrc-credential', held.sealedPassword, { code: 'FINANCE_HMRC_SENDER_UNREADABLE', message: 'The HMRC sign-in was sealed under a platform secret this deployment no longer holds. A director enters it again.' });
  return { senderId: unseal(ctx.tenantId, held.sealedUserId), password, capacity: held.capacity };
}
