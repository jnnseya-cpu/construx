import { DomainError } from '../../core/errors.ts';
import type { EngineContext } from '../../engines/context.ts';
import type { AuthContext } from '../../identity/auth.ts';
import type { Platform } from '../../platform.ts';
import { liveProjects } from '../structure.ts';
import { coverage } from './assist.ts';
import { exceptionBoard, packageRegister } from './board.ts';
import { seats } from './grants.ts';
import { assertHostReader, assignments, type ScopePackage } from './packages.ts';
import { isSupplierCaller, requireCoordination, states } from './shared.ts';
import { ForbiddenError } from '../../core/errors.ts';
import { releases } from './interfaces.ts';

/**
 * Coordination across a company's projects, and who is working where.
 *
 * **The portfolio** is each live project's coordination position, computed by
 * the same functions its own screen uses — package lifecycles, the exception
 * board, late interfaces, stops, supplier seats and the assistant's coverage —
 * read as the person asking. A project they cannot read is listed as exactly
 * that, never counted as zero.
 *
 * **Resources** is, for each organisation on a project and each week, the named
 * leads executing scope, the scope units they execute, the fronts released to
 * them and started, and the supplier people on sponsored seats. It is derived
 * from the assignment windows and releases, so a week in the past says what
 * was in force then and a week ahead says what is assigned now.
 */

const SEVERITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'] as const;

export function coordinationPortfolio(platform: Platform, auth: AuthContext, governance: EngineContext) {
  requireCoordination(governance);
  // The company's own people only: a supplier's person would otherwise learn the host's project list.
  if (isSupplierCaller(governance)) throw new ForbiddenError('The coordination portfolio is the host company’s view of its own projects.', 'HOST_ONLY');
  const projects = liveProjects(governance.ledger, auth.tenantId);
  const rows = projects.map((record) => {
    const name = String(record.state.name ?? record.refId);
    let ctx: EngineContext;
    try {
      ctx = platform.context(auth, record.refId, { source: 'WEB' });
      assertHostReader(ctx);
    } catch (error) {
      return { projectId: record.refId, name, readable: false as const, reason: (error as Error).message };
    }
    const coordinated = states<ScopePackage>(ctx, 'ScopePackage').filter((pkg) => pkg.coordination);
    if (coordinated.length === 0) return { projectId: record.refId, name, readable: true as const, coordinated: false as const };
    const register = packageRegister(ctx);
    const board = exceptionBoard(ctx);
    const lifecycles: Record<string, number> = {};
    for (const pkg of coordinated) lifecycles[pkg.coordination!.lifecycle] = (lifecycles[pkg.coordination!.lifecycle] ?? 0) + 1;
    const assisted = coverage(ctx);
    return {
      projectId: record.refId,
      name,
      readable: true as const,
      coordinated: true as const,
      packages: coordinated.length,
      lifecycles,
      exceptions: board.counts,
      lateInterfaces: register.interfaces.filter((face) => face.late > 0).length,
      stopsInForce: register.stops.filter((stop) => !stop.liftedAt).length,
      unownedScope: register.packages.reduce((sum, pkg) => sum + pkg.findings.filter((finding) => finding.code === 'SCOPE_OWNER_MISSING').length, 0),
      supplierSeatsActive: seats(ctx).filter((seat) => seat.status === 'ACTIVE').length,
      assistantCoveragePercent: assisted.coveragePercent,
    };
  });
  const counted = rows.filter((row): row is Extract<(typeof rows)[number], { coordinated: true }> => row.readable && 'coordinated' in row && row.coordinated);
  return {
    asOf: new Date().toISOString(),
    projects: rows,
    totals: {
      projects: rows.length,
      coordinated: counted.length,
      unreadable: rows.filter((row) => !row.readable).length,
      packages: counted.reduce((sum, row) => sum + row.packages, 0),
      exceptions: Object.fromEntries(SEVERITIES.map((severity) => [severity, counted.reduce((sum, row) => sum + (row.exceptions[severity] ?? 0), 0)])),
      lateInterfaces: counted.reduce((sum, row) => sum + row.lateInterfaces, 0),
      stopsInForce: counted.reduce((sum, row) => sum + row.stopsInForce, 0),
      unownedScope: counted.reduce((sum, row) => sum + row.unownedScope, 0),
    },
  };
}

const WEEK = 7 * 86_400_000;

function mondayOf(at: number): number {
  const day = new Date(at);
  const offset = (day.getUTCDay() + 6) % 7;
  return Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() - offset);
}

export function resourceReport(ctx: EngineContext, input: { back?: number; ahead?: number } = {}, now = Date.now()) {
  requireCoordination(ctx);
  assertHostReader(ctx);
  const back = Math.min(26, Math.max(0, Math.floor(input.back ?? 4)));
  const ahead = Math.min(26, Math.max(1, Math.floor(input.ahead ?? 6)));
  if (!Number.isFinite(back) || !Number.isFinite(ahead)) throw new DomainError('FIELD_INVALID', 'back and ahead are whole numbers of weeks.', 422);
  const first = mondayOf(now) - back * WEEK;
  const weeks = Array.from({ length: back + ahead }, (_, index) => {
    const start = first + index * WEEK;
    return { start: new Date(start).toISOString(), end: new Date(start + WEEK).toISOString() };
  });
  const suppliers = new Map(ctx.ledger.listByTenant(ctx.tenantId, 'Supplier').map((record) => [record.refId, String(record.state.legalName)]));
  const orgOf = (supplierId: string | null) => (supplierId ? suppliers.get(supplierId) ?? supplierId : 'Host’s own forces');
  const executions = assignments(ctx).filter((row) => row.role === 'EXECUTE');
  const fronts = releases(ctx);
  const allSeats = seats(ctx);
  const packageSupplier = new Map(states<ScopePackage>(ctx, 'ScopePackage').filter((pkg) => pkg.coordination).map((pkg) => [pkg.id, pkg.coordination!.awardedSupplierId ?? null]));
  const organisations = [...new Set([...executions.map((row) => row.supplierId), ...allSeats.map((seat) => seat.supplierId)])];
  return {
    weeks,
    organisations: organisations.map((supplierId) => ({
      supplierId,
      organisation: orgOf(supplierId),
      weeks: weeks.map((week) => {
        const live = executions.filter((row) => row.supplierId === supplierId && row.from < week.end && (!row.to || row.to > week.start));
        const released = fronts.filter((front) => (packageSupplier.get(front.packageId) ?? null) === supplierId && front.releasedAt >= week.start && front.releasedAt < week.end);
        const seated = allSeats.filter((seat) => seat.supplierId === supplierId && (seat.status === 'ACTIVE' || seat.status === 'RESERVED') && (seat.reservedAt < week.end));
        return {
          start: week.start,
          namedLeads: [...new Set(live.map((row) => row.primaryName))].sort(),
          scopeUnits: new Set(live.map((row) => `${row.packageId}/${row.scopeKey}`)).size,
          frontsReleased: released.length,
          frontsStarted: released.filter((front) => front.started).length,
          seats: supplierId === null ? 0 : seated.length,
        };
      }),
    })),
    note: 'Named leads are the people the host assigned to execute scope; an organisation’s wider workforce is not held by coordination.',
  };
}
