import { DomainError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import { authorise, authoriseAny, write, type EngineContext } from '../../engines/context.ts';
import {
  governanceProject,
  isoDate,
  minor,
  oneOf,
  optionalText,
  personOnly,
  projectName,
  tenantProject,
  text,
  today,
} from './common.ts';

/**
 * The registers a commercial risk position is read from.
 *
 * Each closes a gap the platform had: the company's own cash and overhead (the
 * project ledgers know what each job owes and is owed, and nothing knew what the
 * business holds or burns); the bonds and guarantees it has given (restricted
 * cash and facility nobody could see); the suppliers in financial difficulty (a
 * supply-chain failure found out when the site went quiet); the liabilities
 * left behind by finished work (historical costs nobody recognised); and the
 * supplier quotations a tender price rests on (expired or unsupported pricing).
 *
 * A register holds what a person recorded and who recorded it. Nothing here is
 * estimated by the platform: an absent record is reported as absent by every
 * reader, never as zero.
 */

const L3 = { dataSensitivity: 'COMMERCIAL_L3' as const };

export function authoriseRead(ctx: EngineContext): void {
  authorise(ctx, 'BUDGET_COST', 'R', L3);
}

function authoriseCommercialWrite(ctx: EngineContext): void {
  authoriseAny(ctx, [['BUDGET_COST', 'U'], ['BUDGET_COST', 'A']], L3);
}

function governanceRecords(ctx: EngineContext, refType: string): Array<Record<string, unknown>> {
  return ctx.ledger
    .list(governanceProject(ctx), refType)
    .filter((record) => record.tenantId === ctx.tenantId)
    .map((record) => record.state);
}

// --- The company's financial position ------------------------------------------

export type CompanyFinancialPosition = {
  id: string;
  tenantId: string;
  /** Cash at bank on `cashAsAt`, from the company's own accounts. */
  cashMinor: number;
  cashAsAt: string;
  /** What the business costs to keep open each month, whatever it builds. */
  fixedOverheadMonthlyMinor: number;
  /** The bonding facility the company's sureties and banks have extended. Zero means none. */
  bondingFacilityMinor: number;
  /** Where the figures come from — "management accounts, November 2026". */
  source: string;
  recordedBy: string;
  recordedAt: string;
};

/**
 * Record the company's cash, overhead and bonding facility.
 *
 * Approval authority over the money, because this is the figure every runway,
 * funding test and stress scenario starts from. A cash date in the future is
 * refused: a forecast of cash is not a balance.
 */
export function recordFinancialPosition(
  ctx: EngineContext,
  input: { cashMinor: number; cashAsAt: string; fixedOverheadMonthlyMinor: number; bondingFacilityMinor?: number; source: string },
): CompanyFinancialPosition {
  authorise(ctx, 'BUDGET_COST', 'A', L3);
  personOnly(ctx, "The company's financial position");
  const cashAsAt = isoDate(input.cashAsAt, 'cashAsAt');
  if (cashAsAt > today()) {
    throw new DomainError('FIELD_INVALID', 'cashAsAt: a balance is as at a date that has happened', 422, [{ field: 'cashAsAt', message: 'Not in the future' }]);
  }
  const position: CompanyFinancialPosition = {
    id: `${ctx.tenantId}-financial-position`,
    tenantId: ctx.tenantId,
    cashMinor: minor(input.cashMinor, 'cashMinor'),
    cashAsAt,
    fixedOverheadMonthlyMinor: minor(input.fixedOverheadMonthlyMinor, 'fixedOverheadMonthlyMinor', { positive: true }),
    bondingFacilityMinor: minor(input.bondingFacilityMinor ?? 0, 'bondingFacilityMinor'),
    source: text(input.source, 'source', 5, 300),
    recordedBy: ctx.auth.actorId,
    recordedAt: new Date().toISOString(),
  };
  write(ctx, {
    projectId: governanceProject(ctx),
    eventType: 'COMPANY_FINANCIAL_POSITION_RECORDED',
    entity: { refType: 'CompanyFinancialPosition', refId: position.id },
    nextState: position as unknown as Record<string, unknown>,
  });
  return position;
}

export function financialPosition(ctx: EngineContext): CompanyFinancialPosition | null {
  authoriseRead(ctx);
  const record = ctx.ledger.get({ refType: 'CompanyFinancialPosition', refId: `${ctx.tenantId}-financial-position` });
  return record && record.tenantId === ctx.tenantId ? (record.state as unknown as CompanyFinancialPosition) : null;
}

// --- Bonds and guarantees ----------------------------------------------------------

export const BOND_KINDS = [
  'PERFORMANCE_BOND',
  'ADVANCE_PAYMENT_BOND',
  'RETENTION_BOND',
  'WARRANTY_BOND',
  'PARENT_COMPANY_GUARANTEE',
  'OTHER',
] as const;
export type BondKind = (typeof BOND_KINDS)[number];

export type BondGuarantee = {
  id: string;
  tenantId: string;
  kind: BondKind;
  reference: string;
  projectId?: string;
  beneficiary: string;
  issuer: string;
  amountMinor: number;
  /** Cash the issuer holds against it — restricted, not available to run the business. */
  cashCollateralMinor: number;
  /** A parent company guarantee is the group's promise, not a draw on the bonding facility. */
  usesFacility: boolean;
  /**
   * Whether the beneficiary may call it on demand, without proving default.
   * Absent where nobody has said — unknown, never assumed conditional. The
   * Financial Control Centre treats an on-demand bond as a no-go term.
   */
  onDemand?: boolean;
  issuedOn: string;
  expiresOn?: string;
  status: 'ACTIVE' | 'RELEASED';
  releasedOn?: string;
  releaseNote?: string;
  recordedBy: string;
  recordedAt: string;
};

export function recordBond(
  ctx: EngineContext,
  input: {
    kind: BondKind;
    reference: string;
    projectId?: string;
    beneficiary: string;
    issuer: string;
    amountMinor: number;
    cashCollateralMinor?: number;
    onDemand?: boolean;
    issuedOn: string;
    expiresOn?: string;
  },
): BondGuarantee {
  authoriseCommercialWrite(ctx);
  personOnly(ctx, 'A bond or guarantee');
  const kind = oneOf(input.kind, 'kind', BOND_KINDS);
  const amountMinor = minor(input.amountMinor, 'amountMinor', { positive: true });
  const cashCollateralMinor = minor(input.cashCollateralMinor ?? 0, 'cashCollateralMinor');
  if (cashCollateralMinor > amountMinor) {
    throw new DomainError('FIELD_INVALID', 'cashCollateralMinor: collateral cannot exceed the bond', 422, [{ field: 'cashCollateralMinor', message: 'Not more than the amount' }]);
  }
  const issuedOn = isoDate(input.issuedOn, 'issuedOn');
  const expiresOn = input.expiresOn ? isoDate(input.expiresOn, 'expiresOn') : undefined;
  if (expiresOn && expiresOn < issuedOn) {
    throw new DomainError('FIELD_INVALID', 'expiresOn: a bond cannot expire before it is issued', 422, [{ field: 'expiresOn', message: 'On or after the issue date' }]);
  }
  const project = input.projectId ? tenantProject(ctx, input.projectId) : undefined;
  const bond: BondGuarantee = {
    id: ulid(),
    tenantId: ctx.tenantId,
    kind,
    reference: text(input.reference, 'reference', 1, 120),
    ...(project ? { projectId: project.projectId } : {}),
    beneficiary: text(input.beneficiary, 'beneficiary', 2, 200),
    issuer: text(input.issuer, 'issuer', 2, 200),
    amountMinor,
    cashCollateralMinor,
    usesFacility: kind !== 'PARENT_COMPANY_GUARANTEE',
    ...(typeof input.onDemand === 'boolean' ? { onDemand: input.onDemand } : {}),
    issuedOn,
    ...(expiresOn ? { expiresOn } : {}),
    status: 'ACTIVE',
    recordedBy: ctx.auth.actorId,
    recordedAt: new Date().toISOString(),
  };
  write(ctx, {
    projectId: governanceProject(ctx),
    eventType: 'BOND_RECORDED',
    entity: { refType: 'BondGuarantee', refId: bond.id },
    nextState: bond as unknown as Record<string, unknown>,
  });
  return bond;
}

export function releaseBond(ctx: EngineContext, bondId: string, input: { releasedOn: string; note: string }): BondGuarantee {
  authoriseCommercialWrite(ctx);
  personOnly(ctx, 'A bond release');
  const record = ctx.ledger.get({ refType: 'BondGuarantee', refId: bondId });
  if (!record || record.tenantId !== ctx.tenantId) throw new DomainError('BOND_NOT_FOUND', 'No such bond or guarantee on the register', 404);
  const bond = record.state as unknown as BondGuarantee;
  if (bond.status === 'RELEASED') throw new DomainError('BOND_ALREADY_RELEASED', `Released on ${bond.releasedOn}`, 409);
  const releasedOn = isoDate(input.releasedOn, 'releasedOn');
  const next: BondGuarantee = { ...bond, status: 'RELEASED', releasedOn, releaseNote: text(input.note, 'note', 5, 500) };
  write(ctx, {
    projectId: governanceProject(ctx),
    eventType: 'BOND_RELEASED',
    entity: { refType: 'BondGuarantee', refId: bondId },
    nextState: next as unknown as Record<string, unknown>,
  });
  return next;
}

export type BondRegister = {
  bonds: Array<BondGuarantee & { projectName?: string; expiringSoon: boolean }>;
  /** Active bonds drawing on the facility. */
  facilityUsedMinor: number;
  /** Active bonds and guarantees of every kind. */
  outstandingMinor: number;
  restrictedCashMinor: number;
  /**
   * Bonds and guarantees recorded on a project's close-out security position
   * (`practicalcompletion.recordSecurityPosition`) with no entry here by the
   * same reference. That record deliberately carries no value, so these are not
   * in the facility or restricted-cash figures — listed so the gap is seen.
   */
  unvalued: Array<{ projectId: string; projectName: string; kind: string; reference: string; holder: string; expiresOn?: string }>;
};

/** Within this many days of expiry a bond is flagged — the beneficiary will ask for an extension or call it. */
const EXPIRY_WATCH_DAYS = 60;

export function bondRegister(ctx: EngineContext): BondRegister {
  authoriseRead(ctx);
  const day = today();
  const watch = new Date(Date.parse(`${day}T00:00:00Z`) + EXPIRY_WATCH_DAYS * 86_400_000).toISOString().slice(0, 10);
  const bonds = governanceRecords(ctx, 'BondGuarantee').map((state) => {
    const bond = state as unknown as BondGuarantee;
    return {
      ...bond,
      ...(bond.projectId ? { projectName: projectName(ctx, bond.projectId) } : {}),
      expiringSoon: bond.status === 'ACTIVE' && bond.expiresOn !== undefined && bond.expiresOn <= watch,
    };
  });
  const active = bonds.filter((bond) => bond.status === 'ACTIVE');
  const references = new Set(bonds.map((bond) => bond.reference.trim().toLowerCase()));
  const unvalued = ctx.ledger
    .listByTenant(ctx.tenantId, 'CommercialSecurity')
    .map((record) => record.state)
    .filter((state) => ['PERFORMANCE_BOND', 'PARENT_COMPANY_GUARANTEE'].includes(String(state.kind)) && !references.has(String(state.reference ?? '').trim().toLowerCase()))
    .map((state) => ({
      projectId: String(state.projectId),
      projectName: projectName(ctx, String(state.projectId)),
      kind: String(state.kind),
      reference: String(state.reference),
      holder: String(state.holder ?? ''),
      ...(state.expiresOn ? { expiresOn: String(state.expiresOn) } : {}),
    }));
  return {
    bonds,
    facilityUsedMinor: active.filter((bond) => bond.usesFacility).reduce((sum, bond) => sum + bond.amountMinor, 0),
    outstandingMinor: active.reduce((sum, bond) => sum + bond.amountMinor, 0),
    // Collateral is restricted until its return is recorded — releasing a bond does not bring the cash back.
    restrictedCashMinor: bonds.reduce((sum, bond) => sum + bond.cashCollateralMinor, 0),
    unvalued,
  };
}

// --- Supplier financial concerns ----------------------------------------------------

export const CONCERN_LEVELS = ['DETERIORATING', 'SERIOUS_DISTRESS', 'CLEARED'] as const;
export type ConcernLevel = (typeof CONCERN_LEVELS)[number];

export type ConcernEntry = {
  level: ConcernLevel;
  /** What was seen: late payment of its own suppliers, a filing, a credit downgrade, staff leaving site. */
  indicators: string;
  projectIds: string[];
  /** The assessed cost of replacing it on the work it still has to do, where somebody has assessed it. */
  replacementCostMinor?: number;
  recordedBy: string;
  recordedAt: string;
};

export type SupplierFinancialConcern = {
  id: string;
  tenantId: string;
  supplierName: string;
  supplierId?: string;
  entries: ConcernEntry[];
};

function concernKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80);
}

/**
 * Record what is known about a supplier's financial health.
 *
 * One record per supplier, every entry kept: the history of how a supplier
 * went from fine to deteriorating to distress is the evidence that somebody
 * saw it coming. A supplier on the supply chain register is named by its id and
 * takes its registered name; anybody else is named as written.
 */
export function recordSupplierConcern(
  ctx: EngineContext,
  input: { supplierId?: string; supplierName?: string; level: ConcernLevel; indicators: string; projectIds?: string[]; replacementCostMinor?: number },
): SupplierFinancialConcern {
  authoriseAny(ctx, [['PROCUREMENT_AWARD', 'U'], ['PROCUREMENT_AWARD', 'A']], L3);
  personOnly(ctx, 'A supplier financial concern');
  let supplierName: string;
  let supplierId: string | undefined;
  if (input.supplierId) {
    const supplier = ctx.ledger.get({ refType: 'Supplier', refId: input.supplierId });
    if (!supplier || supplier.state.tenantId !== ctx.tenantId) {
      throw new DomainError('FIELD_INVALID', 'supplierId: not on the supply chain register', 422, [{ field: 'supplierId', message: 'Not on the register' }]);
    }
    supplierId = input.supplierId;
    supplierName = String(supplier.state.legalName ?? supplier.state.tradingName ?? input.supplierId);
  } else {
    supplierName = text(input.supplierName, 'supplierName', 2, 200);
  }
  const level = oneOf(input.level, 'level', CONCERN_LEVELS);
  const projectIds = [...new Set((input.projectIds ?? []).map((id) => tenantProject(ctx, id, 'projectIds').projectId))];
  const entry: ConcernEntry = {
    level,
    indicators: text(input.indicators, 'indicators', 20, 2000),
    projectIds,
    ...(input.replacementCostMinor !== undefined ? { replacementCostMinor: minor(input.replacementCostMinor, 'replacementCostMinor') } : {}),
    recordedBy: ctx.auth.actorId,
    recordedAt: new Date().toISOString(),
  };
  const id = `${ctx.tenantId}-concern-${supplierId ?? concernKey(supplierName)}`;
  const existing = ctx.ledger.get({ refType: 'SupplierFinancialConcern', refId: id });
  const prior = existing && existing.tenantId === ctx.tenantId ? (existing.state as unknown as SupplierFinancialConcern) : undefined;
  const concern: SupplierFinancialConcern = {
    id,
    tenantId: ctx.tenantId,
    supplierName: prior?.supplierName ?? supplierName,
    ...(supplierId ? { supplierId } : {}),
    entries: [...(prior?.entries ?? []), entry],
  };
  write(ctx, {
    projectId: governanceProject(ctx),
    eventType: 'SUPPLIER_FINANCIAL_CONCERN_RECORDED',
    entity: { refType: 'SupplierFinancialConcern', refId: id },
    nextState: concern as unknown as Record<string, unknown>,
  });
  return concern;
}

export type ConcernPosition = SupplierFinancialConcern & { current: ConcernEntry };

/** Every supplier with a concern on record, by its latest entry. */
export function supplierConcerns(ctx: EngineContext): ConcernPosition[] {
  authoriseRead(ctx);
  return governanceRecords(ctx, 'SupplierFinancialConcern').map((state) => {
    const concern = state as unknown as SupplierFinancialConcern;
    return { ...concern, current: concern.entries.at(-1)! };
  });
}

// --- Defects and liability provisions -------------------------------------------------

export const LIABILITY_SOURCES = ['DEFECT', 'LATENT_DEFECT', 'WARRANTY', 'CLAIM', 'ADJUDICATION', 'OTHER'] as const;
export type LiabilitySource = (typeof LIABILITY_SOURCES)[number];

export type LiabilityProvision = {
  id: string;
  tenantId: string;
  projectId: string;
  source: LiabilitySource;
  description: string;
  sourceRef?: string;
  estimatedCostMinor: number;
  /** Whether the company's accounts carry it. An unrecognised one is a cost the accounts do not show. */
  recognised: boolean;
  status: 'OPEN' | 'SETTLED' | 'RELEASED';
  settledMinor?: number;
  closedNote?: string;
  closedAt?: string;
  recordedBy: string;
  recordedAt: string;
};

export function recordLiability(
  ctx: EngineContext,
  input: { projectId: string; source: LiabilitySource; description: string; sourceRef?: string; estimatedCostMinor: number; recognised: boolean },
): LiabilityProvision {
  authoriseCommercialWrite(ctx);
  personOnly(ctx, 'A liability provision');
  if (typeof input.recognised !== 'boolean') {
    throw new DomainError('FIELD_INVALID', 'recognised: say whether the accounts carry it', 422, [{ field: 'recognised', message: 'Yes or no' }]);
  }
  const sourceRef = optionalText(input.sourceRef, 'sourceRef', 200);
  const provision: LiabilityProvision = {
    id: ulid(),
    tenantId: ctx.tenantId,
    projectId: tenantProject(ctx, input.projectId).projectId,
    source: oneOf(input.source, 'source', LIABILITY_SOURCES),
    description: text(input.description, 'description', 10, 2000),
    ...(sourceRef ? { sourceRef } : {}),
    estimatedCostMinor: minor(input.estimatedCostMinor, 'estimatedCostMinor', { positive: true }),
    recognised: input.recognised,
    status: 'OPEN',
    recordedBy: ctx.auth.actorId,
    recordedAt: new Date().toISOString(),
  };
  write(ctx, {
    projectId: governanceProject(ctx),
    eventType: 'LIABILITY_PROVISION_RECORDED',
    entity: { refType: 'LiabilityProvision', refId: provision.id },
    nextState: provision as unknown as Record<string, unknown>,
  });
  return provision;
}

export function closeLiability(
  ctx: EngineContext,
  provisionId: string,
  input: { outcome: 'SETTLED' | 'RELEASED'; settledMinor?: number; note: string },
): LiabilityProvision {
  authoriseCommercialWrite(ctx);
  personOnly(ctx, 'Closing a liability provision');
  const record = ctx.ledger.get({ refType: 'LiabilityProvision', refId: provisionId });
  if (!record || record.tenantId !== ctx.tenantId) throw new DomainError('PROVISION_NOT_FOUND', 'No such liability provision', 404);
  const provision = record.state as unknown as LiabilityProvision;
  if (provision.status !== 'OPEN') throw new DomainError('PROVISION_CLOSED', `Already ${provision.status.toLowerCase()}`, 409);
  const outcome = oneOf(input.outcome, 'outcome', ['SETTLED', 'RELEASED'] as const);
  if (outcome === 'SETTLED' && input.settledMinor === undefined) {
    throw new DomainError('FIELD_INVALID', 'settledMinor: a settlement states what it cost', 422, [{ field: 'settledMinor', message: 'Required when settled' }]);
  }
  const next: LiabilityProvision = {
    ...provision,
    status: outcome,
    ...(outcome === 'SETTLED' ? { settledMinor: minor(input.settledMinor, 'settledMinor') } : {}),
    closedNote: text(input.note, 'note', 5, 1000),
    closedAt: new Date().toISOString(),
  };
  write(ctx, {
    projectId: governanceProject(ctx),
    eventType: 'LIABILITY_PROVISION_CLOSED',
    entity: { refType: 'LiabilityProvision', refId: provisionId },
    nextState: next as unknown as Record<string, unknown>,
  });
  return next;
}

export type LiabilityRegister = {
  provisions: Array<LiabilityProvision & { projectName: string }>;
  openMinor: number;
  unrecognisedMinor: number;
};

export function liabilityRegister(ctx: EngineContext): LiabilityRegister {
  authoriseRead(ctx);
  const provisions = governanceRecords(ctx, 'LiabilityProvision').map((state) => {
    const provision = state as unknown as LiabilityProvision;
    return { ...provision, projectName: projectName(ctx, provision.projectId) };
  });
  const open = provisions.filter((provision) => provision.status === 'OPEN');
  return {
    provisions,
    openMinor: open.reduce((sum, provision) => sum + provision.estimatedCostMinor, 0),
    unrecognisedMinor: open.filter((provision) => !provision.recognised).reduce((sum, provision) => sum + provision.estimatedCostMinor, 0),
  };
}

/** Open provisions on one project, for its downside forecast. Reads the register without a second authorisation. */
export function openLiabilitiesFor(ctx: EngineContext, projectId: string): LiabilityProvision[] {
  return governanceRecords(ctx, 'LiabilityProvision')
    .map((state) => state as unknown as LiabilityProvision)
    .filter((provision) => provision.projectId === projectId && provision.status === 'OPEN');
}

/** Suppliers whose latest entry names this project, for its downside forecast and its dashboard row. */
export function concernsFor(ctx: EngineContext, projectId: string): ConcernPosition[] {
  return governanceRecords(ctx, 'SupplierFinancialConcern')
    .map((state) => {
      const concern = state as unknown as SupplierFinancialConcern;
      return { ...concern, current: concern.entries.at(-1)! };
    })
    .filter((concern) => concern.current.level !== 'CLEARED' && concern.current.projectIds.includes(projectId));
}

// --- Tender quotations -----------------------------------------------------------------

export type TenderQuotation = {
  id: string;
  projectId: string;
  packageName: string;
  supplierName: string;
  amountMinor: number;
  receivedOn: string;
  validUntil: string;
  /** The quotation document — a file reference or evidence id. Without one the price is unsupported. */
  documentRef?: string;
  /** Whether the tender price relies on it. */
  usedInPrice: boolean;
  /** The item and quantity quoted, matched to a material line of the price build-up (`pricing.ts`). */
  item?: string;
  quantity?: number;
  currency?: string;
  /** False where the supplier quotes ex works. */
  deliveryIncluded?: boolean;
  exclusions?: string[];
  /** A person's statement that every exclusion is priced elsewhere in the build-up. */
  exclusionsPricedElsewhere?: boolean;
  recordedBy: string;
  recordedAt: string;
};

export function recordQuotation(
  ctx: EngineContext,
  input: {
    packageName: string;
    supplierName: string;
    amountMinor: number;
    receivedOn: string;
    validUntil: string;
    documentRef?: string;
    usedInPrice: boolean;
    item?: string;
    quantity?: number;
    currency?: string;
    deliveryIncluded?: boolean;
    exclusions?: string[];
    exclusionsPricedElsewhere?: boolean;
  },
): TenderQuotation {
  authoriseAny(ctx, [['ESTIMATE_TENDER', 'C'], ['ESTIMATE_TENDER', 'U']], L3);
  personOnly(ctx, 'A supplier quotation');
  if (typeof input.usedInPrice !== 'boolean') {
    throw new DomainError('FIELD_INVALID', 'usedInPrice: say whether the tender price relies on it', 422, [{ field: 'usedInPrice', message: 'Yes or no' }]);
  }
  const receivedOn = isoDate(input.receivedOn, 'receivedOn');
  const validUntil = isoDate(input.validUntil, 'validUntil');
  if (validUntil < receivedOn) {
    throw new DomainError('FIELD_INVALID', 'validUntil: a quotation cannot lapse before it arrived', 422, [{ field: 'validUntil', message: 'On or after the received date' }]);
  }
  const documentRef = optionalText(input.documentRef, 'documentRef', 300);
  const item = optionalText(input.item, 'item', 200);
  if (input.quantity !== undefined && (typeof input.quantity !== 'number' || !Number.isFinite(input.quantity) || input.quantity <= 0)) {
    throw new DomainError('FIELD_INVALID', 'quantity: more than zero', 422, [{ field: 'quantity', message: 'More than zero' }]);
  }
  const currency = input.currency === undefined ? undefined : String(input.currency).toUpperCase();
  if (currency !== undefined && !/^[A-Z]{3}$/.test(currency)) throw new DomainError('FIELD_INVALID', 'currency: a three-letter code', 422, [{ field: 'currency', message: 'ISO 4217' }]);
  const exclusions = (input.exclusions ?? []).map((entry, index) => text(entry, `exclusions[${index}]`, 2, 500));
  const quotation: TenderQuotation = {
    id: ulid(),
    projectId: ctx.projectId,
    packageName: text(input.packageName, 'packageName', 2, 200),
    supplierName: text(input.supplierName, 'supplierName', 2, 200),
    amountMinor: minor(input.amountMinor, 'amountMinor', { positive: true }),
    receivedOn,
    validUntil,
    ...(documentRef ? { documentRef } : {}),
    usedInPrice: input.usedInPrice,
    ...(item ? { item } : {}),
    ...(input.quantity !== undefined ? { quantity: input.quantity } : {}),
    ...(currency ? { currency } : {}),
    ...(input.deliveryIncluded !== undefined ? { deliveryIncluded: Boolean(input.deliveryIncluded) } : {}),
    ...(exclusions.length ? { exclusions } : {}),
    ...(input.exclusionsPricedElsewhere !== undefined ? { exclusionsPricedElsewhere: Boolean(input.exclusionsPricedElsewhere) } : {}),
    recordedBy: ctx.auth.actorId,
    recordedAt: new Date().toISOString(),
  };
  write(ctx, {
    eventType: 'TENDER_QUOTATION_RECORDED',
    entity: { refType: 'TenderQuotation', refId: quotation.id },
    nextState: quotation as unknown as Record<string, unknown>,
  });
  return quotation;
}

export type QuotationIssue = 'EXPIRED' | 'UNSUPPORTED';

export type QuotationPosition = {
  quotations: Array<TenderQuotation & { issues: QuotationIssue[] }>;
  /** Quotations the price relies on that are expired or unsupported — what the commercial approval cannot be given over. */
  blocking: Array<{ id: string; line: string }>;
};

/** The quotations a tender price rests on, each validated against today. */
export function quotationPosition(ctx: EngineContext, day = today()): QuotationPosition {
  const quotations = ctx.ledger
    .list(ctx.projectId, 'TenderQuotation')
    .map((record) => record.state as unknown as TenderQuotation)
    .map((quotation) => {
      const issues: QuotationIssue[] = [];
      if (quotation.validUntil < day) issues.push('EXPIRED');
      if (!quotation.documentRef) issues.push('UNSUPPORTED');
      return { ...quotation, issues };
    });
  const blocking = quotations
    .filter((quotation) => quotation.usedInPrice && quotation.issues.length > 0)
    .map((quotation) => ({
      id: quotation.id,
      line:
        `${quotation.supplierName}'s quotation for ${quotation.packageName}` +
        (quotation.issues.includes('EXPIRED') ? ` expired on ${quotation.validUntil}` : '') +
        (quotation.issues.length === 2 ? ' and' : '') +
        (quotation.issues.includes('UNSUPPORTED') ? ' has no quotation document behind it' : '') +
        ', and the tender price relies on it.',
    }));
  return { quotations, blocking };
}

export function readQuotations(ctx: EngineContext): QuotationPosition {
  authorise(ctx, 'ESTIMATE_TENDER', 'R', L3);
  return quotationPosition(ctx);
}

// --- Project risk class ------------------------------------------------------------------

export const RISK_CLASSES = ['LOW', 'MEDIUM', 'HIGH'] as const;
export type RiskClass = (typeof RISK_CLASSES)[number];

export function classifyProject(ctx: EngineContext, input: { riskClass: RiskClass; rationale: string }): { riskClass: RiskClass } {
  authorise(ctx, 'BUDGET_COST', 'A', L3);
  personOnly(ctx, "A project's risk class");
  const riskClass = oneOf(input.riskClass, 'riskClass', RISK_CLASSES);
  write(ctx, {
    eventType: 'PROJECT_RISK_CLASSIFIED',
    entity: { refType: 'ProjectRiskClass', refId: `${ctx.projectId}-risk-class` },
    nextState: {
      id: `${ctx.projectId}-risk-class`,
      projectId: ctx.projectId,
      riskClass,
      rationale: text(input.rationale, 'rationale', 20, 1000),
      classifiedBy: ctx.auth.actorId,
      classifiedAt: new Date().toISOString(),
    },
  });
  return { riskClass };
}

/** The class a director gave the project, or null where nobody has — the dashboard then applies the unclassified thresholds and says so. */
export function riskClassOf(ctx: EngineContext, projectId: string): RiskClass | null {
  const record = ctx.ledger.get({ refType: 'ProjectRiskClass', refId: `${projectId}-risk-class` });
  return record && record.tenantId === ctx.tenantId ? (record.state.riskClass as RiskClass) : null;
}
