import type { EngineContext } from '../../engines/context.ts';
import { eligibilityProblem } from '../supplychain.ts';
import type { Finding } from './shared.ts';

/**
 * Whether the things that let a trade work are still current: the supplier's
 * prequalification and insurances, and — where a package requires them — the
 * permit, the approved RAMS and each operative's competence over the window
 * the work is released for.
 *
 * Read from the records the platform already keeps (the supply-chain register,
 * `Permit`, `RAMS`, `Competency`), never restated here. A date is checked
 * against the window the work happens in, not against today: a permit that
 * expires at noon does not cover an afternoon shift.
 */

export type ReleaseRequirements = { permit: boolean; rams: boolean; competency: boolean };
export const NO_REQUIREMENTS: ReleaseRequirements = { permit: false, rams: false, competency: false };

export type Window = { from: string; to: string };

type Problem = { code: string; message: string };

const day = (iso: string) => iso.slice(0, 10);

/** What makes a supplier not fit to work on a date: status, prequalification, insurances. */
export function supplierProblems(ctx: EngineContext, supplierId: string, onDate: string): Problem[] {
  const record = ctx.ledger.get({ refType: 'Supplier', refId: supplierId });
  if (!record) return [{ code: 'SUPPLIER_UNKNOWN', message: `Supplier ${supplierId} is not on the register.` }];
  const supplier = record.state;
  const name = String(supplier.legalName ?? supplierId);
  const problems: Problem[] = [];
  const status = eligibilityProblem(supplier, { today: day(onDate) });
  if (status) problems.push({ code: 'SUPPLIER_NOT_COMPLIANT', message: `${name}: ${status}.` });
  for (const policy of insurancesOf(supplier)) {
    if (policy.expiresOn < day(onDate)) problems.push({ code: 'INSURANCE_EXPIRED', message: `${name}: ${policy.type.toLowerCase().replace(/_/g, ' ')} insurance expired on ${policy.expiresOn}.` });
  }
  return problems;
}

/** The dates on which a supplier's standing lapses — prequalification and each insurance. */
export function supplierExpiries(ctx: EngineContext, supplierId: string): Array<{ what: string; on: string }> {
  const supplier = ctx.ledger.get({ refType: 'Supplier', refId: supplierId })?.state;
  if (!supplier) return [];
  return [
    ...(supplier.prequalifiedUntil ? [{ what: 'prequalification', on: String(supplier.prequalifiedUntil) }] : []),
    ...insurancesOf(supplier).map((policy) => ({ what: `${policy.type.toLowerCase().replace(/_/g, ' ')} insurance`, on: policy.expiresOn })),
  ];
}

function insurancesOf(supplier: Record<string, unknown>): Array<{ type: string; expiresOn: string }> {
  const submitted = (supplier.prequalification as { submitted?: { insurances?: Array<{ type: string; expiresOn: string }> } } | undefined)?.submitted;
  return (submitted?.insurances ?? []).filter((policy) => typeof policy.expiresOn === 'string');
}

/** Permit, RAMS and competence findings for a release, against the package's requirements. */
export function workFindings(
  ctx: EngineContext,
  subject: string,
  requirements: ReleaseRequirements,
  input: { window: Window; permitIds?: string[]; ramsId?: string; operativeIds?: string[] },
): Finding[] {
  const findings: Finding[] = [];
  const add = (code: string, message: string, remedy: string, ids: string[] = []) => findings.push({ code, severity: 'HARD', subject, message, remedy, ids });
  const permits = input.permitIds ?? [];
  if (requirements.permit && permits.length === 0) add('PERMIT_REQUIRED', 'This package is released only under a permit to work.', 'Name the permit the work is done under.');
  for (const permitId of permits) {
    const permit = ctx.ledger.get({ refType: 'Permit', refId: permitId });
    if (!permit || permit.projectId !== ctx.projectId) add('PERMIT_UNKNOWN', `Permit ${permitId} is not on this project.`, 'Issue the permit first.', [permitId]);
    else if (permit.state.status !== 'ISSUED') add('PERMIT_NOT_CURRENT', `Permit ${String(permit.state.reference ?? permitId)} is ${String(permit.state.status).toLowerCase()}.`, 'Work under an issued permit.', [permitId]);
    else if (String(permit.state.validFrom) > input.window.from || String(permit.state.validTo) < input.window.to) add('PERMIT_NOT_CURRENT', `Permit ${String(permit.state.reference ?? permitId)} runs ${String(permit.state.validFrom).slice(0, 16)} to ${String(permit.state.validTo).slice(0, 16)}, not the whole window released.`, 'Release for the permit’s window, or extend the permit.', [permitId]);
  }
  if (requirements.rams && !input.ramsId) add('RAMS_REQUIRED', 'This package is released only against an approved method statement.', 'Name the RAMS.');
  if (input.ramsId) {
    const rams = ctx.ledger.get({ refType: 'RAMS', refId: input.ramsId });
    if (!rams || rams.projectId !== ctx.projectId) add('RAMS_UNKNOWN', `RAMS ${input.ramsId} is not on this project.`, 'Submit and approve the RAMS.', [input.ramsId]);
    else if (rams.state.status !== 'APPROVED') add('RAMS_NOT_APPROVED', `The RAMS is ${String(rams.state.status).toLowerCase()}.`, 'Have it approved before release.', [input.ramsId]);
  }
  const operatives = input.operativeIds ?? [];
  if (requirements.competency && operatives.length === 0) add('COMPETENCY_REQUIRED', 'This package is released only to named operatives with current competence.', 'Name the operatives.');
  if (operatives.length > 0) {
    const records = ctx.ledger.list(ctx.projectId, 'Competency').map((record) => record.state);
    for (const operativeId of operatives) {
      const current = records.filter((record) => record.operativeId === operativeId && String(record.expiresAt) >= input.window.to);
      if (current.length === 0) {
        const lapsed = records.filter((record) => record.operativeId === operativeId).map((record) => String(record.expiresAt)).sort().at(-1);
        add('COMPETENCY_EXPIRED', lapsed ? `Operative ${operativeId}'s competence expired on ${lapsed.slice(0, 10)}.` : `Operative ${operativeId} has no competence on record.`, 'Record current competence, or release to somebody who holds it.', [operativeId]);
      }
    }
  }
  return findings;
}

/** Whether a permit named in a release has run out since. */
export function permitLapsed(ctx: EngineContext, permitId: string, at: string): boolean {
  const permit = ctx.ledger.get({ refType: 'Permit', refId: permitId });
  return !permit || permit.state.status !== 'ISSUED' || String(permit.state.validTo) < at;
}
