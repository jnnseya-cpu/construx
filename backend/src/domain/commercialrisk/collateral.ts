import { DomainError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import { authorise, authoriseAny, write, type EngineContext } from '../../engines/context.ts';
import { governanceProject, isoDate, minor, percent, personOnly, text, today } from './common.ts';
import type { BondGuarantee } from './registers.ts';

/**
 * Cash collateral against a bond (the uploaded specification v2, S09).
 *
 * The bond's face value, the collateral the surety requires, the cash actually
 * posted, the premium, the contingent claim and any actual demand are kept as
 * separate figures. The requirement is the face value × the collateral
 * percentage — 25% of a £500,000 bond, never 25% of the £5m contract it
 * secures — and collateral is restricted cash, not a project cost.
 *
 * Posted collateral stays restricted until its **return** is recorded, once,
 * against the bank movement that brought it back: releasing the bond does not
 * return the cash, and an unconfirmed release stays out of the conservative
 * position. A **step-down** is conditional until every party it needs has
 * accepted it in writing; once it has, the requirement falls, and the
 * difference becomes returnable — but spendable only when it is returned.
 * A bond past its expiry with collateral still held and no return recorded is
 * escalated by the sweep.
 */

const L3 = { dataSensitivity: 'COMMERCIAL_L3' as const };

export type StepDown = { id: string; newFaceMinor: number; effectiveOn: string; parties: string[]; confirmations: Array<{ party: string; evidence: string; by: string; at: string }>; evidence: string; applied: boolean; proposedBy: string; proposedAt: string };
export type CollateralMovement = { id: string; kind: 'POSTED' | 'RETURNED'; amountMinor: number; date: string; bankRef: string; evidence: string; by: string; at: string };

export type CollateralFields = {
  collateralPercent?: number;
  premiumMinor?: number;
  termsEvidence?: string;
  stepDowns?: StepDown[];
  collateralMovements?: CollateralMovement[];
  demands?: Array<{ id: string; amountMinor: number; date: string; evidence: string; by: string; at: string }>;
};

type Bond = BondGuarantee & CollateralFields;

const ref = (id: string) => ({ refType: 'BondGuarantee', refId: id });

function load(ctx: EngineContext, id: string): Bond {
  const record = ctx.ledger.get(ref(id));
  if (!record || record.tenantId !== ctx.tenantId) throw new DomainError('BOND_NOT_FOUND', 'No such bond or guarantee on the register', 404);
  return record.state as unknown as Bond;
}

function save(ctx: EngineContext, input: { eventType: string; bond: Bond; reason: string }): Bond {
  write(ctx, { projectId: governanceProject(ctx), eventType: input.eventType, entity: ref(input.bond.id), nextState: input.bond as unknown as Record<string, unknown>, reason: input.reason });
  return input.bond;
}

function authoriseWrite(ctx: EngineContext): void {
  authoriseAny(ctx, [['BUDGET_COST', 'U'], ['BUDGET_COST', 'A']], L3);
}

export const requiredOf = (bond: Bond): number | null => (bond.collateralPercent === undefined ? null : Math.round((bond.amountMinor * bond.collateralPercent) / 100));

export function setCollateralTerms(ctx: EngineContext, bondId: string, input: { collateralPercent: number; premiumMinor: number; evidence: string }): Bond {
  authoriseWrite(ctx);
  personOnly(ctx, 'Collateral terms');
  const bond = load(ctx, bondId);
  const next: Bond = { ...bond, collateralPercent: percent(input.collateralPercent, 'collateralPercent', 100), premiumMinor: minor(input.premiumMinor, 'premiumMinor'), termsEvidence: text(input.evidence, 'evidence', 5, 1000) };
  return save(ctx, { eventType: 'BOND_COLLATERAL_TERMS_SET', bond: next, reason: `${next.collateralPercent}% of the ${bond.amountMinor} face value` });
}

function move(ctx: EngineContext, bondId: string, kind: CollateralMovement['kind'], input: { amountMinor: number; date: string; bankRef: string; evidence: string }): Bond {
  authoriseWrite(ctx);
  personOnly(ctx, kind === 'POSTED' ? 'Posting collateral' : 'A collateral return');
  const bond = load(ctx, bondId);
  const bankRef = text(input.bankRef, 'bankRef', 2, 200);
  const amount = minor(input.amountMinor, 'amountMinor', { positive: true });
  const date = isoDate(input.date, 'date');
  const movements = bond.collateralMovements ?? [];
  const replay = movements.find((entry) => entry.bankRef === bankRef);
  if (replay) {
    if (replay.kind === kind && replay.amountMinor === amount && replay.date === date) return bond;
    throw new DomainError('BANK_REFERENCE_REUSED', `${bankRef} is already a collateral ${replay.kind.toLowerCase()} of ${replay.amountMinor}.`, 409);
  }
  if (kind === 'POSTED' && bond.cashCollateralMinor + amount > bond.amountMinor) throw new DomainError('FIELD_INVALID', 'amountMinor: collateral cannot exceed the bond', 422, [{ field: 'amountMinor', message: 'Not more than the face value' }]);
  if (kind === 'RETURNED') {
    // While the bond is live, only what the requirement no longer needs comes back.
    const required = bond.status === 'ACTIVE' ? (requiredOf(bond) ?? bond.cashCollateralMinor) : 0;
    const returnable = Math.max(0, bond.cashCollateralMinor - required);
    if (amount > returnable) throw new DomainError('NOT_RETURNABLE', `${returnable} of the collateral is returnable now.`, 409, [{ field: 'amountMinor', message: `At most ${returnable}` }]);
  }
  const entry: CollateralMovement = { id: ulid(), kind, amountMinor: amount, date, bankRef, evidence: text(input.evidence, 'evidence', 5, 500), by: ctx.auth.actorId, at: new Date().toISOString() };
  const next: Bond = { ...bond, cashCollateralMinor: bond.cashCollateralMinor + (kind === 'POSTED' ? amount : -amount), collateralMovements: [...movements, entry] };
  return kind === 'POSTED'
    ? save(ctx, { eventType: 'BOND_COLLATERAL_POSTED', bond: next, reason: `${amount} posted on ${date}` })
    : save(ctx, { eventType: 'BOND_COLLATERAL_RETURNED', bond: next, reason: `${amount} returned on ${date}` });
}

export const postCollateral = (ctx: EngineContext, bondId: string, input: { amountMinor: number; date: string; bankRef: string; evidence: string }) => move(ctx, bondId, 'POSTED', input);
export const returnCollateral = (ctx: EngineContext, bondId: string, input: { amountMinor: number; date: string; bankRef: string; evidence: string }) => move(ctx, bondId, 'RETURNED', input);

export function proposeStepDown(ctx: EngineContext, bondId: string, input: { newFaceMinor: number; effectiveOn: string; parties: string[]; evidence: string }): Bond {
  authoriseWrite(ctx);
  personOnly(ctx, 'A step-down');
  const bond = load(ctx, bondId);
  const newFace = minor(input.newFaceMinor, 'newFaceMinor', { positive: true });
  if (newFace >= bond.amountMinor) throw new DomainError('FIELD_INVALID', 'newFaceMinor: a step-down is below the current face value', 422, [{ field: 'newFaceMinor', message: `Below ${bond.amountMinor}` }]);
  if (!Array.isArray(input.parties) || input.parties.length === 0) throw new DomainError('FIELD_INVALID', 'parties: who must accept it', 422, [{ field: 'parties', message: 'At least one' }]);
  const step: StepDown = { id: ulid(), newFaceMinor: newFace, effectiveOn: isoDate(input.effectiveOn, 'effectiveOn'), parties: [...new Set(input.parties.map((party, index) => text(party, `parties[${index}]`, 2, 120)))], confirmations: [], evidence: text(input.evidence, 'evidence', 5, 1000), applied: false, proposedBy: ctx.auth.actorId, proposedAt: new Date().toISOString() };
  return save(ctx, { eventType: 'BOND_STEP_DOWN_PROPOSED', bond: { ...bond, stepDowns: [...(bond.stepDowns ?? []), step] }, reason: `To ${newFace} from ${step.effectiveOn}, subject to ${step.parties.join(' and ')}` });
}

/** A party's written acceptance. When every party has accepted, the face value falls; until then nothing changes. */
export function confirmStepDown(ctx: EngineContext, bondId: string, stepDownId: string, input: { party: string; evidence: string }): Bond {
  authoriseWrite(ctx);
  personOnly(ctx, 'A step-down acceptance');
  const bond = load(ctx, bondId);
  const step = (bond.stepDowns ?? []).find((entry) => entry.id === stepDownId);
  if (!step) throw new DomainError('STEP_DOWN_NOT_FOUND', 'No such step-down', 404);
  if (step.applied) throw new DomainError('STEP_DOWN_APPLIED', 'Already in effect.', 409);
  const party = text(input.party, 'party', 2, 120);
  if (!step.parties.includes(party)) throw new DomainError('FIELD_INVALID', `party: one of ${step.parties.join(', ')}`, 422, [{ field: 'party', message: 'Not a required party' }]);
  if (step.confirmations.some((entry) => entry.party === party)) throw new DomainError('ALREADY_CONFIRMED', `${party} has already accepted.`, 409);
  const confirmations = [...step.confirmations, { party, evidence: text(input.evidence, 'evidence', 5, 500), by: ctx.auth.actorId, at: new Date().toISOString() }];
  const applied = step.parties.every((needed) => confirmations.some((entry) => entry.party === needed));
  const stepDowns = (bond.stepDowns ?? []).map((entry) => (entry.id === stepDownId ? { ...entry, confirmations, applied } : entry));
  const next: Bond = { ...bond, stepDowns, ...(applied ? { amountMinor: step.newFaceMinor } : {}) };
  return save(ctx, { eventType: 'BOND_STEP_DOWN_CONFIRMED', bond: next, reason: applied ? `In effect: face value ${step.newFaceMinor}` : `${party} accepted; awaiting ${step.parties.filter((needed) => !confirmations.some((entry) => entry.party === needed)).join(', ')}` });
}

export function recordDemand(ctx: EngineContext, bondId: string, input: { amountMinor: number; date: string; evidence: string }): Bond {
  authorise(ctx, 'BUDGET_COST', 'A', L3);
  personOnly(ctx, 'A demand on a bond');
  const bond = load(ctx, bondId);
  const demands = bond.demands ?? [];
  const amount = minor(input.amountMinor, 'amountMinor', { positive: true });
  const called = demands.reduce((sum, entry) => sum + entry.amountMinor, 0);
  if (called + amount > bond.amountMinor) throw new DomainError('FIELD_INVALID', 'amountMinor: more than the bond’s face value', 422, [{ field: 'amountMinor', message: `At most ${bond.amountMinor - called}` }]);
  return save(ctx, { eventType: 'BOND_DEMAND_RECORDED', bond: { ...bond, demands: [...demands, { id: ulid(), amountMinor: amount, date: isoDate(input.date, 'date'), evidence: text(input.evidence, 'evidence', 5, 1000), by: ctx.auth.actorId, at: new Date().toISOString() }] }, reason: `Demand of ${amount}` });
}

export type CollateralPosition = {
  bondId: string;
  reference: string;
  faceMinor: number;
  collateralPercent: number | null;
  requiredMinor: number | null;
  postedMinor: number;
  /** Held beyond what the requirement now needs: returnable, not spendable until returned. */
  returnableMinor: number;
  premiumMinor: number | null;
  demandedMinor: number;
  contingentMinor: number;
  pendingStepDowns: StepDown[];
  /** Past expiry with collateral still held and no return recorded. */
  expiredUnreturned: boolean;
};

export function collateralPositionOf(bond: Bond, day = today()): CollateralPosition {
  const required = bond.status === 'ACTIVE' ? requiredOf(bond) : 0;
  const demanded = (bond.demands ?? []).reduce((sum, entry) => sum + entry.amountMinor, 0);
  return {
    bondId: bond.id,
    reference: bond.reference,
    faceMinor: bond.amountMinor,
    collateralPercent: bond.collateralPercent ?? null,
    requiredMinor: required,
    postedMinor: bond.cashCollateralMinor,
    returnableMinor: required === null ? 0 : Math.max(0, bond.cashCollateralMinor - required),
    premiumMinor: bond.premiumMinor ?? null,
    demandedMinor: demanded,
    contingentMinor: bond.status === 'ACTIVE' ? Math.max(0, bond.amountMinor - demanded) : 0,
    pendingStepDowns: (bond.stepDowns ?? []).filter((entry) => !entry.applied),
    expiredUnreturned: bond.cashCollateralMinor > 0 && bond.expiresOn !== undefined && bond.expiresOn < day,
  };
}

export function collateralPositions(ctx: EngineContext, day = today()): CollateralPosition[] {
  authorise(ctx, 'BUDGET_COST', 'R', L3);
  return collateralPositionsOf(ctx, day);
}

export function collateralPositionsOf(ctx: EngineContext, day = today()): CollateralPosition[] {
  return ctx.ledger
    .list(governanceProject(ctx), 'BondGuarantee')
    .filter((record) => record.tenantId === ctx.tenantId)
    .map((record) => collateralPositionOf(record.state as unknown as Bond, day));
}
