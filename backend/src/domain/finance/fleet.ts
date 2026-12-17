import { DomainError, NotFoundError } from '../../core/errors.ts';
import { write, type EngineContext } from '../../engines/context.ts';
import { isoDate, minor, oneOf, optionalText, tenantProject, text } from '../commercialrisk/common.ts';
import { mask, seal } from '../purchasing/treasury.ts';
import { allocate, financeAddDays, financeAddMonths, milesToHundredths, ukTaxYear } from './calc.ts';
import { entityOf, guard, guardExpenses, guardRead, hashOf, holds, independent, nowIso, personOnly, requireFunction, stateOf, states, type FinanceFunction } from './common.ts';
import { postSource, postedLines, type LineInput } from './ledger.ts';
import { VAT_RATE_BP, type VatCode } from './rules.ts';

/**
 * Company vehicles and plant (specification §7): the register, who has which
 * vehicle when, what each vehicle costs, how its cost is shared across the
 * projects that used it, and the benefit-in-kind workpaper payroll needs.
 *
 * Company cars are not employees' own cars. A company-car trip is priced at an
 * advisory fuel rate (`mileage.ts`), never the own-car rate, and a person who
 * holds a company car and claims own-car mileage is held for review (FIN-022).
 *
 * The register, the costs and the benefit workpaper are restricted: a vehicle
 * dashboard shows who drives what and what they pay for private use, so it is
 * read by the fleet, finance and payroll functions only (FLEET-08).
 */

export const VEHICLE = 'FinanceVehicle';
export const ASSIGNMENT = 'FinanceVehicleAssignment';
export const VEHICLE_COST = 'FinanceVehicleCost';
export const JOURNEY = 'FinanceVehicleJourney';
export const PLANT_USAGE = 'FinancePlantUsage';
export const BENEFIT_RULE = 'FinanceBenefitRule';
export const BENEFIT_EXPORT = 'FinanceBenefitExport';

const FLEET_READERS: FinanceFunction[] = ['FLEET_MANAGER', 'CONTROLLER', 'DIRECTOR', 'PAYROLL', 'ACCOUNTANT', 'AUDITOR'];
const BENEFIT_READERS: FinanceFunction[] = ['PAYROLL', 'ACCOUNTANT', 'AUDITOR'];

export function guardFleetRead(ctx: EngineContext): void {
  guardRead(ctx);
  requireFunction(ctx, FLEET_READERS, 'The fleet register');
}

export const VEHICLE_CATEGORIES = ['CAR', 'VAN', 'PLANT', 'OTHER'] as const;
export const ACQUISITIONS = ['PURCHASE', 'HIRE_PURCHASE', 'CONTRACT_HIRE', 'LEASE', 'SHORT_TERM_RENTAL'] as const;
export const VEHICLE_FUELS = ['PETROL', 'DIESEL', 'LPG', 'ELECTRIC', 'HYBRID', 'PHEV', 'NONE'] as const;
export const FUEL_FUNDING = ['EMPLOYEE_PAID', 'FUEL_CARD', 'NONE'] as const;
export const EXEMPTIONS = ['POOL_CAR', 'VAN_RESTRICTED_PRIVATE_USE'] as const;

export type Vehicle = {
  id: string;
  registration: string;
  vinMasked: string | null;
  sealedVin: string | null;
  category: (typeof VEHICLE_CATEGORIES)[number];
  makeModel: string;
  acquisition: (typeof ACQUISITIONS)[number];
  fuel: (typeof VEHICLE_FUELS)[number];
  engineCc: number | null;
  co2GPerKm: number | null;
  co2Source: string | null;
  listPriceMinor: number | null;
  optionsMinor: number;
  firstRegistered: string | null;
  deliveredOn: string;
  disposedOn: string | null;
  fuelFunding: (typeof FUEL_FUNDING)[number];
  motDue: string | null;
  insuranceDue: string | null;
  serviceDue: string | null;
  odometerMiles: number | null;
  /** A claimed pool-car or restricted-van exemption, which counts only once reviewed. */
  exemption: { kind: (typeof EXEMPTIONS)[number]; evidence: string; claimedBy: string; reviewedBy?: string; reviewedAt?: string; reviewNote?: string } | null;
  status: 'ACTIVE' | 'DISPOSED';
  recordedBy: string;
  recordedAt: string;
};

export type VehicleView = Omit<Vehicle, 'sealedVin'>;
const view = (vehicle: Vehicle & { version?: number }): VehicleView & { version?: number } => {
  const { sealedVin: _sealed, ...rest } = vehicle;
  return rest;
};

export function vehicles(ctx: EngineContext): Array<Vehicle & { version: number }> {
  return states<Vehicle>(ctx, VEHICLE).sort((a, b) => a.id.localeCompare(b.id));
}

export function vehicleOf(ctx: EngineContext, id: string): (Vehicle & { version: number }) | undefined {
  return stateOf<Vehicle>(ctx, VEHICLE, id);
}

function requireVehicle(ctx: EngineContext, id: string): Vehicle & { version: number } {
  const vehicle = vehicleOf(ctx, id);
  if (!vehicle) throw new NotFoundError('No such vehicle in this company’s fleet');
  return vehicle;
}

const optionalDate = (value: unknown, field: string): string | null => (value === undefined || value === null || value === '' ? null : isoDate(value, field));
const optionalWhole = (value: unknown, field: string, max: number): number | null => {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > max) throw new DomainError('FIELD_INVALID', `${field}: a whole number from 0 to ${max}`, 422, [{ field, message: 'Whole number' }]);
  return n;
};

export function registerVehicle(ctx: EngineContext, input: Record<string, unknown>): VehicleView {
  guard(ctx, 'C');
  personOnly(ctx, 'Registering a vehicle');
  requireFunction(ctx, 'FLEET_MANAGER', 'Registering a vehicle');
  const registration = text(input.registration, 'registration', 2, 12).toUpperCase().replace(/\s+/g, ' ');
  if (vehicles(ctx).some((vehicle) => vehicle.registration === registration && vehicle.status === 'ACTIVE')) {
    throw new DomainError('FIN_VEHICLE_EXISTS', `${registration} is already on the fleet register.`, 409);
  }
  const vin = optionalText(input.vin, 'vin', 17);
  const category = oneOf(input.category, 'category', VEHICLE_CATEGORIES);
  const fuel = oneOf(input.fuel ?? (category === 'PLANT' ? 'DIESEL' : undefined), 'fuel', VEHICLE_FUELS);
  const id = `VEH-${String(vehicles(ctx).length + 1).padStart(4, '0')}`;
  const vehicle: Vehicle = {
    id,
    registration,
    vinMasked: vin ? mask(vin) : null,
    sealedVin: vin ? seal(ctx.tenantId, vin) : null,
    category,
    makeModel: text(input.makeModel, 'makeModel', 2, 120),
    acquisition: oneOf(input.acquisition, 'acquisition', ACQUISITIONS),
    fuel,
    engineCc: optionalWhole(input.engineCc, 'engineCc', 20_000),
    co2GPerKm: optionalWhole(input.co2GPerKm, 'co2GPerKm', 1000),
    co2Source: optionalText(input.co2Source, 'co2Source', 200) ?? null,
    listPriceMinor: input.listPriceMinor === undefined || input.listPriceMinor === null ? null : minor(input.listPriceMinor, 'listPriceMinor'),
    optionsMinor: input.optionsMinor === undefined ? 0 : minor(input.optionsMinor, 'optionsMinor'),
    firstRegistered: optionalDate(input.firstRegistered, 'firstRegistered'),
    deliveredOn: isoDate(input.deliveredOn, 'deliveredOn'),
    disposedOn: null,
    fuelFunding: oneOf(input.fuelFunding ?? 'NONE', 'fuelFunding', FUEL_FUNDING),
    motDue: optionalDate(input.motDue, 'motDue'),
    insuranceDue: optionalDate(input.insuranceDue, 'insuranceDue'),
    serviceDue: optionalDate(input.serviceDue, 'serviceDue'),
    odometerMiles: optionalWhole(input.odometerMiles, 'odometerMiles', 2_000_000),
    exemption: null,
    status: 'ACTIVE',
    recordedBy: ctx.auth.actorId,
    recordedAt: nowIso(),
  };
  if (vehicle.co2GPerKm !== null && !vehicle.co2Source) throw new DomainError('FIELD_INVALID', 'Say where the CO2 figure comes from (the V5C or the manufacturer’s certificate)', 422, [{ field: 'co2Source', message: 'Source of the CO2 figure' }]);
  write(ctx, { eventType: 'FINANCE_VEHICLE_REGISTERED', entity: entityOf(ctx, VEHICLE, id), nextState: vehicle, reason: `${registration} ${vehicle.makeModel}` });
  return view(vehicle);
}

/** Dates, odometer and fuel funding change; identity does not. */
export function updateVehicle(ctx: EngineContext, id: string, input: Record<string, unknown>): VehicleView {
  guard(ctx, 'U');
  requireFunction(ctx, 'FLEET_MANAGER', 'Updating a vehicle');
  const current = requireVehicle(ctx, id);
  if (current.status !== 'ACTIVE') throw new DomainError('FIN_VEHICLE_DISPOSED', 'A disposed vehicle is not updated.', 409);
  const { version: _version, ...rest } = current;
  const next: Vehicle = { ...rest };
  if ('motDue' in input) next.motDue = optionalDate(input.motDue, 'motDue');
  if ('insuranceDue' in input) next.insuranceDue = optionalDate(input.insuranceDue, 'insuranceDue');
  if ('serviceDue' in input) next.serviceDue = optionalDate(input.serviceDue, 'serviceDue');
  if ('fuelFunding' in input) next.fuelFunding = oneOf(input.fuelFunding, 'fuelFunding', FUEL_FUNDING);
  if ('odometerMiles' in input) {
    const odometer = optionalWhole(input.odometerMiles, 'odometerMiles', 2_000_000);
    if (odometer !== null && current.odometerMiles !== null && odometer < current.odometerMiles) {
      throw new DomainError('FIELD_INVALID', 'An odometer reading never goes down', 422, [{ field: 'odometerMiles', message: 'At least the last reading' }]);
    }
    next.odometerMiles = odometer;
  }
  if ('co2GPerKm' in input) {
    next.co2GPerKm = optionalWhole(input.co2GPerKm, 'co2GPerKm', 1000);
    next.co2Source = text(input.co2Source, 'co2Source', 3, 200);
  }
  if ('listPriceMinor' in input) next.listPriceMinor = minor(input.listPriceMinor, 'listPriceMinor');
  if ('optionsMinor' in input) next.optionsMinor = minor(input.optionsMinor, 'optionsMinor');
  write(ctx, { eventType: 'FINANCE_VEHICLE_UPDATED', entity: entityOf(ctx, VEHICLE, id), nextState: next });
  return view(next);
}

/** Claiming a pool-car or restricted-van exemption: it counts only once reviewed. */
export function claimExemption(ctx: EngineContext, id: string, input: { kind: string; evidence: string }): VehicleView {
  guard(ctx, 'U');
  requireFunction(ctx, 'FLEET_MANAGER', 'Claiming a benefit exemption');
  const current = requireVehicle(ctx, id);
  const { version: _version, ...rest } = current;
  const next: Vehicle = { ...rest, exemption: { kind: oneOf(input.kind, 'kind', EXEMPTIONS), evidence: text(input.evidence, 'evidence', 20, 2000), claimedBy: ctx.auth.actorId } };
  write(ctx, { eventType: 'FINANCE_VEHICLE_EXEMPTION_CLAIMED', entity: entityOf(ctx, VEHICLE, id), nextState: next, reason: next.exemption!.evidence });
  return view(next);
}

/** Payroll or the accountant reviews the exemption: never the person who claimed it. */
export function reviewExemption(ctx: EngineContext, id: string, input: { accept: boolean; note: string }): VehicleView {
  guard(ctx, 'A');
  personOnly(ctx, 'Reviewing a benefit exemption');
  requireFunction(ctx, ['PAYROLL', 'ACCOUNTANT'], 'Reviewing a benefit exemption');
  const current = requireVehicle(ctx, id);
  if (!current.exemption || current.exemption.reviewedBy) throw new DomainError('FIN_NO_EXEMPTION_PENDING', 'No exemption claim waits for review on this vehicle.', 409);
  independent(ctx, current.exemption.claimedBy, 'Reviewing a benefit exemption');
  const note = text(input.note, 'note', 10, 2000);
  const { version: _version, ...rest } = current;
  const next: Vehicle = input.accept
    ? { ...rest, exemption: { ...current.exemption, reviewedBy: ctx.auth.actorId, reviewedAt: nowIso(), reviewNote: note } }
    : { ...rest, exemption: null };
  write(ctx, { eventType: 'FINANCE_VEHICLE_EXEMPTION_REVIEWED', entity: entityOf(ctx, VEHICLE, id), nextState: next, reason: note });
  return view(next);
}

// --------------------------------------------------------------- assignments

export type Assignment = {
  id: string;
  vehicleId: string;
  /** The driver; null for a pool vehicle's project assignment. */
  userId: string | null;
  projectId: string | null;
  from: string;
  to: string | null;
  privateUse: boolean;
  /** The employer pays for fuel used privately (a car fuel benefit, unless repaid in full). */
  employerPaysPrivateFuel: boolean;
  /** What the employee pays a year for private use, as a condition of it. */
  employeeContributionMinorPerYear: number;
  /** A capital contribution the employee made to the car. */
  capitalContributionMinor: number;
  handoverOdometer: number | null;
  reason: string;
  recordedBy: string;
  recordedAt: string;
  endedBy?: string;
  endReason?: string;
};

export function assignments(ctx: EngineContext): Array<Assignment & { version: number }> {
  return states<Assignment>(ctx, ASSIGNMENT).sort((a, b) => a.from.localeCompare(b.from));
}

const overlaps = (a: { from: string; to: string | null }, b: { from: string; to: string | null }) => a.from <= (b.to ?? '9999-12-31') && b.from <= (a.to ?? '9999-12-31');

/** The company car a person holds on a date, if any. */
export function companyCarOn(ctx: EngineContext, userId: string, date: string): { vehicle: Vehicle; assignment: Assignment } | undefined {
  for (const assignment of assignments(ctx)) {
    if (assignment.userId !== userId || !overlaps(assignment, { from: date, to: date })) continue;
    const vehicle = vehicleOf(ctx, assignment.vehicleId);
    if (vehicle && vehicle.category === 'CAR') return { vehicle, assignment };
  }
  return undefined;
}

/** The vehicles a person is assigned, for their own claims screen. */
export function myVehicles(ctx: EngineContext): Array<{ assignment: Assignment; vehicle: Pick<Vehicle, 'id' | 'registration' | 'makeModel' | 'category' | 'fuel' | 'engineCc' | 'fuelFunding'> }> {
  guardExpenses(ctx, 'R');
  return assignments(ctx)
    .filter((assignment) => assignment.userId === ctx.auth.actorId)
    .flatMap((assignment) => {
      const vehicle = vehicleOf(ctx, assignment.vehicleId);
      return vehicle ? [{ assignment, vehicle: { id: vehicle.id, registration: vehicle.registration, makeModel: vehicle.makeModel, category: vehicle.category, fuel: vehicle.fuel, engineCc: vehicle.engineCc, fuelFunding: vehicle.fuelFunding } }] : [];
    });
}

export function assign(ctx: EngineContext, vehicleId: string, input: Record<string, unknown>, people: ReadonlyArray<{ id: string }>): Assignment {
  guard(ctx, 'U');
  personOnly(ctx, 'Assigning a vehicle');
  requireFunction(ctx, 'FLEET_MANAGER', 'Assigning a vehicle');
  const vehicle = requireVehicle(ctx, vehicleId);
  if (vehicle.status !== 'ACTIVE') throw new DomainError('FIN_VEHICLE_DISPOSED', 'A disposed vehicle is not assigned.', 409);
  const userId = input.userId ? String(input.userId) : null;
  if (userId && !people.some((person) => person.id === userId)) throw new DomainError('FIELD_INVALID', 'Not a person in this company', 422, [{ field: 'userId', message: 'Not a person in this company' }]);
  const projectId = input.projectId ? tenantProject(ctx, input.projectId).projectId : null;
  if (!userId && !projectId) throw new DomainError('FIELD_INVALID', 'Assign the vehicle to a driver, a project, or both', 422, [{ field: 'userId', message: 'A driver or a project' }]);
  const from = isoDate(input.from, 'from');
  const to = optionalDate(input.to, 'to');
  if (to && to < from) throw new DomainError('FIELD_INVALID', 'An assignment cannot end before it starts', 422, [{ field: 'to', message: 'After from' }]);
  if (from < vehicle.deliveredOn) throw new DomainError('FIELD_INVALID', 'The vehicle had not been delivered then', 422, [{ field: 'from', message: `On or after ${vehicle.deliveredOn}` }]);
  if (userId) {
    const clash = assignments(ctx).find((other) => other.vehicleId === vehicleId && other.userId && other.userId !== userId && overlaps(other, { from, to }) && vehicle.exemption?.kind !== 'POOL_CAR');
    if (clash) throw new DomainError('FIN_ASSIGNMENT_CLASH', `${vehicle.registration} is assigned to somebody else over those dates (${clash.id}). End that assignment first; a shared vehicle is a reviewed pool car.`, 409);
    if (vehicle.category === 'CAR') {
      const second = assignments(ctx).find((other) => other.userId === userId && other.vehicleId !== vehicleId && overlaps(other, { from, to }) && vehicleOf(ctx, other.vehicleId)?.category === 'CAR');
      if (second) throw new DomainError('FIN_ASSIGNMENT_CLASH', `That person already holds a company car over those dates (${second.id}). End it first, or record the second car — two cars at once is a benefit payroll must see.`, 409);
    }
  }
  const privateUse = input.privateUse === true;
  const assignment: Assignment = {
    id: `ASG-${String(assignments(ctx).length + 1).padStart(5, '0')}`,
    vehicleId,
    userId,
    projectId,
    from,
    to,
    privateUse,
    employerPaysPrivateFuel: privateUse && input.employerPaysPrivateFuel === true,
    employeeContributionMinorPerYear: input.employeeContributionMinorPerYear === undefined ? 0 : minor(input.employeeContributionMinorPerYear, 'employeeContributionMinorPerYear'),
    capitalContributionMinor: input.capitalContributionMinor === undefined ? 0 : minor(input.capitalContributionMinor, 'capitalContributionMinor'),
    handoverOdometer: optionalWhole(input.handoverOdometer, 'handoverOdometer', 2_000_000),
    reason: text(input.reason, 'reason', 5, 500),
    recordedBy: ctx.auth.actorId,
    recordedAt: nowIso(),
  };
  write(ctx, { eventType: 'FINANCE_VEHICLE_ASSIGNED', entity: entityOf(ctx, ASSIGNMENT, assignment.id), nextState: assignment, reason: assignment.reason });
  return assignment;
}

export function endAssignment(ctx: EngineContext, id: string, input: { to: string; reason: string; handoverOdometer?: number }): Assignment {
  guard(ctx, 'U');
  requireFunction(ctx, 'FLEET_MANAGER', 'Ending an assignment');
  const current = stateOf<Assignment>(ctx, ASSIGNMENT, id);
  if (!current) throw new NotFoundError('No such assignment');
  const to = isoDate(input.to, 'to');
  if (to < current.from) throw new DomainError('FIELD_INVALID', 'An assignment cannot end before it starts', 422, [{ field: 'to', message: 'After from' }]);
  if (current.to !== null && current.to < to) throw new DomainError('FIELD_INVALID', 'An ended assignment is not extended; record a new one', 422, [{ field: 'to', message: `On or before ${current.to}` }]);
  const { version: _version, ...rest } = current;
  const next: Assignment = { ...rest, to, endedBy: ctx.auth.actorId, endReason: text(input.reason, 'reason', 5, 500), ...(input.handoverOdometer !== undefined ? { handoverOdometer: optionalWhole(input.handoverOdometer, 'handoverOdometer', 2_000_000) } : {}) };
  write(ctx, { eventType: 'FINANCE_VEHICLE_ASSIGNMENT_ENDED', entity: entityOf(ctx, ASSIGNMENT, id), nextState: next, reason: next.endReason });
  return next;
}

// ---------------------------------------------------------------- vehicle costs

export const COST_TYPES = ['FUEL', 'CHARGING', 'PARKING', 'TOLLS', 'ROAD_TAX', 'INSURANCE', 'MAINTENANCE', 'MOT', 'TYRES', 'REPAIR', 'BREAKDOWN', 'LEASE_RENTAL', 'EXCESS_MILEAGE', 'HIRE', 'OTHER'] as const;
export const COST_FUNDING = ['FUEL_CARD', 'BANK', 'PETTY_CASH', 'SUPPLIER_INVOICE', 'EMPLOYEE_CLAIM'] as const;
export const CHARGING_SOURCES = ['HOME', 'PUBLIC', 'DEPOT'] as const;

export type VehicleCost = {
  id: string;
  vehicleId: string;
  date: string;
  type: (typeof COST_TYPES)[number];
  funding: (typeof COST_FUNDING)[number];
  supplier: string;
  grossMinor: number;
  netMinor: number;
  taxMinor: number;
  litres: number | null;
  kwh: number | null;
  chargingSource: (typeof CHARGING_SOURCES)[number] | null;
  chargeSessionRef: string | null;
  odometerMiles: number | null;
  receiptHash: string | null;
  /** The supplier invoice or claim that carries this cost, where it is not posted here. */
  linkedTo: { type: string; id: string } | null;
  projectId: string | null;
  status: 'RECORDED' | 'POSTED' | 'LINKED' | 'DUPLICATE';
  /** The fuel-card or charging entry matched to an employee's receipt (FLEET-02). */
  conflicts: Array<{ claimId: string; lineId: string; resolution: 'DUPLICATE' | 'SEPARATE_PAYMENT' | null; note?: string; by?: string }>;
  journalId?: string;
  taxCode?: VatCode;
  recordedBy: string;
  recordedAt: string;
};

export function vehicleCosts(ctx: EngineContext): Array<VehicleCost & { version: number }> {
  return states<VehicleCost>(ctx, VEHICLE_COST).sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
}

const HASH = /^(sha256:)?[a-f0-9]{64}$/i;
export const normaliseHash = (value: unknown, field: string): string => {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!HASH.test(raw)) throw new DomainError('FIELD_INVALID', `${field}: the SHA-256 of the file`, 422, [{ field, message: 'SHA-256' }]);
  return raw.startsWith('sha256:') ? raw : `sha256:${raw}`;
};

export function recordVehicleCost(ctx: EngineContext, vehicleId: string, input: Record<string, unknown>): VehicleCost {
  guard(ctx, 'C');
  personOnly(ctx, 'Recording a vehicle cost');
  requireFunction(ctx, ['FLEET_MANAGER', 'CONTROLLER'], 'Recording a vehicle cost');
  const vehicle = requireVehicle(ctx, vehicleId);
  const grossMinor = minor(input.grossMinor, 'grossMinor', { positive: true });
  const taxMinor = minor(input.taxMinor ?? 0, 'taxMinor');
  const netMinor = input.netMinor === undefined ? grossMinor - taxMinor : minor(input.netMinor, 'netMinor');
  if (netMinor + taxMinor !== grossMinor) throw new DomainError('FIN_LINE_DOES_NOT_ADD_UP', 'Net plus VAT is the gross', 422, [{ field: 'netMinor', message: 'Net + VAT = gross' }]);
  const type = oneOf(input.type, 'type', COST_TYPES);
  const funding = oneOf(input.funding, 'funding', COST_FUNDING);
  const chargeSessionRef = optionalText(input.chargeSessionRef, 'chargeSessionRef', 120) ?? null;
  if (chargeSessionRef && chargeSessionUsed(ctx, chargeSessionRef)) {
    throw new DomainError('FIN_CHARGE_SESSION_DUPLICATE', `Charging session ${chargeSessionRef} is already recorded. One session is paid for once (FLEET-03).`, 409);
  }
  const receiptHash = input.receiptHash ? normaliseHash(input.receiptHash, 'receiptHash') : null;
  if (receiptHash && vehicleCosts(ctx).some((cost) => cost.receiptHash === receiptHash && cost.status !== 'DUPLICATE')) {
    throw new DomainError('FIN_DUPLICATE_RECEIPT', 'That receipt is already recorded against a vehicle.', 409);
  }
  const cost: VehicleCost = {
    id: `VC-${String(vehicleCosts(ctx).length + 1).padStart(6, '0')}`,
    vehicleId: vehicle.id,
    date: isoDate(input.date, 'date'),
    type,
    funding,
    supplier: text(input.supplier, 'supplier', 2, 200),
    grossMinor,
    netMinor,
    taxMinor,
    litres: input.litres === undefined || input.litres === null || input.litres === '' ? null : Number(input.litres),
    kwh: input.kwh === undefined || input.kwh === null || input.kwh === '' ? null : Number(input.kwh),
    chargingSource: type === 'CHARGING' ? oneOf(input.chargingSource, 'chargingSource', CHARGING_SOURCES) : null,
    chargeSessionRef,
    odometerMiles: optionalWhole(input.odometerMiles, 'odometerMiles', 2_000_000),
    receiptHash,
    linkedTo: null,
    projectId: input.projectId ? tenantProject(ctx, input.projectId).projectId : null,
    status: funding === 'SUPPLIER_INVOICE' || funding === 'EMPLOYEE_CLAIM' ? 'LINKED' : 'RECORDED',
    conflicts: [],
    recordedBy: ctx.auth.actorId,
    recordedAt: nowIso(),
  };
  if (cost.status === 'LINKED') {
    cost.linkedTo = { type: text(input.linkedType, 'linkedType', 2, 60), id: text(input.linkedId, 'linkedId', 1, 160) };
  }
  for (const [field, value] of [['litres', cost.litres], ['kwh', cost.kwh]] as const) {
    if (value !== null && (!Number.isFinite(value) || value < 0)) throw new DomainError('FIELD_INVALID', `${field}: a quantity, not negative`, 422, [{ field, message: 'Not negative' }]);
  }
  write(ctx, { eventType: 'FINANCE_VEHICLE_COST_RECORDED', entity: entityOf(ctx, VEHICLE_COST, cost.id), nextState: cost, reason: `${vehicle.registration} ${type.toLowerCase()} ${cost.supplier}` });
  return cost;
}

/** Whether a charging session is already paid for anywhere — a vehicle cost or a claim line. */
export function chargeSessionUsed(ctx: EngineContext, ref: string, exceptClaimId?: string): boolean {
  if (vehicleCosts(ctx).some((cost) => cost.chargeSessionRef === ref && cost.status !== 'DUPLICATE')) return true;
  return states<{ id: string; status: string; lines: Array<{ mileage?: { chargeSessionRefs?: string[] }; status?: string }> }>(ctx, 'FinanceExpenseClaim').some(
    (claim) =>
      claim.id !== exceptClaimId &&
      !['WITHDRAWN', 'REJECTED', 'REVERSED'].includes(claim.status) &&
      claim.lines.some((line) => line.status !== 'REJECTED' && (line.mileage?.chargeSessionRefs ?? []).includes(ref)),
  );
}

const DIRECT_ACCOUNT = (vehicle: Vehicle) => (vehicle.category === 'PLANT' ? '5030' : '5040');
const FUNDING_ACCOUNT: Record<'FUEL_CARD' | 'BANK' | 'PETTY_CASH', string> = { FUEL_CARD: '2070', BANK: '1000', PETTY_CASH: '1030' };
export const RECOVERABLE: ReadonlySet<VatCode> = new Set(['STANDARD', 'REDUCED']);

/**
 * Post a vehicle cost paid by fuel card, bank or petty cash. Finance decides the
 * VAT: fuel and car costs are not recovered in full by default (FLEET-04's
 * sibling rule, §7.2) — recovery needs the code and a valid VAT invoice.
 * A lease rental on a vehicle whose lease is on the balance sheet is refused:
 * the lease schedule carries that cost as depreciation and interest (FLEET-05).
 */
export function postVehicleCost(ctx: EngineContext, id: string, input: { taxCode: string; validVatInvoice?: boolean; accountingDate?: string }, leaseOnBalanceSheet: (vehicleId: string) => boolean): VehicleCost {
  guard(ctx, 'A');
  personOnly(ctx, 'Posting a vehicle cost');
  const current = stateOf<VehicleCost>(ctx, VEHICLE_COST, id);
  if (!current) throw new NotFoundError('No such vehicle cost');
  requireFunction(ctx, 'CONTROLLER', 'Posting a vehicle cost', current.grossMinor);
  if (current.status !== 'RECORDED') throw new DomainError('FIN_VEHICLE_COST_STATE', `This cost is ${current.status.toLowerCase()}; only a recorded cost paid by card, bank or cash posts here.`, 409);
  if (current.type === 'LEASE_RENTAL' && leaseOnBalanceSheet(current.vehicleId)) {
    throw new DomainError('FIN_LEASE_DOUBLE_COUNT', 'This vehicle’s lease is on the balance sheet. Its rentals are posted by the lease schedule — liability and interest — not again as a rental cost.', 409);
  }
  const unresolved = current.conflicts.filter((conflict) => conflict.resolution === null);
  if (unresolved.length > 0) throw new DomainError('FIN_CONFLICT_UNRESOLVED', 'This entry matches an employee’s receipt. Resolve the match first.', 409);
  const vehicle = requireVehicle(ctx, current.vehicleId);
  const taxCode = oneOf(input.taxCode, 'taxCode', ['STANDARD', 'REDUCED', 'ZERO', 'EXEMPT', 'OUTSIDE_SCOPE', 'NON_RECOVERABLE'] as const);
  const recover = RECOVERABLE.has(taxCode);
  if (recover && input.validVatInvoice !== true) throw new DomainError('FIN_VAT_EVIDENCE', 'VAT is recovered only on a valid VAT invoice. Without one, post it as non-recoverable.', 422, [{ field: 'taxCode', message: 'Needs a valid VAT invoice' }]);
  if (!recover && taxCode !== 'NON_RECOVERABLE' && current.taxMinor > 0) throw new DomainError('FIN_TAX_CODE_MISMATCH', `${taxCode.toLowerCase()} carries no VAT, but this cost shows VAT.`, 422, [{ field: 'taxCode', message: 'Shows VAT' }]);
  if (recover) checkVatAmount(current.netMinor, current.taxMinor, taxCode);
  const costAccount = current.projectId ? DIRECT_ACCOUNT(vehicle) : '6070';
  const costCode = `VEH:${vehicle.id}`;
  const lines: LineInput[] = [
    { account: costAccount, debitMinor: recover ? current.netMinor : current.grossMinor, costCode, ...(current.projectId ? { projectId: current.projectId } : {}), description: `${vehicle.registration} ${current.type.toLowerCase()}`, taxCode },
    ...(recover && current.taxMinor > 0 ? [{ account: '1140', debitMinor: current.taxMinor, subledger: { type: VEHICLE_COST, id }, description: 'VAT input', taxCode }] : []),
    { account: FUNDING_ACCOUNT[current.funding as 'FUEL_CARD' | 'BANK' | 'PETTY_CASH'], creditMinor: current.grossMinor, ...(current.funding === 'FUEL_CARD' ? { subledger: { type: VEHICLE_COST, id } } : {}), description: current.supplier },
  ];
  const journal = postSource(ctx, { source: { type: VEHICLE_COST, id, revision: 1, eventKind: 'POSTED', profile: 'vehicle-cost-v1' }, accountingDate: input.accountingDate ? isoDate(input.accountingDate, 'accountingDate') : current.date, narrative: `${vehicle.registration} ${current.type.toLowerCase()} — ${current.supplier}`, lines });
  const { version: _version, ...rest } = current;
  const next: VehicleCost = { ...rest, status: 'POSTED', journalId: journal.id, taxCode };
  write(ctx, { eventType: 'FINANCE_VEHICLE_COST_POSTED', entity: entityOf(ctx, VEHICLE_COST, id), nextState: next });
  return next;
}

/** A receipt's VAT is plausible for its code: within a penny of the rate on the net. */
export function checkVatAmount(netMinor: number, taxMinor: number, taxCode: VatCode): void {
  const rate = VAT_RATE_BP[taxCode];
  if (rate === null || rate === undefined) return;
  const expected = Math.floor((netMinor * rate) / 10_000 + 0.5);
  if (Math.abs(expected - taxMinor) > Math.max(1, Math.ceil(netMinor / 10_000))) {
    throw new DomainError('FIN_VAT_AMOUNT', `VAT of ${taxMinor}p on ${netMinor}p is not ${rate / 100}% (expected about ${expected}p). Check the receipt, or code it at the rate it shows.`, 422, [{ field: 'taxCode', message: 'VAT does not match the rate' }]);
  }
}

/** Record how a fuel-card entry matched to an employee receipt is resolved (FLEET-02). */
export function resolveConflict(ctx: EngineContext, id: string, input: { claimId: string; lineId: string; resolution: string; note: string }): VehicleCost {
  guard(ctx, 'A');
  personOnly(ctx, 'Resolving a fuel-card match');
  requireFunction(ctx, 'CONTROLLER', 'Resolving a fuel-card match');
  const current = stateOf<VehicleCost>(ctx, VEHICLE_COST, id);
  if (!current) throw new NotFoundError('No such vehicle cost');
  const resolution = oneOf(input.resolution, 'resolution', ['DUPLICATE', 'SEPARATE_PAYMENT'] as const);
  const note = text(input.note, 'note', 10, 1000);
  const found = current.conflicts.find((conflict) => conflict.claimId === input.claimId && conflict.lineId === input.lineId);
  if (!found) throw new DomainError('FIN_NO_CONFLICT', 'That claim line is not matched to this entry.', 409);
  const { version: _version, ...rest } = current;
  const next: VehicleCost = { ...rest, conflicts: rest.conflicts.map((conflict) => (conflict === found || (conflict.claimId === found.claimId && conflict.lineId === found.lineId) ? { ...conflict, resolution, note, by: ctx.auth.actorId } : conflict)) };
  write(ctx, { eventType: 'FINANCE_VEHICLE_COST_MATCHED', entity: entityOf(ctx, VEHICLE_COST, id), nextState: next, reason: note });
  return next;
}

/** Mark a claim line as matching a fuel-card entry; called by the claim when it finds one. */
export function flagConflict(ctx: EngineContext, cost: VehicleCost & { version: number }, claimId: string, lineId: string): void {
  if (cost.conflicts.some((conflict) => conflict.claimId === claimId && conflict.lineId === lineId)) return;
  const { version: _version, ...rest } = cost;
  write(ctx, { eventType: 'FINANCE_VEHICLE_COST_MATCHED', entity: entityOf(ctx, VEHICLE_COST, cost.id), nextState: { ...rest, conflicts: [...rest.conflicts, { claimId, lineId, resolution: null }] }, reason: `Matches claim ${claimId} line ${lineId}` });
}

// -------------------------------------------------------- journeys and hours

export const JOURNEY_CLASSES = ['BUSINESS', 'PRIVATE', 'COMMUTING'] as const;

export type Journey = { id: string; vehicleId: string; date: string; hundredths: number; classification: (typeof JOURNEY_CLASSES)[number]; projectId: string | null; purpose: string; driverId: string; recordedBy: string; recordedAt: string };

export function journeys(ctx: EngineContext): Array<Journey & { version: number }> {
  return states<Journey>(ctx, JOURNEY);
}

/**
 * A journey-log entry for a company vehicle: business (to a project, or
 * unallocated), private or commuting. No route is kept — the miles, the
 * purpose and the day are enough to allocate cost, and nothing more is taken
 * about where a person drove (§7.1, no covert tracking).
 */
export function logJourney(ctx: EngineContext, vehicleId: string, input: Record<string, unknown>): Journey {
  const vehicle = requireVehicle(ctx, vehicleId);
  const date = isoDate(input.date, 'date');
  const own = assignments(ctx).some((assignment) => assignment.vehicleId === vehicleId && assignment.userId === ctx.auth.actorId && overlaps(assignment, { from: date, to: date }));
  // The driver logs their own; the fleet manager logs for anybody.
  if (own) guardExpenses(ctx, 'C');
  else {
    guard(ctx, 'C');
    requireFunction(ctx, 'FLEET_MANAGER', 'Logging a journey for another driver');
  }
  if (vehicle.category === 'PLANT') throw new DomainError('FIN_PLANT_NOT_MILEAGE', 'Plant is costed by meter hours, not miles. Record its hours instead (FLEET-09).', 422);
  const classification = oneOf(input.classification, 'classification', JOURNEY_CLASSES);
  const journey: Journey = {
    id: `JRN-${String(journeys(ctx).length + 1).padStart(6, '0')}`,
    vehicleId,
    date,
    hundredths: milesToHundredths(Number(input.miles)),
    classification,
    projectId: classification === 'BUSINESS' && input.projectId ? tenantProject(ctx, input.projectId).projectId : null,
    purpose: classification === 'BUSINESS' ? text(input.purpose, 'purpose', 5, 300) : optionalText(input.purpose, 'purpose', 300) ?? '',
    driverId: own ? ctx.auth.actorId : String(input.driverId ?? ctx.auth.actorId),
    recordedBy: ctx.auth.actorId,
    recordedAt: nowIso(),
  };
  if (journey.hundredths <= 0) throw new DomainError('FIELD_INVALID', 'miles: more than nothing', 422, [{ field: 'miles', message: 'More than nothing' }]);
  write(ctx, { eventType: 'FINANCE_VEHICLE_JOURNEY_LOGGED', entity: entityOf(ctx, JOURNEY, journey.id), nextState: journey });
  return journey;
}

export type PlantUsage = { id: string; vehicleId: string; date: string; hoursTenths: number; projectId: string | null; meterReading: number | null; recordedBy: string; recordedAt: string };

export function plantUsage(ctx: EngineContext): Array<PlantUsage & { version: number }> {
  return states<PlantUsage>(ctx, PLANT_USAGE);
}

export function recordPlantHours(ctx: EngineContext, vehicleId: string, input: Record<string, unknown>): PlantUsage {
  guard(ctx, 'C');
  requireFunction(ctx, 'FLEET_MANAGER', 'Recording plant hours');
  const vehicle = requireVehicle(ctx, vehicleId);
  if (vehicle.category !== 'PLANT') throw new DomainError('FIN_NOT_PLANT', 'Meter hours are recorded for plant; a car or van keeps a journey log.', 422);
  const hours = Number(input.hours);
  if (!Number.isFinite(hours) || hours <= 0 || hours > 24 || Math.round(hours * 10) !== hours * 10) throw new DomainError('FIELD_INVALID', 'hours: up to 24 in a day, to a tenth', 422, [{ field: 'hours', message: 'Hours' }]);
  const usage: PlantUsage = {
    id: `PLH-${String(plantUsage(ctx).length + 1).padStart(6, '0')}`,
    vehicleId,
    date: isoDate(input.date, 'date'),
    hoursTenths: Math.round(hours * 10),
    projectId: input.projectId ? tenantProject(ctx, input.projectId).projectId : null,
    meterReading: input.meterReading === undefined || input.meterReading === null || input.meterReading === '' ? null : Number(input.meterReading),
    recordedBy: ctx.auth.actorId,
    recordedAt: nowIso(),
  };
  write(ctx, { eventType: 'FINANCE_PLANT_HOURS_RECORDED', entity: entityOf(ctx, PLANT_USAGE, usage.id), nextState: usage });
  return usage;
}

// ------------------------------------------------------------- allocation

/** Company-car trips claimed for a vehicle, from expense claims, as journeys. */
export type ClaimTrip = { vehicleId: string; date: string; hundredths: number; projectSplits: Array<{ projectId: string | null; hundredths: number }> };

/**
 * One vehicle's cost for a month and how it falls across the projects that used
 * it, by business miles (or meter hours for plant). Reporting only: no journal
 * moves cost between projects here, so the vehicle keeps one legal owner and
 * the books are not double counted (FLEET-07, §4.1 "never both").
 *
 * The month's cost is what the ledger carries for the vehicle — operating
 * costs, depreciation or right-of-use depreciation, and finance cost shown
 * separately. Loan or lease principal is never cost.
 */
export function vehicleMonth(ctx: EngineContext, vehicleId: string, month: string, claimTrips: readonly ClaimTrip[]): {
  vehicleId: string;
  registration: string;
  month: string;
  operatingMinor: number;
  depreciationMinor: number;
  financeMinor: number;
  totalMinor: number;
  basis: 'MILES' | 'HOURS';
  units: Array<{ bucket: string; projectId: string | null; units: number }>;
  allocation: Array<{ bucket: string; projectId: string | null; amountMinor: number }>;
  costPerUnitMinor: number | null;
} {
  guardFleetRead(ctx);
  const vehicle = requireVehicle(ctx, vehicleId);
  if (!/^\d{4}-\d{2}$/.test(month)) throw new DomainError('FIELD_INVALID', 'month: YYYY-MM', 422, [{ field: 'month', message: 'YYYY-MM' }]);
  const from = `${month}-01`;
  const to = financeAddDays(financeAddMonths(from, 1), -1);
  const costCode = `VEH:${vehicleId}`;
  const lines = postedLines(ctx, { from, to }).filter((line) => line.costCode === costCode && /^[5678]/.test(line.account));
  const sum = (filter: (account: string) => boolean) => lines.filter((line) => filter(line.account)).reduce((total, line) => total + line.debitMinor - line.creditMinor, 0);
  const financeMinor = sum((account) => account === '7000');
  const depreciationMinor = sum((account) => account === '5080' || account === '6110');
  const totalMinor = sum(() => true);
  const operatingMinor = totalMinor - financeMinor - depreciationMinor;
  const buckets = new Map<string, { projectId: string | null; units: number }>();
  const add = (bucket: string, projectId: string | null, units: number) => {
    const held = buckets.get(bucket) ?? { projectId, units: 0 };
    held.units += units;
    buckets.set(bucket, held);
  };
  const inMonth = (date: string) => date >= from && date <= to;
  let basis: 'MILES' | 'HOURS' = 'MILES';
  if (vehicle.category === 'PLANT') {
    basis = 'HOURS';
    for (const usage of plantUsage(ctx).filter((entry) => entry.vehicleId === vehicleId && inMonth(entry.date))) {
      add(usage.projectId ? `PROJECT:${usage.projectId}` : 'UNALLOCATED', usage.projectId, usage.hoursTenths);
    }
  } else {
    for (const journey of journeys(ctx).filter((entry) => entry.vehicleId === vehicleId && inMonth(entry.date))) {
      if (journey.classification === 'BUSINESS') add(journey.projectId ? `PROJECT:${journey.projectId}` : 'UNALLOCATED', journey.projectId, journey.hundredths);
      else add('PRIVATE', null, journey.hundredths);
    }
    for (const trip of claimTrips.filter((entry) => entry.vehicleId === vehicleId && inMonth(entry.date))) {
      for (const split of trip.projectSplits) add(split.projectId ? `PROJECT:${split.projectId}` : 'UNALLOCATED', split.projectId, split.hundredths);
    }
  }
  const units = [...buckets.entries()].map(([bucket, value]) => ({ bucket, projectId: value.projectId, units: value.units / (basis === 'HOURS' ? 10 : 100) }));
  const weights = [...buckets.values()].map((value) => value.units);
  const totalUnits = weights.reduce((total, value) => total + value, 0);
  const shares = totalUnits > 0 ? allocate(totalMinor, weights) : [];
  const businessUnits = units.filter((unit) => unit.bucket !== 'PRIVATE').reduce((total, unit) => total + unit.units, 0);
  return {
    vehicleId,
    registration: vehicle.registration,
    month,
    operatingMinor,
    depreciationMinor,
    financeMinor,
    totalMinor,
    basis,
    units,
    allocation: units.map((unit, index) => ({ bucket: unit.bucket, projectId: unit.projectId, amountMinor: shares[index] ?? 0 })),
    // Zero business units is no cost per mile at all, not a cost of nothing (§7.3).
    costPerUnitMinor: businessUnits > 0 ? Math.round(totalMinor / businessUnits) : null,
  };
}

/** Service, insurance and MOT dates due within the lead time, or past (FLEET-08, FIN-024). */
export function fleetWarnings(ctx: EngineContext, today: string, leadDays = 30): Array<{ vehicleId: string; registration: string; what: 'MOT' | 'INSURANCE' | 'SERVICE'; due: string; overdue: boolean }> {
  const horizon = financeAddDays(today, leadDays);
  return vehicles(ctx)
    .filter((vehicle) => vehicle.status === 'ACTIVE')
    .flatMap((vehicle) =>
      (
        [
          ['MOT', vehicle.motDue],
          ['INSURANCE', vehicle.insuranceDue],
          ['SERVICE', vehicle.serviceDue],
        ] as const
      )
        .filter(([, due]) => due !== null && due <= horizon)
        .map(([what, due]) => ({ vehicleId: vehicle.id, registration: vehicle.registration, what, due: due!, overdue: due! < today })),
    );
}

export function fleetRegister(ctx: EngineContext): { vehicles: VehicleView[]; assignments: Assignment[]; costs: VehicleCost[]; journeys: Journey[]; plant: PlantUsage[]; warnings: ReturnType<typeof fleetWarnings> } {
  guardFleetRead(ctx);
  return { vehicles: vehicles(ctx).map(view), assignments: assignments(ctx), costs: vehicleCosts(ctx), journeys: journeys(ctx), plant: plantUsage(ctx), warnings: fleetWarnings(ctx, nowIso().slice(0, 10)) };
}

// --------------------------------------------------------- benefits in kind

export const BENEFIT_KINDS = ['CAR', 'CAR_FUEL', 'VAN', 'VAN_FUEL'] as const;

/**
 * One row of the benefit rules for a tax year, entered by payroll from HMRC's
 * published tables with its source. The platform carries no percentages of its
 * own: the bands change every year, and a draft benefit is only as good as the
 * rule somebody stands behind (FLEET-06, §7.2).
 */
export type BenefitRule = {
  id: string;
  taxYear: number;
  kind: (typeof BENEFIT_KINDS)[number];
  /** CAR: the CO2 band (g/km, inclusive) and whether it is for zero-emission cars. */
  co2From?: number;
  co2To?: number | null;
  /** The appropriate percentage, in basis points (CAR, CAR_FUEL). */
  appropriatePercentBp?: number;
  /** A flat annual figure: the van benefit, the van fuel benefit, or the car fuel multiplier. */
  amountMinor?: number;
  /** The most of a capital contribution that reduces the list price (CAR). */
  capitalContributionCapMinor?: number;
  source: string;
  recordedBy: string;
  recordedAt: string;
};

export function benefitRules(ctx: EngineContext): Array<BenefitRule & { version: number }> {
  return states<BenefitRule>(ctx, BENEFIT_RULE);
}

export function recordBenefitRule(ctx: EngineContext, input: Record<string, unknown>): BenefitRule {
  guard(ctx, 'U');
  personOnly(ctx, 'Entering a benefit rule');
  requireFunction(ctx, 'PAYROLL', 'Entering a benefit rule');
  const kind = oneOf(input.kind, 'kind', BENEFIT_KINDS);
  const taxYear = Number(input.taxYear);
  if (!Number.isInteger(taxYear) || taxYear < 2000 || taxYear > 2100) throw new DomainError('FIELD_INVALID', 'taxYear: the year the tax year starts, e.g. 2026 for 2026–27', 422, [{ field: 'taxYear', message: 'Year' }]);
  const rule: BenefitRule = { id: `BR-${String(benefitRules(ctx).length + 1).padStart(4, '0')}`, taxYear, kind, source: text(input.source, 'source', 5, 300), recordedBy: ctx.auth.actorId, recordedAt: nowIso() };
  if (kind === 'CAR' || kind === 'CAR_FUEL') {
    const pct = Number(input.appropriatePercentBp);
    if (!Number.isInteger(pct) || pct < 0 || pct > 10_000) throw new DomainError('FIELD_INVALID', 'appropriatePercentBp: basis points, 0 to 10,000', 422, [{ field: 'appropriatePercentBp', message: 'Basis points' }]);
    rule.appropriatePercentBp = pct;
    rule.co2From = optionalWhole(input.co2From, 'co2From', 1000) ?? 0;
    rule.co2To = optionalWhole(input.co2To, 'co2To', 1000);
  }
  if (kind === 'CAR') rule.capitalContributionCapMinor = minor(input.capitalContributionCapMinor ?? 0, 'capitalContributionCapMinor');
  if (kind !== 'CAR') rule.amountMinor = minor(input.amountMinor, 'amountMinor', { positive: true });
  const clash = benefitRules(ctx).some(
    (other) => other.taxYear === taxYear && other.kind === kind && (kind === 'VAN' || kind === 'VAN_FUEL' || ((other.co2From ?? 0) <= (rule.co2To ?? 1000) && (rule.co2From ?? 0) <= (other.co2To ?? 1000))),
  );
  if (clash) throw new DomainError('FIN_RULE_OVERLAP', 'A rule for that tax year and band already exists.', 409);
  write(ctx, { eventType: 'FINANCE_BENEFIT_RULE_RECORDED', entity: entityOf(ctx, BENEFIT_RULE, rule.id), nextState: rule, reason: rule.source });
  return rule;
}

export type BenefitRow = {
  assignmentId: string;
  userId: string;
  vehicleId: string;
  registration: string;
  kind: (typeof BENEFIT_KINDS)[number];
  availableFrom: string;
  availableTo: string;
  days: number;
  cashEquivalentMinor: number | null;
  status: 'DRAFT' | 'EVIDENCE_MISSING' | 'EXEMPT_REVIEWED';
  missing: string[];
  ruleId: string | null;
  workings: string;
};

const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;

/**
 * The draft benefit-in-kind workpaper for a tax year, per assignment with
 * private use. Restricted to payroll, the accountant and the auditor. A row
 * whose evidence is missing says what is missing and carries no figure — never
 * a guess (FIN-026).
 */
export function benefitWorkpaper(ctx: EngineContext, taxYear: number): { taxYear: number; rows: BenefitRow[]; hash: string; exported: BenefitExport | null; changedSinceExport: boolean } {
  guardRead(ctx);
  requireFunction(ctx, BENEFIT_READERS, 'The benefit-in-kind workpaper');
  const yearFrom = `${taxYear}-04-06`;
  const yearTo = `${taxYear + 1}-04-05`;
  const yearDays = daysBetween(yearFrom, yearTo);
  const rules = benefitRules(ctx).filter((rule) => rule.taxYear === taxYear);
  const rows: BenefitRow[] = [];
  for (const assignment of assignments(ctx)) {
    if (!assignment.userId || !assignment.privateUse || !overlaps(assignment, { from: yearFrom, to: yearTo })) continue;
    const vehicle = vehicleOf(ctx, assignment.vehicleId);
    if (!vehicle || (vehicle.category !== 'CAR' && vehicle.category !== 'VAN')) continue;
    const availableFrom = assignment.from > yearFrom ? assignment.from : yearFrom;
    const availableTo = assignment.to !== null && assignment.to < yearTo ? assignment.to : yearTo;
    const days = daysBetween(availableFrom, availableTo);
    const exemptReviewed = vehicle.exemption?.reviewedBy !== undefined;
    const base = { assignmentId: assignment.id, userId: assignment.userId, vehicleId: vehicle.id, registration: vehicle.registration, availableFrom, availableTo, days };
    if (vehicle.category === 'CAR') {
      const missing: string[] = [];
      if (vehicle.listPriceMinor === null) missing.push('list price');
      if (vehicle.co2GPerKm === null) missing.push('CO2 figure');
      const rule = vehicle.co2GPerKm === null ? undefined : rules.find((r) => r.kind === 'CAR' && (r.co2From ?? 0) <= vehicle.co2GPerKm! && (r.co2To === null || r.co2To === undefined || vehicle.co2GPerKm! <= r.co2To));
      if (vehicle.co2GPerKm !== null && !rule) missing.push(`a car benefit rule for ${taxYear}–${String(taxYear + 1).slice(2)} covering ${vehicle.co2GPerKm} g/km`);
      if (exemptReviewed) {
        rows.push({ ...base, kind: 'CAR', cashEquivalentMinor: 0, status: 'EXEMPT_REVIEWED', missing: [], ruleId: null, workings: `Reviewed ${vehicle.exemption!.kind.toLowerCase().replaceAll('_', ' ')} exemption` });
        continue;
      }
      if (missing.length > 0 || !rule) {
        rows.push({ ...base, kind: 'CAR', cashEquivalentMinor: null, status: 'EVIDENCE_MISSING', missing, ruleId: null, workings: 'Held: evidence missing' });
      } else {
        const contribution = Math.min(assignment.capitalContributionMinor, rule.capitalContributionCapMinor ?? 0);
        const price = vehicle.listPriceMinor! + vehicle.optionsMinor - contribution;
        const annual = Math.floor((price * rule.appropriatePercentBp!) / 10_000);
        const prorated = Math.floor((annual * days) / yearDays);
        const privateContribution = Math.floor((assignment.employeeContributionMinorPerYear * days) / yearDays);
        const cash = Math.max(0, prorated - privateContribution);
        rows.push({ ...base, kind: 'CAR', cashEquivalentMinor: cash, status: 'DRAFT', missing: [], ruleId: rule.id, workings: `(${price} × ${rule.appropriatePercentBp! / 100}%) × ${days}/${yearDays} − ${privateContribution} private-use contribution` });
        if (assignment.employerPaysPrivateFuel) {
          const fuel = rules.find((r) => r.kind === 'CAR_FUEL');
          if (!fuel) rows.push({ ...base, kind: 'CAR_FUEL', cashEquivalentMinor: null, status: 'EVIDENCE_MISSING', missing: [`the car fuel multiplier for ${taxYear}`], ruleId: null, workings: 'Held: rule missing' });
          else {
            const fuelCash = Math.floor((Math.floor((fuel.amountMinor! * rule.appropriatePercentBp!) / 10_000) * days) / yearDays);
            rows.push({ ...base, kind: 'CAR_FUEL', cashEquivalentMinor: fuelCash, status: 'DRAFT', missing: [], ruleId: fuel.id, workings: `(${fuel.amountMinor} × ${rule.appropriatePercentBp! / 100}%) × ${days}/${yearDays}` });
          }
        }
      }
    } else {
      if (exemptReviewed) {
        rows.push({ ...base, kind: 'VAN', cashEquivalentMinor: 0, status: 'EXEMPT_REVIEWED', missing: [], ruleId: null, workings: 'Reviewed restricted private use' });
        continue;
      }
      for (const kind of ['VAN', 'VAN_FUEL'] as const) {
        if (kind === 'VAN_FUEL' && !assignment.employerPaysPrivateFuel) continue;
        const rule = rules.find((r) => r.kind === kind);
        if (!rule) rows.push({ ...base, kind, cashEquivalentMinor: null, status: 'EVIDENCE_MISSING', missing: [`the ${kind === 'VAN' ? 'van benefit' : 'van fuel benefit'} for ${taxYear}`], ruleId: null, workings: 'Held: rule missing' });
        else {
          const prorated = Math.floor((rule.amountMinor! * days) / yearDays);
          const privateContribution = kind === 'VAN' ? Math.floor((assignment.employeeContributionMinorPerYear * days) / yearDays) : 0;
          rows.push({ ...base, kind, cashEquivalentMinor: Math.max(0, prorated - privateContribution), status: 'DRAFT', missing: [], ruleId: rule.id, workings: `${rule.amountMinor} × ${days}/${yearDays}${privateContribution ? ` − ${privateContribution}` : ''}` });
        }
      }
    }
  }
  const hash = hashOf(rows);
  const exported = latestExport(ctx, taxYear);
  return { taxYear, rows, hash, exported, changedSinceExport: exported !== null && exported.hash !== hash };
}

export type BenefitExport = { id: string; taxYear: number; sequence: number; rows: BenefitRow[]; hash: string; exportedBy: string; exportedAt: string; note: string };

function latestExport(ctx: EngineContext, taxYear: number): BenefitExport | null {
  const all = states<BenefitExport>(ctx, BENEFIT_EXPORT).filter((entry) => entry.taxYear === taxYear).sort((a, b) => b.sequence - a.sequence);
  const first = all[0];
  if (!first) return null;
  const { version: _version, ...rest } = first;
  return rest;
}

/**
 * Freeze the workpaper as sent to payroll. An export is never edited: a later
 * change (a car handed back mid-year, a contribution agreed) shows the
 * workpaper as changed since the export, and a new export follows it with its
 * own sequence — the first stays as it was sent (FLEET-06).
 */
export function exportBenefits(ctx: EngineContext, taxYear: number, input: { note: string }): BenefitExport {
  guard(ctx, 'I');
  personOnly(ctx, 'Exporting the benefit workpaper');
  requireFunction(ctx, 'PAYROLL', 'Exporting the benefit workpaper');
  const workpaper = benefitWorkpaper(ctx, taxYear);
  const held = workpaper.rows.filter((row) => row.status === 'EVIDENCE_MISSING');
  if (held.length > 0) throw new DomainError('FIN_BENEFIT_EVIDENCE_MISSING', `${held.length} row${held.length === 1 ? '' : 's'} lack evidence (${[...new Set(held.flatMap((row) => row.missing))].join('; ')}). Nothing is exported with a gap in it.`, 409);
  if (workpaper.exported && !workpaper.changedSinceExport) return workpaper.exported;
  const sequence = (workpaper.exported?.sequence ?? 0) + 1;
  const entry: BenefitExport = { id: `${taxYear}-v${sequence}`, taxYear, sequence, rows: workpaper.rows, hash: workpaper.hash, exportedBy: ctx.auth.actorId, exportedAt: nowIso(), note: text(input.note, 'note', 5, 1000) };
  write(ctx, { eventType: 'FINANCE_BENEFITS_EXPORTED', entity: entityOf(ctx, BENEFIT_EXPORT, entry.id), nextState: entry, reason: entry.note });
  return entry;
}

export function taxYearOf(date: string): number {
  return ukTaxYear(date);
}

export function isFleetReader(ctx: EngineContext): boolean {
  return FLEET_READERS.some((fn) => holds(ctx, fn));
}
