import { DomainError, NotFoundError } from '../../core/errors.ts';
import { write, type EngineContext } from '../../engines/context.ts';
import { isoDate, minor, oneOf, optionalText, tenantProject, text } from '../commercialrisk/common.ts';
import { financeAddDays, financeAddMonths, leaseSchedule, straightLineSchedule } from './calc.ts';
import { entityOf, guard, guardRead, nowIso, personOnly, requireFunction, stateOf, states } from './common.ts';
import { VEHICLE, vehicleOf, type Vehicle } from './fleet.ts';
import { postSource, subledgerBalance, type LineInput } from './ledger.ts';

/**
 * Fixed assets and leases (specification §10.2, §7.2): plant, vehicles and
 * equipment capitalised at cost, depreciated straight line month by month from
 * the month they came into service, and disposed of with the gain or loss
 * worked out from what the ledger actually carries. Leases on the balance
 * sheet as a right-of-use asset and a liability, with the monthly interest,
 * principal and depreciation — so the rental is never also a rental cost.
 *
 * Accounting depreciation only. Capital allowances are a tax computation of
 * their own and are not inferred from book depreciation; a disposal flags the
 * tax adjustment for the tax workpaper rather than making it.
 */

export const ASSET = 'FinanceFixedAsset';
export const LEASE = 'FinanceLease';

export const ASSET_CATEGORIES = { PLANT: '1300', VEHICLE: '1310', EQUIPMENT: '1300' } as const;
type AssetCategory = keyof typeof ASSET_CATEGORIES;

export type FixedAsset = {
  id: string;
  description: string;
  category: AssetCategory;
  vehicleId: string | null;
  costAccount: string;
  netMinor: number;
  recoverableVatMinor: number;
  irrecoverableVatMinor: number;
  /** What is capitalised: the net price plus any VAT that cannot be recovered (FLEET-04). */
  costMinor: number;
  vatReviewNote: string | null;
  inServiceDate: string;
  lifeMonths: number;
  residualMinor: number;
  projectId: string | null;
  funding: 'BANK' | 'SUPPLIER_INVOICE';
  supplierReference: string;
  status: 'ACTIVE' | 'DISPOSED';
  capitalisedJournalId: string;
  depreciated: Array<{ period: string; chargeMinor: number; journalId: string }>;
  disposal: { date: string; proceedsNetMinor: number; outputVatMinor: number; costRemovedMinor: number; accumulatedRemovedMinor: number; gainMinor: number; journalId: string; taxAdjustment: 'ROUTED_TO_TAX_WORKPAPER' } | null;
  recordedBy: string;
  recordedAt: string;
};

export function fixedAssets(ctx: EngineContext): Array<FixedAsset & { version: number; accumulatedMinor: number; netBookValueMinor: number }> {
  return states<FixedAsset>(ctx, ASSET).map((asset) => {
    const accumulatedMinor = -subledgerBalance(ctx, { type: ASSET, id: asset.id }, '1390');
    const cost = subledgerBalance(ctx, { type: ASSET, id: asset.id }, asset.costAccount);
    return { ...asset, accumulatedMinor, netBookValueMinor: cost - accumulatedMinor };
  });
}

function assetOf(ctx: EngineContext, id: string): FixedAsset & { version: number } {
  const asset = stateOf<FixedAsset>(ctx, ASSET, id);
  if (!asset) throw new NotFoundError('No such fixed asset');
  return asset;
}

const lastDay = (month: string) => financeAddDays(financeAddMonths(`${month}-01`, 1), -1);

/**
 * Capitalise a purchased asset. A car's purchase VAT is usually blocked, so
 * VAT recovery on a car needs a review note saying why this one qualifies;
 * blocked VAT is part of the asset's cost, never a separate expense and never
 * recovered by default (FLEET-04).
 */
export function capitalise(ctx: EngineContext, input: Record<string, unknown>): FixedAsset {
  guard(ctx, 'C');
  personOnly(ctx, 'Capitalising an asset');
  const netMinor = minor(input.netMinor, 'netMinor', { positive: true });
  const vatMinor = minor(input.vatMinor ?? 0, 'vatMinor');
  requireFunction(ctx, 'CONTROLLER', 'Capitalising an asset', netMinor + vatMinor);
  const category = oneOf(input.category, 'category', Object.keys(ASSET_CATEGORIES) as AssetCategory[]);
  let vehicle: Vehicle | undefined;
  if (input.vehicleId) {
    vehicle = vehicleOf(ctx, String(input.vehicleId));
    if (!vehicle) throw new DomainError('FIELD_INVALID', 'Not a vehicle on the fleet register', 422, [{ field: 'vehicleId', message: 'On the fleet register' }]);
    if (states<FixedAsset>(ctx, ASSET).some((asset) => asset.vehicleId === vehicle!.id && asset.status === 'ACTIVE')) throw new DomainError('FIN_ASSET_EXISTS', `${vehicle.registration} is already capitalised.`, 409);
  }
  const recover = input.vatRecoverable === true;
  const vatReviewNote = optionalText(input.vatReviewNote, 'vatReviewNote', 1000) ?? null;
  if (recover && vehicle?.category === 'CAR' && (!vatReviewNote || vatReviewNote.length < 20)) {
    throw new DomainError('FIN_CAR_VAT_BLOCKED', 'VAT on buying a car is blocked unless the car qualifies (for example, never available for private use). Say why this one qualifies, or capitalise the VAT as cost.', 422, [{ field: 'vatReviewNote', message: 'Why the VAT is recoverable' }]);
  }
  const lifeMonths = Number(input.lifeMonths);
  const residualMinor = minor(input.residualMinor ?? 0, 'residualMinor');
  const inServiceDate = isoDate(input.inServiceDate, 'inServiceDate');
  const costMinor = netMinor + (recover ? 0 : vatMinor);
  straightLineSchedule({ costMinor, residualMinor, lifeMonths, inServiceDate });
  const projectId = input.projectId ? tenantProject(ctx, input.projectId).projectId : null;
  const funding = oneOf(input.funding ?? 'BANK', 'funding', ['BANK', 'SUPPLIER_INVOICE'] as const);
  const supplierReference = text(input.supplierReference, 'supplierReference', 2, 120);
  const id = `FA-${String(states<FixedAsset>(ctx, ASSET).length + 1).padStart(5, '0')}`;
  const sub = { type: ASSET, id };
  const costAccount = ASSET_CATEGORIES[category];
  const lines: LineInput[] = [
    { account: costAccount, debitMinor: costMinor, subledger: sub, description: `${String(input.description ?? '').slice(0, 120)}${recover || vatMinor === 0 ? '' : ' (incl. irrecoverable VAT)'}` },
    ...(recover && vatMinor > 0 ? [{ account: '1140', debitMinor: vatMinor, subledger: sub, description: 'VAT input', taxCode: 'STANDARD' }] : []),
    funding === 'BANK' ? { account: '1000', creditMinor: netMinor + vatMinor, description: supplierReference } : { account: '2000', creditMinor: netMinor + vatMinor, subledger: sub, description: supplierReference },
  ];
  const journal = postSource(ctx, { source: { type: ASSET, id, revision: 1, eventKind: 'CAPITALISED', profile: 'fixed-asset-v1' }, accountingDate: inServiceDate, narrative: `Capitalised ${id} — ${text(input.description, 'description', 3, 200)}`, lines });
  const asset: FixedAsset = {
    id,
    description: text(input.description, 'description', 3, 200),
    category,
    vehicleId: vehicle?.id ?? null,
    costAccount,
    netMinor,
    recoverableVatMinor: recover ? vatMinor : 0,
    irrecoverableVatMinor: recover ? 0 : vatMinor,
    costMinor,
    vatReviewNote,
    inServiceDate,
    lifeMonths,
    residualMinor,
    projectId,
    funding,
    supplierReference,
    status: 'ACTIVE',
    capitalisedJournalId: journal.id,
    depreciated: [],
    disposal: null,
    recordedBy: ctx.auth.actorId,
    recordedAt: nowIso(),
  };
  write(ctx, { eventType: 'FINANCE_ASSET_CAPITALISED', entity: entityOf(ctx, ASSET, id), nextState: asset, reason: asset.description });
  return asset;
}

/**
 * Post a month's depreciation for every active asset that has a charge that
 * month and has not had it yet. Deterministic, rounded to the penny with the
 * residual in the last month, and once per asset per month.
 */
export function depreciateMonth(ctx: EngineContext, input: { month: string }): Array<{ assetId: string; chargeMinor: number; journalId: string }> {
  guard(ctx, 'A');
  personOnly(ctx, 'Posting depreciation');
  requireFunction(ctx, 'CONTROLLER', 'Posting depreciation');
  const month = String(input.month ?? '');
  if (!/^\d{4}-\d{2}$/.test(month)) throw new DomainError('FIELD_INVALID', 'month: YYYY-MM', 422, [{ field: 'month', message: 'YYYY-MM' }]);
  const posted: Array<{ assetId: string; chargeMinor: number; journalId: string }> = [];
  for (const asset of states<FixedAsset>(ctx, ASSET).filter((entry) => entry.status === 'ACTIVE')) {
    if (asset.depreciated.some((entry) => entry.period === month)) continue;
    const row = straightLineSchedule({ costMinor: asset.costMinor, residualMinor: asset.residualMinor, lifeMonths: asset.lifeMonths, inServiceDate: asset.inServiceDate }).find((entry) => entry.period === month);
    if (!row || row.chargeMinor === 0) continue;
    const behind = straightLineSchedule({ costMinor: asset.costMinor, residualMinor: asset.residualMinor, lifeMonths: asset.lifeMonths, inServiceDate: asset.inServiceDate }).filter((entry) => entry.period < month && !asset.depreciated.some((done) => done.period === entry.period));
    if (behind.length > 0) throw new DomainError('FIN_DEPRECIATION_BEHIND', `${asset.id} has not been depreciated for ${behind.map((entry) => entry.period).join(', ')}. Post the months in order.`, 409);
    const journal = postSource(ctx, {
      source: { type: ASSET, id: asset.id, revision: 1, eventKind: `DEPRECIATION:${month}`, profile: 'straight-line-v1' },
      accountingDate: lastDay(month),
      narrative: `Depreciation ${month} — ${asset.id} ${asset.description}`.slice(0, 300),
      lines: [
        { account: asset.projectId ? '5080' : '6110', debitMinor: row.chargeMinor, ...(asset.projectId ? { projectId: asset.projectId } : {}), ...(asset.vehicleId ? { costCode: `VEH:${asset.vehicleId}` } : {}), description: asset.id },
        { account: '1390', creditMinor: row.chargeMinor, subledger: { type: ASSET, id: asset.id }, description: asset.id },
      ],
    });
    const { version: _version, ...rest } = asset;
    write(ctx, { eventType: 'FINANCE_ASSET_DEPRECIATED', entity: entityOf(ctx, ASSET, asset.id), nextState: { ...rest, depreciated: [...rest.depreciated, { period: month, chargeMinor: row.chargeMinor, journalId: journal.id }] } });
    posted.push({ assetId: asset.id, chargeMinor: row.chargeMinor, journalId: journal.id });
  }
  return posted;
}

/**
 * Dispose of an asset: its cost and accumulated depreciation come off, the
 * proceeds come in, and the difference is the gain or loss (FLEET-10). Every
 * month's depreciation up to the disposal is posted first. The tax side — a
 * balancing allowance or charge — goes to the tax workpaper, not here.
 */
export function dispose(ctx: EngineContext, id: string, input: { disposalDate: string; proceedsNetMinor: number; outputVatMinor?: number; reference: string }): FixedAsset {
  guard(ctx, 'A');
  personOnly(ctx, 'Disposing of an asset');
  requireFunction(ctx, 'CONTROLLER', 'Disposing of an asset');
  const asset = assetOf(ctx, id);
  if (asset.status !== 'ACTIVE') throw new DomainError('FIN_ASSET_STATE', 'This asset is already disposed of.', 409);
  const disposalDate = isoDate(input.disposalDate, 'disposalDate');
  if (disposalDate < asset.inServiceDate) throw new DomainError('FIELD_INVALID', 'An asset is disposed of after it came into service', 422, [{ field: 'disposalDate', message: `On or after ${asset.inServiceDate}` }]);
  const month = disposalDate.slice(0, 7);
  const owing = straightLineSchedule({ costMinor: asset.costMinor, residualMinor: asset.residualMinor, lifeMonths: asset.lifeMonths, inServiceDate: asset.inServiceDate }).filter((entry) => entry.period < month && entry.chargeMinor > 0 && !asset.depreciated.some((done) => done.period === entry.period));
  if (owing.length > 0) throw new DomainError('FIN_DEPRECIATION_BEHIND', `Post depreciation for ${owing.map((entry) => entry.period).join(', ')} before disposing of ${asset.id}.`, 409);
  const proceeds = minor(input.proceedsNetMinor, 'proceedsNetMinor');
  const outputVat = minor(input.outputVatMinor ?? 0, 'outputVatMinor');
  const reference = text(input.reference, 'reference', 3, 120);
  const sub = { type: ASSET, id };
  const cost = subledgerBalance(ctx, sub, asset.costAccount);
  const accumulated = -subledgerBalance(ctx, sub, '1390');
  const gain = proceeds - (cost - accumulated);
  const lines: LineInput[] = [
    ...(accumulated > 0 ? [{ account: '1390', debitMinor: accumulated, subledger: sub, description: 'Accumulated depreciation removed' }] : []),
    ...(proceeds + outputVat > 0 ? [{ account: '1000', debitMinor: proceeds + outputVat, description: reference }] : []),
    { account: asset.costAccount, creditMinor: cost, subledger: sub, description: 'Cost removed' },
    ...(outputVat > 0 ? [{ account: '2200', creditMinor: outputVat, subledger: sub, description: 'VAT on the sale', taxCode: 'STANDARD' }] : []),
    ...(gain > 0 ? [{ account: '7020', creditMinor: gain, description: 'Gain on disposal' }] : gain < 0 ? [{ account: '7020', debitMinor: -gain, description: 'Loss on disposal' }] : []),
  ];
  const journal = postSource(ctx, { source: { type: ASSET, id, revision: 1, eventKind: 'DISPOSED', profile: 'fixed-asset-v1' }, accountingDate: disposalDate, narrative: `Disposal of ${id} — ${asset.description}`.slice(0, 300), lines });
  const { version: _version, ...rest } = asset;
  const next: FixedAsset = { ...rest, status: 'DISPOSED', disposal: { date: disposalDate, proceedsNetMinor: proceeds, outputVatMinor: outputVat, costRemovedMinor: cost, accumulatedRemovedMinor: accumulated, gainMinor: gain, journalId: journal.id, taxAdjustment: 'ROUTED_TO_TAX_WORKPAPER' } };
  write(ctx, { eventType: 'FINANCE_ASSET_DISPOSED', entity: entityOf(ctx, ASSET, id), nextState: next, reason: reference });
  if (asset.vehicleId) {
    const vehicle = vehicleOf(ctx, asset.vehicleId);
    if (vehicle && vehicle.status === 'ACTIVE') {
      const { version: _v, ...vehicleRest } = vehicle;
      write(ctx, { eventType: 'FINANCE_VEHICLE_UPDATED', entity: entityOf(ctx, VEHICLE, vehicle.id), nextState: { ...vehicleRest, status: 'DISPOSED', disposedOn: disposalDate }, reason: `Disposed with ${id}` });
    }
  }
  return next;
}

// ------------------------------------------------------------------- leases

export type Lease = {
  id: string;
  description: string;
  vehicleId: string | null;
  lessor: string;
  startDate: string;
  termMonths: number;
  monthlyPaymentMinor: number;
  annualRateBp: number;
  rateSource: string;
  paymentInAdvance: boolean;
  projectId: string | null;
  initialLiabilityMinor: number;
  schedule: ReturnType<typeof leaseSchedule>['rows'];
  posted: Array<{ month: number; journalId: string }>;
  recognitionJournalId: string;
  status: 'ACTIVE' | 'ENDED';
  recordedBy: string;
  recordedAt: string;
};

export function leases(ctx: EngineContext): Array<Lease & { version: number; liabilityMinor: number; rouMinor: number }> {
  return states<Lease>(ctx, LEASE).map((lease) => ({ ...lease, liabilityMinor: -subledgerBalance(ctx, { type: LEASE, id: lease.id }, '2310'), rouMinor: subledgerBalance(ctx, { type: LEASE, id: lease.id }, '1320') }));
}

export function leaseOnBalanceSheet(ctx: EngineContext, vehicleId: string): boolean {
  return states<Lease>(ctx, LEASE).some((lease) => lease.vehicleId === vehicleId && lease.status === 'ACTIVE');
}

/**
 * Bring a lease onto the balance sheet at the present value of its payments
 * (Dr right-of-use asset, Cr lease liability). Short-term and low-value leases
 * the framework exempts are not recognised: their rentals are vehicle costs.
 */
export function recogniseLease(ctx: EngineContext, input: Record<string, unknown>): Lease {
  guard(ctx, 'C');
  personOnly(ctx, 'Recognising a lease');
  requireFunction(ctx, 'CONTROLLER', 'Recognising a lease');
  const monthlyPaymentMinor = minor(input.monthlyPaymentMinor, 'monthlyPaymentMinor', { positive: true });
  const termMonths = Number(input.termMonths);
  if (!Number.isInteger(termMonths) || termMonths < 1 || termMonths > 600) throw new DomainError('FIELD_INVALID', 'termMonths: 1 to 600 months', 422, [{ field: 'termMonths', message: 'Months' }]);
  const annualRateBp = Number(input.annualRateBp);
  if (!Number.isInteger(annualRateBp) || annualRateBp < 0 || annualRateBp > 5000) throw new DomainError('FIELD_INVALID', 'annualRateBp: the discount rate in basis points', 422, [{ field: 'annualRateBp', message: 'Basis points' }]);
  const vehicleId = input.vehicleId ? String(input.vehicleId) : null;
  if (vehicleId && !vehicleOf(ctx, vehicleId)) throw new DomainError('FIELD_INVALID', 'Not a vehicle on the fleet register', 422, [{ field: 'vehicleId', message: 'On the fleet register' }]);
  if (vehicleId && leaseOnBalanceSheet(ctx, vehicleId)) throw new DomainError('FIN_LEASE_EXISTS', 'That vehicle’s lease is already recognised.', 409);
  const paymentInAdvance = input.paymentInAdvance === true;
  const { initialLiabilityMinor, rows } = leaseSchedule({ monthlyPaymentMinor, termMonths, annualRateBp, paymentInAdvance });
  const id = `LSE-${String(states<Lease>(ctx, LEASE).length + 1).padStart(4, '0')}`;
  const startDate = isoDate(input.startDate, 'startDate');
  const description = text(input.description, 'description', 3, 200);
  const sub = { type: LEASE, id };
  const journal = postSource(ctx, {
    source: { type: LEASE, id, revision: 1, eventKind: 'RECOGNISED', profile: 'lease-v1' },
    accountingDate: startDate,
    narrative: `Lease ${id} recognised — ${description}`.slice(0, 300),
    lines: [
      { account: '1320', debitMinor: initialLiabilityMinor, subledger: sub, description: 'Right-of-use asset' },
      { account: '2310', creditMinor: initialLiabilityMinor, subledger: sub, description: 'Lease liability' },
    ],
  });
  const lease: Lease = {
    id,
    description,
    vehicleId,
    lessor: text(input.lessor, 'lessor', 2, 200),
    startDate,
    termMonths,
    monthlyPaymentMinor,
    annualRateBp,
    rateSource: text(input.rateSource, 'rateSource', 5, 300),
    paymentInAdvance,
    projectId: input.projectId ? tenantProject(ctx, input.projectId).projectId : null,
    initialLiabilityMinor,
    schedule: rows,
    posted: [],
    recognitionJournalId: journal.id,
    status: 'ACTIVE',
    recordedBy: ctx.auth.actorId,
    recordedAt: nowIso(),
  };
  write(ctx, { eventType: 'FINANCE_LEASE_RECOGNISED', entity: entityOf(ctx, LEASE, id), nextState: lease, reason: description });
  return lease;
}

/**
 * One month of a lease: the payment splits into interest (a finance cost) and
 * principal (which reduces the liability, and is never an expense), and the
 * right-of-use asset is depreciated. Months post in order and once each.
 */
export function postLeaseMonth(ctx: EngineContext, id: string, input: { paidOn: string; bankReference: string }): Lease {
  guard(ctx, 'A');
  personOnly(ctx, 'Posting a lease month');
  requireFunction(ctx, 'CONTROLLER', 'Posting a lease month');
  const lease = stateOf<Lease>(ctx, LEASE, id);
  if (!lease) throw new NotFoundError('No such lease');
  if (lease.status !== 'ACTIVE') throw new DomainError('FIN_LEASE_STATE', 'This lease has ended.', 409);
  const month = lease.posted.length + 1;
  const row = lease.schedule[month - 1];
  if (!row) throw new DomainError('FIN_LEASE_STATE', 'Every month of this lease is posted.', 409);
  const sub = { type: LEASE, id };
  const reference = text(input.bankReference, 'bankReference', 3, 120);
  const costCode = lease.vehicleId ? `VEH:${lease.vehicleId}` : undefined;
  const lines: LineInput[] = [
    ...(row.principalMinor > 0 ? [{ account: '2310', debitMinor: row.principalMinor, subledger: sub, description: `Month ${month} principal` }] : []),
    ...(row.interestMinor > 0 ? [{ account: '7000', debitMinor: row.interestMinor, ...(costCode ? { costCode } : {}), description: `Month ${month} interest` }] : []),
    { account: '1000', creditMinor: row.paymentMinor, description: reference },
    ...(row.rouDepreciationMinor > 0
      ? [
          { account: lease.projectId ? '5080' : '6110', debitMinor: row.rouDepreciationMinor, ...(lease.projectId ? { projectId: lease.projectId } : {}), ...(costCode ? { costCode } : {}), description: `Month ${month} right-of-use depreciation` },
          { account: '1320', creditMinor: row.rouDepreciationMinor, subledger: sub, description: `Month ${month} right-of-use depreciation` },
        ]
      : []),
  ];
  const journal = postSource(ctx, { source: { type: LEASE, id, revision: 1, eventKind: `MONTH:${month}`, profile: 'lease-v1' }, accountingDate: isoDate(input.paidOn, 'paidOn'), narrative: `Lease ${id} month ${month} — ${reference}`, lines });
  const { version: _version, ...rest } = lease;
  const next: Lease = { ...rest, posted: [...rest.posted, { month, journalId: journal.id }], status: month === lease.termMonths ? 'ENDED' : 'ACTIVE' };
  write(ctx, { eventType: 'FINANCE_LEASE_MONTH_POSTED', entity: entityOf(ctx, LEASE, id), nextState: next });
  return next;
}

export function assetRegister(ctx: EngineContext) {
  guardRead(ctx);
  return { assets: fixedAssets(ctx), leases: leases(ctx) };
}
