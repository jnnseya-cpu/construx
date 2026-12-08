import { AsyncLocalStorage } from 'node:async_hooks';
import type { DataSensitivity } from './abac.ts';
import type { CapabilityArea } from './roles.ts';

/**
 * What a request disclosed, by classification — and so whether a device may
 * keep the answer to read without signal.
 *
 * Every access decision on the platform is made in `evaluateAccess`, and every
 * projection that filters restricted records out of a list asks `clearedFor`.
 * Both note here, for the request in hand, each time they admit data and at
 * what sensitivity. A read is then known by what was actually authorised to
 * produce it, not by what a route claims about itself — so a route added
 * tomorrow is classified the same way, with nothing to remember.
 *
 * A device may keep a read only when at least one decision admitted it, none
 * admitted anything above `KEEP_UP_TO`, and every decision was in an area a
 * site team works from (`KEEPABLE_AREAS`). Both, because a sensitivity is
 * declared only where somebody remembered to declare it: measured against
 * every read on the platform, the wallet, the priced bill of quantities and the
 * risk contingency were all admitted as unclassified. An area is always named.
 * So commercial content (prices, margins, money, bank details) and legal
 * content never sit on a handset beyond the access control, and an area added
 * later is not kept until somebody decides it may be. A read nothing authorised
 * is not kept unless its route declares it safe to (the published permission
 * policy, a person's own identity).
 */

const RANK: Record<DataSensitivity, number> = { PUBLIC: 0, INTERNAL: 1, SAFETY_L2: 2, COMMERCIAL_L3: 3, LEGAL_L4: 4 };

/** The most sensitive classification a device may keep. */
export const KEEP_UP_TO: DataSensitivity = 'SAFETY_L2';

/**
 * The areas whose reads a device may keep: what a site team reads at the work
 * face — the project and who is on it, the programme and the work, drawings and
 * documents, safety, quality, the field record, the model and handover. Not
 * estimating, procurement, cost, payment, change, contracts, risk (its
 * contingency is money), billing, or anything commercial or administrative.
 */
export const KEEPABLE_AREAS: ReadonlySet<CapabilityArea> = new Set<CapabilityArea>([
  'ENTERPRISE_STRUCTURE',
  'PROJECT_SETUP',
  'DESIGN_INFORMATION',
  'WORKPACKAGES_TASKS',
  'PROGRAMME_BASELINES',
  'LOOKAHEAD_CONSTRAINTS',
  'SAFETY_RAMS',
  'FIELD_EXECUTION',
  'QUALITY_COMMISSIONING',
  'BIM_TWIN',
  'HANDOVER_OM',
  'EVIDENCE_AUDIT',
]);

export type Disclosure = { admitted: number; highest: number; outsideKeepable: boolean };

const current = new AsyncLocalStorage<Disclosure>();

/** An access decision admitted data at this classification (unclassified is internal), in this area where it names one. */
export function noteDisclosure(sensitivity: DataSensitivity | undefined, area?: CapabilityArea): void {
  const disclosure = current.getStore();
  if (!disclosure) return;
  disclosure.admitted += 1;
  disclosure.highest = Math.max(disclosure.highest, RANK[sensitivity ?? 'INTERNAL']);
  if (area !== undefined && !KEEPABLE_AREAS.has(area)) disclosure.outsideKeepable = true;
}

/** Run a request's handler, recording what it disclosed. */
export async function recordingDisclosure<T>(run: () => T | Promise<T>): Promise<{ result: T; disclosure: Disclosure }> {
  const disclosure: Disclosure = { admitted: 0, highest: -1, outsideKeepable: false };
  const result = await current.run(disclosure, run);
  return { result, disclosure };
}

/** Whether a device may keep this read: admitted by a decision (or declared safe), nothing above `KEEP_UP_TO`, nothing outside `KEEPABLE_AREAS`. */
export function deviceMayKeep(disclosure: Disclosure, declared: boolean): boolean {
  if (disclosure.highest > RANK[KEEP_UP_TO] || disclosure.outsideKeepable) return false;
  return declared || disclosure.admitted > 0;
}
