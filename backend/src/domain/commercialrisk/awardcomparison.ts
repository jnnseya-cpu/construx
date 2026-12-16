import { createHash } from 'node:crypto';
import { DomainError } from '../../core/errors.ts';
import { authorise, write, type EngineContext } from '../../engines/context.ts';
import type { TenderParticulars } from '../tenderparticulars.ts';
import { projectTender } from '../tenderregister.ts';
import { oneOf, personOnly, text } from './common.ts';
import { offerEvaluationOf } from './pricing.ts';

/**
 * The award against the tender (the uploaded specification's C07: "contract
 * comparison at award must reopen changes from tender terms").
 *
 * When the award contract is on the record, it is compared with what was
 * tendered, term by term, where both sides state the term in a form that can
 * be compared without a reader's judgement:
 *
 *  - the contract sum against the tendered price (the offered price of the
 *    build-up, else the locked bid pack's estimate, else the latest estimate);
 *  - the form of contract against the form the tender named;
 *  - the defects period against the months the tender's defects clause stated;
 *  - every qualification the bid was priced on, against those the contract carries.
 *
 * Each difference is a change, reopened: it stays open until somebody with
 * approval authority over the contract decides it — accepted, to be
 * renegotiated, or declined — and a decision binds only the change as it was
 * when decided. Until then it blocks acceptance of the contract at award. The
 * tender's other stated clauses cannot be compared by rule and are listed by
 * name, to be read against the award contract by a person.
 */

export const AWARD_DECISIONS = ['ACCEPTED', 'RENEGOTIATE', 'DECLINED'] as const;
export type AwardDecision = (typeof AWARD_DECISIONS)[number];

export type AwardChange = { key: string; term: string; tender: string; award: string; fingerprint: string };
type DecisionEntry = { key: string; fingerprint: string; decision: AwardDecision; note: string; by: string; at: string };
type ComparisonState = { id: string; projectId: string; decisions: DecisionEntry[] };

export type AwardComparison = {
  projectId: string;
  contractId: string | null;
  contractReference: string | null;
  changes: Array<AwardChange & { decision: DecisionEntry | null }>;
  /** Changes with no decision on them as they stand. */
  open: AwardChange[];
  /** Clauses the tender stated that no rule compares: read them against the award contract. */
  notCompared: string[];
};

const L4 = { dataSensitivity: 'LEGAL_L4' as const };
const ref = (projectId: string) => ({ refType: 'AwardComparison', refId: `${projectId}-award-comparison` });
const fingerprintOf = (key: string, tender: string, award: string) => createHash('sha256').update(JSON.stringify([key, tender, award])).digest('hex').slice(0, 32);
const normalise = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

function awardContract(ctx: EngineContext): Record<string, unknown> | null {
  const contracts = ctx.ledger.list(ctx.projectId, 'Contract').filter((record) => record.tenantId === ctx.tenantId && record.state.status !== 'TERMINATED');
  return contracts.at(-1)?.state ?? null;
}

function tendered(ctx: EngineContext): { priceMinor: number | null; priceFrom: string; qualifications: string[] } {
  const offer = offerEvaluationOf(ctx).price?.offered.priceMinor;
  const pack = ctx.ledger
    .list(ctx.projectId, 'BidSubmissionPack')
    .filter((record) => record.state.status === 'LOCKED')
    .at(-1);
  const assembly = pack?.state.assembly as { estimateTotalMinor?: number; qualifications?: string[] } | undefined;
  const estimate = ctx.ledger.list(ctx.projectId, 'Estimate').at(-1)?.state;
  const qualifications = assembly?.qualifications ?? [];
  if (offer !== undefined) return { priceMinor: offer, priceFrom: 'the offered price of the build-up', qualifications };
  if (assembly?.estimateTotalMinor !== undefined) return { priceMinor: Number(assembly.estimateTotalMinor), priceFrom: 'the locked bid pack', qualifications };
  if (estimate) return { priceMinor: Number(estimate.totalMinor ?? 0), priceFrom: 'the latest estimate', qualifications };
  return { priceMinor: null, priceFrom: '', qualifications };
}

function load(ctx: EngineContext): ComparisonState {
  const record = ctx.ledger.get(ref(ctx.projectId));
  return record && record.tenantId === ctx.tenantId ? (record.state as unknown as ComparisonState) : { id: ref(ctx.projectId).refId, projectId: ctx.projectId, decisions: [] };
}

/** Built without an authorisation of its own: the award gate and the read route authorise. */
export function awardComparisonOf(ctx: EngineContext): AwardComparison {
  const contract = awardContract(ctx);
  if (!contract) return { projectId: ctx.projectId, contractId: null, contractReference: null, changes: [], open: [], notCompared: [] };
  const particulars: TenderParticulars | undefined = projectTender(ctx).particulars;
  const tender = tendered(ctx);
  const changes: AwardChange[] = [];
  const add = (key: string, term: string, tenderSays: string, awardSays: string) => changes.push({ key, term, tender: tenderSays, award: awardSays, fingerprint: fingerprintOf(key, tenderSays, awardSays) });

  const sum = Number(contract.contractSumMinor ?? 0);
  if (tender.priceMinor !== null && tender.priceMinor !== sum) add('CONTRACT_SUM', 'Contract sum', `${tender.priceMinor} (${tender.priceFrom})`, String(sum));

  const tenderForm = particulars?.contract?.form;
  const awardForm = String(contract.form ?? '');
  if (tenderForm && awardForm && !normalise(awardForm).includes(normalise(tenderForm)) && !normalise(tenderForm).includes(normalise(awardForm))) add('FORM', 'Form of contract', tenderForm, awardForm);

  const defects = particulars?.contract?.clauses.find((clause) => clause.topic === 'DEFECTS' && clause.value !== undefined && /month/i.test(clause.unit ?? ''));
  const awardDefects = contract.defectsLiabilityMonths === undefined ? null : Number(contract.defectsLiabilityMonths);
  if (defects && awardDefects !== null && defects.value !== awardDefects) add('DEFECTS_PERIOD', 'Defects period', `${defects.value} months${defects.clause ? ` (clause ${defects.clause})` : ''}`, `${awardDefects} months`);

  const carried = new Set(((contract.carriedQualifications as string[] | undefined) ?? []).map(normalise));
  tender.qualifications.forEach((qualification, index) => {
    if (!carried.has(normalise(qualification))) add(`QUALIFICATION_${index + 1}`, 'Qualification the bid was priced on', qualification, 'Not carried into the contract');
  });

  const compared = new Set(['DEFECTS']);
  const notCompared = [...new Set((particulars?.contract?.clauses ?? []).map((clause) => clause.topic).filter((topic) => !compared.has(topic)))].map((topic) => topic.toLowerCase().replaceAll('_', ' '));

  const state = load(ctx);
  const withDecisions = changes.map((change) => ({ ...change, decision: state.decisions.filter((entry) => entry.key === change.key && entry.fingerprint === change.fingerprint).at(-1) ?? null }));
  return {
    projectId: ctx.projectId,
    contractId: String(contract.id ?? contract.contractId ?? ''),
    contractReference: String(contract.reference ?? contract.form ?? ''),
    changes: withDecisions,
    open: withDecisions.filter((change) => !change.decision).map(({ decision: _decision, ...change }) => change),
    notCompared,
  };
}

export function awardComparison(ctx: EngineContext): AwardComparison {
  authorise(ctx, 'CONTRACTS_CLAIMS', 'R', L4);
  return awardComparisonOf(ctx);
}

/** Decide a reopened change, as it stands now. A later change to either side reopens it. */
export function decideAwardChange(ctx: EngineContext, input: { key: string; decision: AwardDecision; note: string }): AwardComparison {
  authorise(ctx, 'CONTRACTS_CLAIMS', 'A', L4);
  personOnly(ctx, 'A decision on a change from the tender');
  const comparison = awardComparisonOf(ctx);
  const change = comparison.changes.find((entry) => entry.key === input.key);
  if (!change) throw new DomainError('AWARD_CHANGE_NOT_FOUND', 'No such change between the tender and the award contract as they stand.', 404);
  const entry: DecisionEntry = { key: change.key, fingerprint: change.fingerprint, decision: oneOf(input.decision, 'decision', AWARD_DECISIONS), note: text(input.note, 'note', 10, 2000), by: ctx.auth.actorId, at: new Date().toISOString() };
  const state = load(ctx);
  write(ctx, { eventType: 'AWARD_CHANGE_DECIDED', entity: ref(ctx.projectId), nextState: { ...state, decisions: [...state.decisions, entry] } as unknown as Record<string, unknown>, reason: `${change.term}: ${entry.decision.toLowerCase()} — ${entry.note}` });
  return awardComparisonOf(ctx);
}
