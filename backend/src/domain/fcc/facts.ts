import { DomainError, ForbiddenError } from '../../core/errors.ts';
import { certificateDirections } from '../../engines/cost.ts';
import { authorise, type EngineContext } from '../../engines/context.ts';
import type { Platform } from '../../platform.ts';
import { contractClausePosition, type RiskFinding } from '../clauselibrary.ts';
import { changeRegister, type ChangePosition } from '../commercialrisk/changes.ts';
import { costToCompleteOf, type CostToComplete } from '../commercialrisk/costtocomplete.ts';
import { contractValueOf } from '../commercialrisk/dashboard.ts';
import { economicsOf, type Economics } from '../commercialrisk/economics.ts';
import { positionOf, type ForecastPosition } from '../commercialrisk/forecasts.ts';
import { capacityPositionOf, cashEvents, type CapacityPosition, type CashEvent } from '../commercialrisk/liquidity.ts';
import { evaluationOf } from '../commercialrisk/opportunity.ts';
import { offerEvaluationOf, type OfferEvaluation } from '../commercialrisk/pricing.ts';
import {
  bondRegister,
  financialPosition,
  liabilityRegister,
  quotationPosition,
  riskClassOf,
  type BondRegister,
  type CompanyFinancialPosition,
  type LiabilityRegister,
  type QuotationPosition,
  type RiskClass,
} from '../commercialrisk/registers.ts';
import { contractReviewForProject, type ContractReviewRow } from '../contractreview.ts';
import { budgetPosition, type BudgetPosition } from '../purchasing/budget.ts';
import { payables, type Payable } from '../purchasing/payables.ts';
import { retentionRegister } from '../purchasing/retentionliability.ts';
import { retentionPosition } from '../retention.ts';
import { liveProjects } from '../structure.ts';
import { projectTender } from '../tenderregister.ts';
import { commitmentsOf, contractTermsOf, prelimLinesOf, timeEntriesOf, type FccCommitment, type FccContractTerm, type FccPrelimLine, type FccTimeEntry } from './registers.ts';
import { lossAbsorbingCapital, settingsOf, type FccSettings, type LossCapital } from './settings.ts';

/**
 * What the Financial Control Centre reads, project by project and for the
 * company, each through the reader that already owns it and behind that
 * reader's own gate.
 *
 * A source is read once per request and memoised. Each read comes back as a
 * `Src`: the value with the records it rests on, or WITHHELD where the
 * identity is refused it, or NO_DATA where nothing is recorded — with the
 * reason. A lens never turns either of those into a number.
 *
 * The cash-collection figures read the core payment certificates. The finance
 * add-on's receivables and payables ledgers are raised from the same
 * certificates, so reading both would count every certificate twice; they are
 * deliberately not read here.
 */

const L3 = { dataSensitivity: 'COMMERCIAL_L3' as const };

export type Src<T> = { ok: true; value: T; records: string[] } | { ok: false; status: 'WITHHELD' | 'NO_DATA'; reason: string };

export const STATUS_GROUPS = ['pipeline', 'live', 'defects', 'closed'] as const;
export type StatusGroup = (typeof STATUS_GROUPS)[number];
export const DEFAULT_STATUS: readonly StatusGroup[] = ['live', 'defects'];

const GROUP_OF: Record<string, StatusGroup> = {
  LIVE_MOBILISING: 'live',
  LIVE_ACTIVE: 'live',
  ON_HOLD: 'live',
  SUSPENDED: 'live',
  HANDOVER: 'defects',
  OPERATIONS: 'defects',
  CLOSED_LOST: 'closed',
  WITHDRAWN: 'closed',
  TERMINATED: 'closed',
  CLOSED_COMPLETE: 'closed',
  CANCELLED: 'closed',
};

const GROUP_OF_PHASE: Record<string, StatusGroup> = {
  CONSTRUCTION: 'live',
  COMMISSIONING: 'live',
  HANDOVER: 'defects',
  OPERATIONS: 'defects',
};

/**
 * Which status group a project is in. The lifecycle state decides once the
 * award gate has moved it (live, defects, closed). Before that — draft, pre-award,
 * negotiation, award pending — the phase decides, as the commercial-risk
 * dashboard's does: a project that joined the platform already on site never
 * passes the award gate here, and is live by its delivery phase.
 */
export function statusGroupOf(lifecycleState: string, phase: string | null): StatusGroup {
  return GROUP_OF[lifecycleState] ?? (phase ? GROUP_OF_PHASE[phase] : undefined) ?? 'pipeline';
}

/** Run a read; a refusal becomes WITHHELD and a domain refusal NO_DATA, each with its reason. Anything else is a fault and is thrown. */
export function attempt<T>(read: () => T, records: (value: T) => string[] = () => []): Src<T> {
  try {
    const value = read();
    return { ok: true, value, records: records(value) };
  } catch (error) {
    if (error instanceof ForbiddenError) return { ok: false, status: 'WITHHELD', reason: `Withheld: ${error.message}` };
    if (error instanceof DomainError) return { ok: false, status: 'NO_DATA', reason: error.message };
    throw error;
  }
}

export const noData = <T>(reason: string): Src<T> => ({ ok: false, status: 'NO_DATA', reason });

function memo<T>(read: () => T): () => T {
  let done = false;
  let value: T;
  return () => {
    if (!done) {
      value = read();
      done = true;
    }
    return value;
  };
}

export type ProjectInfo = {
  projectId: string;
  name: string;
  lifecycleState: string;
  phase: string | null;
  statusGroup: StatusGroup;
  sector: string | null;
  client: string | null;
  continentCode: string | null;
  countryCode: string | null;
  structurePortfolioId: string | null;
  plannedCompletion: string | null;
};

export type ReceivableCertificate = {
  id: string;
  applicationId: string;
  cycleNumber: number;
  appliedMinor: number;
  certifiedMinor: number;
  retentionMinor: number;
  finalDateForPayment: string;
  certifiedAt: string;
  paidMinor: number;
  lastPaidDate: string | null;
  periodEnd: string | null;
};

export type CertificateFacts = {
  receivable: ReceivableCertificate[];
  payable: ReceivableCertificate[];
  /** Future upstream cycle periods after the last one certified, each with its final date for payment. */
  futurePeriods: Array<{ cycleId: string; cycleNumber: number; finalDateForPayment: string }>;
  cyclesRecorded: number;
};

export type ContractFacts = {
  contractId: string;
  contractSumMinor: number;
  completionDate: string | null;
  liquidatedDamagesPerDayMinor: number | null;
  ldCapPercent: number | null;
  ldCapMinor: number | null;
};

export type ProjectFacts = {
  info: ProjectInfo;
  ctx: EngineContext;
  contract: () => Src<ContractFacts>;
  value: () => Src<number>;
  ctc: () => Src<CostToComplete>;
  forecast: () => Src<ForecastPosition>;
  tenderMarginPercent: () => Src<number | null>;
  certificates: () => Src<CertificateFacts>;
  payables: () => Src<Payable[]>;
  budget: () => Src<BudgetPosition>;
  retentionReceivable: () => Src<{ outstandingMinor: number; undatedContracts: string[] }>;
  retentionPayable: () => Src<{ liabilityMinor: number; contracts: Array<{ contractId: string; reference: string; liabilityMinor: number }> }>;
  changes: () => Src<ChangePosition[]>;
  offer: () => Src<OfferEvaluation>;
  economics: () => Src<Economics>;
  winProbabilityPercent: () => Src<number | null>;
  quotations: () => Src<QuotationPosition>;
  ittBondPercent: () => Src<number | null>;
  clauseFindings: () => Src<RiskFinding[]>;
  reviewSevere: () => Src<ContractReviewRow[]>;
  riskClass: RiskClass | null;
  orderDates: () => Map<string, string>;
};

export type CompanyFacts = {
  ctx: EngineContext;
  platform: Platform;
  day: string;
  settings: FccSettings;
  settingsSource: 'STARTER_TEMPLATE' | 'ACCOUNT';
  figures: Src<true>;
  position: () => Src<CompanyFinancialPosition | null>;
  bonds: () => Src<BondRegister>;
  liabilities: () => Src<LiabilityRegister>;
  capacity: () => Src<CapacityPosition>;
  cashPlan: () => Src<CashEvent[]>;
  lossCapital: () => Src<LossCapital>;
  time: () => Src<FccTimeEntry[]>;
  prelims: () => Src<FccPrelimLine[]>;
  terms: () => Src<FccContractTerm[]>;
  commitments: () => Src<FccCommitment[]>;
};

const ref = (refType: string, refId: string) => `${refType}:${refId}`;

/** The company's own figures, each behind the commercial-L3 gate. */
export function companyFacts(platform: Platform, ctx: EngineContext, day: string): CompanyFacts {
  const read = settingsOf(ctx);
  const figures = attempt(() => {
    authorise(ctx, 'BUDGET_COST', 'R', L3);
    return true as const;
  });
  const gated = <T>(fn: () => T, records: (value: T) => string[] = () => []): (() => Src<T>) =>
    memo(() => (figures.ok ? attempt(fn, records) : (figures as Src<T>)));
  return {
    ctx,
    platform,
    day,
    settings: read.settings,
    settingsSource: read.source,
    figures,
    position: gated(() => financialPosition(ctx), (value) => (value ? [ref('CompanyFinancialPosition', value.id)] : [])),
    bonds: gated(() => bondRegister(ctx), (value) => value.bonds.map((bond) => ref('BondGuarantee', bond.id))),
    liabilities: gated(() => liabilityRegister(ctx), (value) => value.provisions.map((provision) => ref('LiabilityProvision', provision.id))),
    capacity: gated(() => capacityPositionOf(ctx, day)),
    cashPlan: gated(() => cashEvents(ctx).filter((event) => event.status === 'EXPECTED' && !event.sourceId.startsWith('stress:'))),
    lossCapital: gated(() => lossAbsorbingCapital(ctx, read.settings, day)),
    time: gated(() => timeEntriesOf(ctx).filter((entry) => entry.status === 'RECORDED')),
    prelims: gated(() => prelimLinesOf(ctx)),
    terms: gated(() => contractTermsOf(ctx)),
    commitments: gated(() => commitmentsOf(ctx).filter((commitment) => commitment.status === 'OPEN')),
  };
}

export function projectInfo(record: { refId: string; state: Record<string, unknown> }): ProjectInfo {
  const state = record.state;
  const location = (state.location ?? {}) as Record<string, unknown>;
  const lifecycleState = String(state.lifecycleState ?? '');
  return {
    projectId: record.refId,
    name: String(state.name ?? record.refId),
    lifecycleState,
    phase: state.phase ? String(state.phase) : null,
    statusGroup: statusGroupOf(lifecycleState, state.phase ? String(state.phase) : null),
    sector: state.sectorType ? String(state.sectorType) : null,
    client: state.client ? String(state.client) : null,
    continentCode: location.continentCode ? String(location.continentCode).toUpperCase() : null,
    countryCode: location.countryCode ? String(location.countryCode).toUpperCase() : null,
    structurePortfolioId: state.portfolioId ? String(state.portfolioId) : null,
    plannedCompletion: state.plannedCompletion ? String(state.plannedCompletion).slice(0, 10) : null,
  };
}

export function tenantProjects(ctx: EngineContext): ProjectInfo[] {
  return liveProjects(ctx.ledger, ctx.tenantId).map(projectInfo);
}

/**
 * One project's sources, each read through the project's own context so the
 * membership gate applies, and each behind the area its reader belongs to:
 * costs and forecasts at BUDGET_COST, certificates and payables at
 * PAYMENT_APPLICATIONS, pricing and pipeline economics at ESTIMATE_TENDER, the
 * clause library at CONTRACTS_CLAIMS legal L4 (its own gate).
 */
export function projectFacts(pctx: EngineContext, info: ProjectInfo, day: string): ProjectFacts {
  const gate = (area: 'BUDGET_COST' | 'PAYMENT_APPLICATIONS' | 'ESTIMATE_TENDER') => () => authorise(pctx, area, 'R', L3);
  const budgetGate = gate('BUDGET_COST');
  const paymentGate = gate('PAYMENT_APPLICATIONS');
  const tenderGate = gate('ESTIMATE_TENDER');
  const ledger = pctx.ledger;

  const contract = memo((): Src<ContractFacts> =>
    attempt(() => {
      budgetGate();
      const record = ledger.list(info.projectId, 'Contract').filter((entry) => entry.state.status === 'EXECUTED').at(-1);
      if (!record) throw new DomainError('FCC_NO_CONTRACT', 'No contract is executed on this project.', 404);
      const s = record.state;
      const num = (value: unknown) => (value === undefined || value === null || value === '' ? null : Number(value));
      return {
        contractId: record.refId,
        contractSumMinor: Number(s.contractSumMinor ?? 0),
        completionDate: s.completionDate ? String(s.completionDate).slice(0, 10) : null,
        liquidatedDamagesPerDayMinor: num(s.liquidatedDamagesPerDayMinor),
        ldCapPercent: num(s.ldCapPercent),
        ldCapMinor: num(s.ldCapMinor),
      };
    }, (value) => [ref('Contract', value.contractId)]),
  );

  const certificates = memo((): Src<CertificateFacts> =>
    attempt(() => {
      paymentGate();
      const directions = certificateDirections(pctx);
      const payments = new Map<string, { paid: number; last: string | null }>();
      for (const entry of ledger.list(info.projectId, 'LedgerEntry')) {
        if (entry.state.type !== 'PAYMENT') continue;
        const id = String(entry.state.certificateId ?? '');
        const prior = payments.get(id) ?? { paid: 0, last: null };
        const date = entry.state.paidDate ? String(entry.state.paidDate).slice(0, 10) : null;
        payments.set(id, { paid: prior.paid + Number(entry.state.amountMinor ?? 0), last: date && (!prior.last || date > prior.last) ? date : prior.last });
      }
      const periodEnd = new Map<string, string>();
      for (const application of ledger.list(info.projectId, 'PaymentApplication')) {
        const period = application.state.period as { periodEnd?: string } | undefined;
        if (period?.periodEnd) periodEnd.set(application.refId, String(period.periodEnd));
      }
      const shape = (certificate: Record<string, unknown>): ReceivableCertificate => {
        const paid = payments.get(String(certificate.id)) ?? { paid: 0, last: null };
        return {
          id: String(certificate.id),
          applicationId: String(certificate.applicationId ?? ''),
          cycleNumber: Number(certificate.cycleNumber ?? 0),
          appliedMinor: Number(certificate.appliedMinor ?? 0),
          certifiedMinor: Number(certificate.certifiedMinor ?? 0),
          retentionMinor: Number(certificate.retentionMinor ?? 0),
          finalDateForPayment: String(certificate.finalDateForPayment ?? '').slice(0, 10),
          certifiedAt: String(certificate.certifiedAt ?? '').slice(0, 10),
          paidMinor: paid.paid,
          lastPaidDate: paid.last,
          periodEnd: periodEnd.get(String(certificate.applicationId ?? '')) ?? null,
        };
      };
      const receivable = directions.receivable.map(shape);
      const certifiedCycles = new Map<string, number>();
      const applicationCycle = new Map(ledger.list(info.projectId, 'PaymentApplication').map((application) => [application.refId, String(application.state.cycleId ?? '')]));
      for (const certificate of receivable) {
        const cycleId = applicationCycle.get(certificate.applicationId) ?? '';
        certifiedCycles.set(cycleId, Math.max(certifiedCycles.get(cycleId) ?? 0, certificate.cycleNumber));
      }
      const futurePeriods: CertificateFacts['futurePeriods'] = [];
      for (const cycle of directions.upstream) {
        const last = certifiedCycles.get(cycle.refId) ?? 0;
        for (const period of (cycle.state.periods ?? []) as Array<{ cycleNumber: number; finalDateForPayment: string }>) {
          if (period.cycleNumber > last && period.finalDateForPayment >= day) futurePeriods.push({ cycleId: cycle.refId, cycleNumber: period.cycleNumber, finalDateForPayment: period.finalDateForPayment });
        }
      }
      return { receivable, payable: directions.payable.map(shape), futurePeriods, cyclesRecorded: directions.upstream.length };
    }, (value) => [...value.receivable, ...value.payable].map((certificate) => ref('PaymentCertificate', certificate.id))),
  );

  const offer = memo(() => attempt(() => (tenderGate(), offerEvaluationOf(pctx)), (value) => (value.build ? [ref('OfferBuild', `${info.projectId}-offer`)] : [])));

  return {
    info,
    ctx: pctx,
    contract,
    value: memo((): Src<number> => {
      const read = attempt(() => (budgetGate(), contractValueOf(pctx)));
      if (!read.ok) return read;
      if (read.value === null) return noData('No contract is executed on this project, so it has no contract value.');
      const executed = contract();
      return { ok: true, value: read.value, records: executed.ok ? executed.records : [] };
    }),
    ctc: memo(() => attempt(() => (budgetGate(), costToCompleteOf(pctx)), (value) => (value.forecast ? [ref('CostToCompleteForecast', `${info.projectId}-cost-to-complete`)] : []))),
    forecast: memo(() => attempt(() => (budgetGate(), positionOf(pctx)), () => [ref('ProjectForecast', `${info.projectId}-forecasts`)])),
    tenderMarginPercent: memo((): Src<number | null> =>
      attempt(() => {
        budgetGate();
        const budget = ledger.list(info.projectId, 'Budget').filter((entry) => entry.state.status === 'APPROVED').at(-1);
        if (budget && budget.state.tenderMarginPercent !== undefined && budget.state.tenderMarginPercent !== null) return Number(budget.state.tenderMarginPercent);
        const priced = offer();
        return priced.ok && priced.value.price ? priced.value.price.offered.marginPercent : null;
      }),
    ),
    certificates,
    payables: memo(() => attempt(() => payables(pctx, day), (value) => [...new Set(value.map((payable) => ref('PaymentRequest', payable.requestId)))])),
    budget: memo(() => attempt(() => budgetPosition(pctx), (value) => [ref('Budget', value.budgetId)])),
    retentionReceivable: memo((): Src<{ outstandingMinor: number; undatedContracts: string[] }> => {
      const executed = contract();
      if (!executed.ok) return executed.status === 'WITHHELD' ? executed : noData('No contract is executed, so no retention is held under one.');
      const certs = certificates();
      if (!certs.ok) return certs;
      return attempt(() => {
        const position = retentionPosition(pctx, executed.value.contractId, day);
        // Held is read from the upstream certificates alone: the retention
        // position sums every certificate on the project, downstream ones too.
        const held = certs.value.receivable.reduce((sum, certificate) => sum + certificate.retentionMinor, 0);
        const outstandingMinor = Math.max(0, held - position.releasedMinor);
        const undated = outstandingMinor > 0 && position.tranches.some((tranche) => tranche.outstandingMinor > 0 && !tranche.dueOn);
        return { outstandingMinor, undatedContracts: undated ? [executed.value.contractId] : [] };
      }, () => executed.records);
    }),
    retentionPayable: memo(() =>
      attempt(() => {
        const register = retentionRegister(pctx);
        return {
          liabilityMinor: register.totals.liabilityMinor,
          contracts: register.contracts.filter((entry) => entry.liabilityMinor > 0).map((entry) => ({ contractId: entry.contractId, reference: entry.contractReference, liabilityMinor: entry.liabilityMinor })),
        };
      }, (value) => value.contracts.map((entry) => ref('ContractPaymentProfile', entry.contractId))),
    ),
    changes: memo(() => attempt(() => changeRegister(pctx).changes, (value) => value.map((change) => ref('ChangeEvent', change.id)))),
    offer,
    economics: memo(() => attempt(() => (tenderGate(), economicsOf(pctx)))),
    winProbabilityPercent: memo(() => attempt(() => (tenderGate(), evaluationOf(pctx).winProbability?.percent ?? null))),
    quotations: memo(() => attempt(() => (tenderGate(), quotationPosition(pctx, day)), (value) => value.quotations.map((quotation) => ref('TenderQuotation', quotation.id)))),
    ittBondPercent: memo(() =>
      attempt(() => {
        tenderGate();
        const { analysisId } = projectTender(pctx);
        if (!analysisId) return null;
        const terms = ledger.get({ refType: 'ITTAnalysis', refId: analysisId })?.state.commercialTerms as { performanceBondPercent?: number } | undefined;
        return terms?.performanceBondPercent ?? null;
      }),
    ),
    clauseFindings: memo((): Src<RiskFinding[]> => {
      const executed = contract();
      if (!executed.ok) return executed.status === 'WITHHELD' ? executed : { ok: true, value: [], records: [] };
      return attempt(() => contractClausePosition(pctx, executed.value.contractId).risk?.findings ?? []);
    }),
    reviewSevere: memo(() => attempt(() => contractReviewForProject(pctx).rows.filter((row) => row.severity === 'SEVERE'))),
    riskClass: riskClassOf(pctx, info.projectId),
    orderDates: memo(() => {
      const dates = new Map<string, string>();
      for (const record of ledger.list(info.projectId, 'PurchaseOrder')) {
        const first = (record.state.revisions as Array<{ submittedAt?: string; preparedAt?: string }> | undefined)?.[0];
        const at = first?.submittedAt ?? first?.preparedAt;
        if (at) dates.set(record.refId, String(at).slice(0, 10));
      }
      return dates;
    }),
  };
}
