import type { EngineContext } from '../../engines/context.ts';
import type { Platform } from '../../platform.ts';
import { invalid, isoDate, minor, oneOf, text, today } from '../commercialrisk/common.ts';
import { LENS_DEFS, LENSES, type LensKey, type Level, type Rag, type Unit } from './catalogue.ts';
import { buildModel, DEFAULT_QUERY, metricsAt, scopeProjects, type FccQuery, type MetricValue, type Model, type ScopeRef } from './engine.ts';
import { tenderMovements, tenderTermsOf, TENDER_FIELDS, type ModelAdjustment, type TenderInput, type TenderTerms } from './scenarios.ts';
import { authoriseFigures } from './settings.ts';

/**
 * What-if: a pipeline tender added to the business or a portfolio, as if won,
 * and every lens read before and after. Nothing is written — the answer is
 * computed from the record and returned; no live figure, no snapshot and no
 * ledger event comes of it, and reading the summary afterwards shows it
 * unchanged.
 *
 * The tender is a pipeline project (its own cash plan where it has one, else
 * its terms as recorded, with any term typed here taking the record's place)
 * or typed in whole: contract value, start, completion, margin, payment days,
 * bond and win probability. A typed tender has a forecast and a bond and no
 * other record, so it moves the working-capital and bonding lenses only; the
 * others are read before and after on the same projects, and say so.
 */

export const TYPED_TENDER_ID = 'whatif-typed';

type Side = { value: number | null; rag: Rag | null; status: MetricValue['status']; reason: string | null };
export type WhatIfMetric = { id: string; label: string; unit: Unit; before: Side; after: Side; delta: number | null };
export type WhatIfLens = { lens: LensKey; label: string; moved: boolean; note: string | null; metrics: WhatIfMetric[] };
export type WhatIfResult = {
  day: string;
  level: Level;
  scope: ScopeRef;
  tender: { projectId: string | null; terms: TenderTerms | null; basis: 'RECORD' | 'TERMS'; winProbabilityPercent: number | null };
  lenses: WhatIfLens[];
  notes: string[];
  written: false;
};

const side = (metric: MetricValue | undefined): Side => (metric ? { value: metric.value, rag: metric.rag, status: metric.status, reason: metric.reason } : { value: null, rag: null, status: 'NO_DATA', reason: 'Not shown at this level.' });

function typedTerms(raw: Record<string, unknown>, day: string): TenderTerms {
  const number = (field: string, low: number, high: number, integer = false): number => {
    const value = raw[field];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < low || value > high || (integer && !Number.isInteger(value))) invalid(`terms.${field}`, `${integer ? 'A whole number' : 'A number'} from ${low} to ${high}`);
    return value;
  };
  for (const key of Object.keys(raw)) if (key !== 'name' && !(TENDER_FIELDS as readonly string[]).includes(key)) invalid(`terms.${key}`, `Not a tender term: name, or one of ${TENDER_FIELDS.join(', ')}`);
  const startDate = isoDate(raw.startDate, 'terms.startDate');
  const completionDate = isoDate(raw.completionDate, 'terms.completionDate');
  if (completionDate < startDate) invalid('terms.completionDate', 'On or after the start');
  if (completionDate < day) invalid('terms.completionDate', 'A tender not yet won finishes in the future');
  return {
    projectId: TYPED_TENDER_ID,
    name: raw.name === undefined ? 'The tender' : text(raw.name, 'terms.name', 2, 120),
    contractValueMinor: minor(raw.contractValueMinor, 'terms.contractValueMinor', { positive: true }),
    startDate,
    completionDate,
    marginPercent: number('marginPercent', -100, 99),
    paymentTermsDays: number('paymentTermsDays', 0, 365, true),
    bondPercent: number('bondPercent', 0, 100),
    winProbabilityPercent: raw.winProbabilityPercent === undefined || raw.winProbabilityPercent === null ? null : number('winProbabilityPercent', 0, 100),
    sources: Object.fromEntries(TENDER_FIELDS.filter((field) => raw[field] !== undefined).map((field) => [field, 'INPUT' as const])),
  };
}

function overridesOf(raw: Record<string, unknown> | undefined): TenderInput {
  if (!raw) return {};
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(raw)) {
    if (!(TENDER_FIELDS as readonly string[]).includes(key)) invalid(`terms.${key}`, `Not a tender term: one of ${TENDER_FIELDS.join(', ')}`);
    out[key] = raw[key];
  }
  if (out.startDate !== undefined) isoDate(out.startDate, 'terms.startDate');
  if (out.completionDate !== undefined) isoDate(out.completionDate, 'terms.completionDate');
  if (out.contractValueMinor !== undefined) minor(out.contractValueMinor, 'terms.contractValueMinor', { positive: true });
  for (const field of ['marginPercent', 'paymentTermsDays', 'bondPercent', 'winProbabilityPercent']) {
    if (out[field] !== undefined && (typeof out[field] !== 'number' || !Number.isFinite(out[field] as number))) invalid(`terms.${field}`, 'A number');
  }
  return out as TenderInput;
}

export function whatIf(platform: Platform, ctx: EngineContext, input: Record<string, unknown>, day = today()): WhatIfResult {
  authoriseFigures(ctx);
  const level = oneOf(String(input.level ?? 'BUSINESS').toUpperCase(), 'level', ['BUSINESS', 'PORTFOLIO'] as const);
  const scope = level === 'BUSINESS' ? null : text(input.scope, 'scope', 1, 200);
  const tenderId = input.tenderId === undefined || input.tenderId === null ? null : text(input.tenderId, 'tenderId', 1, 120);
  const rawTerms = input.terms === undefined || input.terms === null ? undefined : (input.terms as Record<string, unknown>);
  if (rawTerms !== undefined && (typeof rawTerms !== 'object' || Array.isArray(rawTerms))) invalid('terms', 'An object of tender terms');
  if (!tenderId && !rawTerms) invalid('tenderId', 'A pipeline project, or the tender’s terms typed in');
  const query: FccQuery = { ...DEFAULT_QUERY, level, scope };
  const before = buildModel(platform, ctx, query, day);
  const { ref, projectIds: beforeIds } = scopeProjects(before, level, scope);

  let after: Model;
  let tender: WhatIfResult['tender'];
  let typed = false;
  if (tenderId) {
    const overrides = overridesOf(rawTerms);
    after = buildModel(platform, ctx, { ...query, scenario: `whatif:${tenderId}` }, day, { tenderInput: overrides });
    const pf = after.reachable.get(tenderId)!;
    const terms = tenderTermsOf(pf, overrides);
    const fromTerms = after.forecasts.get(tenderId)?.movements.some((movement) => movement.source === `WhatIf:${tenderId}`) === true;
    tender = { projectId: tenderId, terms: terms.ok ? terms.terms : null, basis: fromTerms ? 'TERMS' : 'RECORD', winProbabilityPercent: terms.ok ? terms.terms.winProbabilityPercent : (pf.winProbabilityPercent().ok ? (pf.winProbabilityPercent() as { value: number | null }).value : null) };
  } else {
    typed = true;
    const terms = typedTerms(rawTerms!, day);
    const bond = Math.round((terms.contractValueMinor * terms.bondPercent) / 100);
    const adjustment: ModelAdjustment = {
      kind: 'whatif',
      include: [],
      forecasts: new Map([[TYPED_TENDER_ID, tenderMovements(terms, day)]]),
      fullBonds: bond > 0 ? new Map([[TYPED_TENDER_ID, bond]]) : new Map(),
      shocks: [],
      notes: [`${terms.name} is added as if won, on the terms typed${terms.winProbabilityPercent !== null ? `; its win probability is given as ${terms.winProbabilityPercent}%` : ''}.`],
    };
    after = buildModel(platform, ctx, query, day, { adjustment });
    tender = { projectId: null, terms, basis: 'TERMS', winProbabilityPercent: terms.winProbabilityPercent };
  }
  const afterIds = scopeProjects(after, level, scope).projectIds;
  const lenses: WhatIfLens[] = LENSES.map((lens) => {
    const reads = !typed || lens === 'working_capital' || lens === 'bonding';
    const ids = reads ? afterIds : afterIds.filter((id) => id !== TYPED_TENDER_ID);
    const was = metricsAt(before, level, beforeIds, lens);
    const now = metricsAt(after, level, ids, lens);
    const metrics = was.map((metric) => {
      const next = now.find((entry) => entry.id === metric.id);
      return { id: metric.id, label: metric.label, unit: metric.unit, before: side(metric), after: side(next), delta: metric.value !== null && next && next.value !== null ? next.value - metric.value : null };
    });
    return {
      lens,
      label: LENS_DEFS[lens].label,
      moved: metrics.some((metric) => metric.delta !== null && metric.delta !== 0) || metrics.some((metric) => metric.before.status !== metric.after.status),
      note: reads ? null : 'A typed tender carries no records for this lens, so it is read on the same projects before and after.',
      metrics,
    };
  });
  return { day, level, scope: ref, tender, lenses, notes: after.scenarioNotes, written: false };
}
