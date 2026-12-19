import { DomainError } from '../../core/errors.ts';
import type { EngineContext } from '../../engines/context.ts';
import { nowIso } from './common.ts';
import {
  findSubmission,
  govTalkConfigured,
  govTalkOptions,
  GovTalkTransportError,
  pollDocument,
  prepareDocument,
  submitDocument,
  type GovTalkDocument,
  type GovTalkError,
  type GovTalkOptions,
  type GovTalkOutcome,
  type GovTalkSender,
} from './govtalk.ts';
import { hmrcFilingView } from './hmrcsender.ts';

/**
 * One return's life with HMRC's Transaction Engine, the same for every return
 * filed from here (the CIS monthly return in `cisreturns.ts`, the Company Tax
 * Return in `ct600.ts`): sent once under a TransactionID that is on the record
 * before anything leaves, HMRC's answer recorded whatever it is, asked for
 * again no sooner than HMRC said, and — where the answer to the submission
 * itself was lost — found at HMRC by that TransactionID instead of being sent
 * twice. In HMRC's test services an acceptance is a test result, never a
 * filing.
 *
 * What each return is, who may prepare and submit it, and what a live
 * acceptance files are the caller's. So is every write: the caller passes the
 * function that records the filing under its own event, so the event
 * catalogue names each one.
 */

export type OnlineStatus = 'PREPARED' | 'PENDING' | 'UNANSWERED' | 'ACCEPTED' | 'TEST_ACCEPTED' | 'REJECTED';

export type OnlineAttempt = {
  at: string;
  by: string;
  environment: string;
  status: 'ACCEPTED' | 'TEST_ACCEPTED' | 'REJECTED' | 'PENDING' | 'UNANSWERED' | 'UNSENT' | 'NOT_RECEIVED';
  transactionId: string;
  correlationId: string | null;
  irmark: string;
  errors?: GovTalkError[];
  receipt?: { irmarkReceipt: string | null; messages: string[]; acceptedTime: string | null; deleted: boolean };
  note?: string;
};

/** What HMRC is still to answer, and when it said to ask. */
export type InFlight = { environment: string; messageClass: string; transactionId: string; irmark: string; correlationId: string | null; pollUrl: string | null; pollIntervalSeconds: number | null; nextPollAt: string | null };

export type OnlineFiling = { id: string; label: string; status: OnlineStatus; submittedBy?: string; inFlight?: InFlight; attempts: OnlineAttempt[] };

/** The deployment's Transaction Engine settings, or the refusal that filing with HMRC is off. */
export function filingOptions(ctx: EngineContext): GovTalkOptions {
  const options = govTalkOptions();
  if (!govTalkConfigured(options)) throw new DomainError('HMRC_FILING_OFF', hmrcFilingView(ctx).reason ?? 'Filing with HMRC is off on this deployment.', 409);
  return options;
}

/** A filing as a reader sees it: without its ledger version. */
export function filingView<F extends OnlineFiling>(record: F | undefined): F | null {
  return record ? withoutVersion(record) : null;
}

/** Records the filing with HMRC's answer (or the channel's failure) on it, under the caller's event. */
export type Answered<F> = (what: string, next: F, reason: string) => void;

const withoutVersion = <F extends OnlineFiling>(filing: F): F => {
  const { version: _version, ...rest } = filing as F & { version?: number };
  return rest as F;
};

/**
 * HMRC's answer on the filing. A live acceptance settles it as ACCEPTED; what
 * that files is the caller's to record next. A refusal is settled as REJECTED,
 * with HMRC's errors.
 */
export function settleOutcome<F extends OnlineFiling>(ctx: EngineContext, filing: F, outcome: GovTalkOutcome, environment: string, answered: Answered<F>): F {
  const at = nowIso();
  const base = { at, by: ctx.auth.actorId, environment, transactionId: outcome.transactionId, irmark: outcome.irmark };
  const rest = withoutVersion(filing);
  if (outcome.status === 'PENDING') {
    const next: F = {
      ...rest,
      status: 'PENDING',
      inFlight: { environment, messageClass: outcome.messageClass, transactionId: outcome.transactionId, irmark: outcome.irmark, correlationId: outcome.correlationId, pollUrl: outcome.pollUrl, pollIntervalSeconds: outcome.pollIntervalSeconds, nextPollAt: outcome.nextPollAt },
      attempts: [...rest.attempts, { ...base, status: 'PENDING', correlationId: outcome.correlationId, note: `HMRC acknowledged it and asked to be asked again after ${outcome.nextPollAt}.` }],
    };
    answered('PENDING', next, `${filing.label}: acknowledged by HMRC (${outcome.correlationId})`);
    return next;
  }
  if (outcome.status === 'REJECTED') {
    const { inFlight: _inFlight, ...settled } = { ...rest, status: 'REJECTED' as const, attempts: [...rest.attempts, { ...base, status: 'REJECTED' as const, correlationId: outcome.correlationId, errors: outcome.errors }] };
    answered('REJECTED', settled as F, `${filing.label}: refused by HMRC — ${outcome.errors.map((entry) => `${entry.number} ${entry.text}`).join('; ').slice(0, 400)}`);
    return settled as F;
  }
  const live = environment === 'live';
  const receipt = { irmarkReceipt: outcome.irmarkReceipt, messages: outcome.messages, acceptedTime: outcome.acceptedTime, deleted: outcome.deleted };
  const status = live ? ('ACCEPTED' as const) : ('TEST_ACCEPTED' as const);
  const { inFlight: _inFlight, ...settled } = { ...rest, status, attempts: [...rest.attempts, { ...base, status, correlationId: outcome.correlationId, receipt }] };
  answered(status, settled as F, `${filing.label}: ${live ? 'accepted by HMRC' : 'accepted by HMRC’s test service — nothing is filed'} (${outcome.correlationId})`);
  return settled as F;
}

/** The day HMRC accepted it, as HMRC stated it, or today where it did not. */
export const acceptedOn = (outcome: GovTalkOutcome, at = nowIso()) =>
  outcome.status === 'ACCEPTED' && /^\d{4}-\d{2}-\d{2}/.test(outcome.acceptedTime ?? '') ? outcome.acceptedTime!.slice(0, 10) : at.slice(0, 10);

/** A refusal recorded is returned as one, with HMRC's numbers, texts and locations. */
export function refuseRejected<F extends OnlineFiling>(filing: F, what: string): F {
  const last = filing.attempts.at(-1);
  if (filing.status === 'REJECTED' && last?.errors) {
    throw new DomainError(
      'HMRC_SUBMISSION_REJECTED',
      `HMRC refused ${what}: ${last.errors.map((entry) => `${entry.number ? `${entry.number} ` : ''}${entry.text}${entry.location ? ` (${entry.location})` : ''}`).join('; ')}`,
      422,
      last.errors.map((entry) => ({ field: entry.location || 'return', message: `${entry.number ? `${entry.number}: ` : ''}${entry.text}` })),
    );
  }
  return filing;
}

/**
 * Send a prepared return. The filing is recorded as sent — with the
 * TransactionID — before anything leaves; a transport failure is recorded as
 * what it was (perhaps received, or certainly not sent) and thrown. Returns
 * HMRC's answer for the caller to settle on the filing as it now stands.
 */
export async function sendToHmrc<F extends OnlineFiling>(
  ctx: EngineContext,
  filing: F,
  document: GovTalkDocument,
  options: GovTalkOptions,
  hooks: { sent: (next: F) => void; answered: Answered<F> },
): Promise<GovTalkOutcome> {
  const { messageClass, transactionId, irmark } = prepareDocument(document, options);
  const rest = withoutVersion(filing);
  const sent: F = { ...rest, status: 'UNANSWERED', submittedBy: ctx.auth.actorId, inFlight: { environment: options.environment, messageClass, transactionId, irmark, correlationId: null, pollUrl: null, pollIntervalSeconds: null, nextPollAt: null } };
  hooks.sent(sent);
  try {
    return await submitDocument(document, options, transactionId);
  } catch (error) {
    if (error instanceof GovTalkTransportError) {
      const attempt: OnlineAttempt = { at: nowIso(), by: ctx.auth.actorId, environment: options.environment, status: error.maybeReceived ? 'UNANSWERED' : 'UNSENT', transactionId, correlationId: null, irmark, note: error.message };
      if (error.maybeReceived) {
        hooks.answered('UNANSWERED', { ...sent, attempts: [...sent.attempts, attempt] }, `${filing.label}: ${error.message}`);
      } else {
        const { inFlight: _inFlight, submittedBy: _by, ...back } = sent;
        hooks.answered('UNSENT', { ...back, status: 'PREPARED', attempts: [...back.attempts, attempt] } as F, `${filing.label}: not sent — ${error.message}`);
      }
    }
    throw error;
  }
}

/**
 * Ask HMRC for its answer to a return sent from here: polled where HMRC
 * acknowledged it (not before the interval it gave), found by its
 * TransactionID where the answer to the submission itself was lost. A return
 * HMRC holds nothing under goes back to prepared, and may be sent again.
 */
export async function askHmrc<F extends OnlineFiling>(
  ctx: EngineContext,
  filing: F,
  options: GovTalkOptions,
  hooks: { stateCode: string; sender: () => GovTalkSender; answered: Answered<F> },
): Promise<{ kind: 'EARLY'; filing: F } | { kind: 'NOT_RECEIVED'; filing: F } | { kind: 'ANSWER'; outcome: GovTalkOutcome; environment: string }> {
  const flight = filing.inFlight;
  if ((filing.status !== 'PENDING' && filing.status !== 'UNANSWERED') || !flight) throw new DomainError(hooks.stateCode, 'Nothing is waiting for HMRC’s answer on this return.', 409);
  if (options.environment !== flight.environment) throw new DomainError(hooks.stateCode, `This return was sent to HMRC’s ${flight.environment} service and this deployment now files to ${options.environment}; its answer is asked for where it was sent.`, 409);
  let pending: Omit<Extract<GovTalkOutcome, { status: 'PENDING' }>, 'status'>;
  if (filing.status === 'PENDING' && flight.correlationId && flight.pollUrl && flight.nextPollAt) {
    if (Date.parse(flight.nextPollAt) > Date.now()) return { kind: 'EARLY', filing: withoutVersion(filing) };
    pending = { messageClass: flight.messageClass, transactionId: flight.transactionId, correlationId: flight.correlationId, irmark: flight.irmark, pollUrl: flight.pollUrl, pollIntervalSeconds: flight.pollIntervalSeconds ?? 10, nextPollAt: flight.nextPollAt };
  } else {
    const found = await findSubmission({ messageClass: flight.messageClass, transactionId: flight.transactionId, irmark: flight.irmark, sender: hooks.sender() }, options);
    if (!found) {
      const { inFlight: _inFlight, submittedBy: _by, ...rest } = withoutVersion(filing);
      const back = { ...rest, status: 'PREPARED', attempts: [...rest.attempts, { at: nowIso(), by: ctx.auth.actorId, environment: flight.environment, status: 'NOT_RECEIVED', transactionId: flight.transactionId, correlationId: null, irmark: flight.irmark, note: 'HMRC holds no submission under this transaction: it was never received, and the return may be sent again.' }] } as F;
      hooks.answered('NOT_RECEIVED', back, `${filing.label}: HMRC holds no submission under transaction ${flight.transactionId}`);
      return { kind: 'NOT_RECEIVED', filing: back };
    }
    pending = found;
  }
  return { kind: 'ANSWER', outcome: await pollDocument(pending, options), environment: flight.environment };
}
