/**
 * The statutory building predicates of the fire safety regime, decided from
 * verified facts in three-valued logic.
 *
 * Pure: no ledger, no clock unless one is passed, no network, no AI. The same
 * facts and the same date always give the same answer, which is what lets a
 * decision be replayed and checked later.
 *
 * Three values, not two. YES and NO are answers; UNKNOWN means a fact the
 * answer depends on has not been verified. The connectives are Kleene's: NO
 * AND UNKNOWN is NO, YES OR UNKNOWN is YES, and everything else that touches
 * UNKNOWN stays UNKNOWN. **Unknown is never treated as no.** A building whose
 * height nobody has measured is not exempt from the high-rise duties; it is a
 * building whose height needs measuring.
 *
 * What these predicates are, and what they are not:
 *
 * - They say whether a *building* meets the statutory description a group of
 *   duties is written against: FSA21 s.1 scope, and the FS22 and REP25
 *   thresholds. They do not say who the Responsible Person is, whether any one
 *   person holds a duty, or whether anybody has complied.
 * - FS22 "high-rise" is not the Building Safety Act's "higher-risk building";
 *   the two are separate tests with separate exemptions and the platform never
 *   aliases one to the other.
 * - A NO is a NO for that particular rule on that date. A building outside
 *   FSA_SCOPE may still be premises the Fire Safety Order applies to.
 *
 * The logic and the thresholds follow the reference classifier delivered with
 * the CONSTRUX fire safety specification (FS-RIEE v1.0, §3) and every fixture
 * in it is a test here. Neither the specification nor this code has been
 * reviewed by a qualified lawyer or fire engineer; see
 * `docs/fire-safety/assumptions.md`.
 */

export type Tri = 'YES' | 'NO' | 'UNKNOWN';

export const JURISDICTIONS = ['ENGLAND', 'WALES', 'SCOTLAND', 'NORTHERN_IRELAND', 'OTHER'] as const;
export type Jurisdiction = (typeof JURISDICTIONS)[number];

export const EVACUATION_STRATEGIES = ['SIMULTANEOUS', 'STAY_PUT', 'OTHER'] as const;
export type EvacuationStrategy = (typeof EVACUATION_STRATEGIES)[number];

/**
 * The facts the predicates read. `null` is "not verified", and it is a
 * different thing from zero or false: zero homes is a verified fact about a
 * commercial building, and a null count is a survey nobody has done.
 *
 * Heights are whole millimetres, never metres: 11,000 mm and 11,001 mm fall on
 * opposite sides of a statutory threshold, and a floating-point metre cannot be
 * trusted to keep them apart.
 */
export type BuildingFacts = {
  jurisdiction: Jurisdiction | null;
  domesticPremisesCount: number | null;
  topStoreyHeightMm: number | null;
  qualifyingStoreys: number | null;
  sharedEvacuationCommonParts: boolean | null;
  excluded2022: boolean | null;
  excluded2025: boolean | null;
  evacuationStrategy: EvacuationStrategy | null;
  fsoApplicable: boolean | null;
};

export const PREDICATES = ['FSA_SCOPE', 'BASE_INFO', 'DOOR_CHECKS', 'HIGH_RISE', 'SPECIFIED_REP'] as const;
export type PredicateKey = (typeof PREDICATES)[number];

export const PREDICATE_LABELS: Record<PredicateKey, string> = {
  FSA_SCOPE: 'Fire Safety Act 2021 scope (structure, external walls, flat entrance doors)',
  BASE_INFO: 'FS22 resident information (regs 9 and 10(1)–(3))',
  DOOR_CHECKS: 'FS22 fire door checks (reg 10(4)–(8)), over 11 m',
  HIGH_RISE: 'FS22 high-rise duties (regs 4–8 and 11), 18 m or seven storeys',
  SPECIFIED_REP: 'REP25 residential evacuation plans',
};

/** The same predicates, short enough for a badge. */
export const PREDICATE_SHORT_LABELS: Record<PredicateKey, string> = {
  FSA_SCOPE: 'Fire Safety Act 2021 scope',
  BASE_INFO: 'FS22 resident information',
  DOOR_CHECKS: 'FS22 fire door checks (over 11 m)',
  HIGH_RISE: 'FS22 high-rise (18 m or 7 storeys)',
  SPECIFIED_REP: 'REP25 residential evacuation plans',
};

/** Each fact a profile records, as a person would name it. */
export const FACT_LABELS: Record<keyof BuildingFacts, string> = {
  jurisdiction: 'Jurisdiction',
  domesticPremisesCount: 'Sets of domestic premises',
  topStoreyHeightMm: 'Top storey height (mm)',
  qualifyingStoreys: 'Qualifying storeys',
  sharedEvacuationCommonParts: 'Common parts used for evacuation',
  excluded2022: 'Excluded from FS22',
  excluded2025: 'Excluded from REP25',
  evacuationStrategy: 'Evacuation strategy',
  fsoApplicable: 'Fire Safety Order applies',
};

/** What a screen needs to name the predicates and facts, published with every read. */
export const LABELS = {
  predicates: PREDICATE_LABELS,
  predicatesShort: PREDICATE_SHORT_LABELS,
  facts: FACT_LABELS,
  /** What decides a rule that no single predicate does. */
  decidedBy: {
    REVIEW_REQUIRED: 'A person’s assessment',
    HIGH_RISE_OR_REP25_REQUIRED_BOX: 'FS22 high-rise, or REP25 where the fire and rescue authority asks for paper and there is no box',
  },
} as const;

/** Commencement dates, as calendar dates in the jurisdiction. Reviewed with the rules, never edited alone. */
export const COMMENCEMENT = {
  FSA_ENGLAND: '2022-05-16',
  FSA_WALES: '2021-10-01',
  FS22: '2023-01-23',
  REP25: '2026-04-06',
} as const;

/** One condition the answer rested on, with the value it took. */
export type Condition = {
  code: string;
  label: string;
  value: Tri;
  /** Set on a leaf whose value is UNKNOWN because a fact is unverified: the fact to verify. */
  fact?: keyof BuildingFacts;
};

type Expr =
  | { kind: 'leaf'; condition: Condition }
  | { kind: 'and' | 'or'; items: Expr[] }
  | { kind: 'not'; item: Expr; code: string; label: string };

export type PredicateResult = {
  key: PredicateKey;
  value: Tri;
  /** The leaves, in the order the rule states them, each with its value. */
  conditions: Condition[];
  /** The facts that, once verified, would settle an UNKNOWN. Empty when the answer is known. */
  factsToVerify: Array<keyof BuildingFacts>;
};

export type Classification = {
  asOf: string;
  predicates: Record<PredicateKey, PredicateResult>;
};

// --- Three-valued logic ------------------------------------------------------------------

export function and(...items: Tri[]): Tri {
  if (items.includes('NO')) return 'NO';
  return items.includes('UNKNOWN') ? 'UNKNOWN' : 'YES';
}

export function or(...items: Tri[]): Tri {
  if (items.includes('YES')) return 'YES';
  return items.includes('UNKNOWN') ? 'UNKNOWN' : 'NO';
}

export function not(item: Tri): Tri {
  return item === 'YES' ? 'NO' : item === 'NO' ? 'YES' : 'UNKNOWN';
}

function tri(value: boolean | null): Tri {
  return value === null ? 'UNKNOWN' : value ? 'YES' : 'NO';
}

function evaluate(expr: Expr): Tri {
  if (expr.kind === 'leaf') return expr.condition.value;
  if (expr.kind === 'not') return not(evaluate(expr.item));
  const values = expr.items.map(evaluate);
  return expr.kind === 'and' ? and(...values) : or(...values);
}

function leaves(expr: Expr): Condition[] {
  if (expr.kind === 'leaf') return [expr.condition];
  if (expr.kind === 'not') {
    const inner = leaves(expr.item);
    // A negated leaf is reported as the condition it states ("not excluded"),
    // with its own value, so the reason reads the way the rule is written.
    return inner.map((condition) => ({ ...condition, code: expr.code, label: expr.label, value: not(condition.value) }));
  }
  return expr.items.flatMap(leaves);
}

/**
 * The facts worth verifying to settle an UNKNOWN.
 *
 * Only the unknown leaves that could still change the answer: in an AND that
 * is already NO nothing else matters, and in an OR that is already YES nothing
 * else matters, so neither asks for a survey that cannot change the outcome.
 */
function decisiveUnknowns(expr: Expr): Array<keyof BuildingFacts> {
  const value = evaluate(expr);
  if (value !== 'UNKNOWN') return [];
  if (expr.kind === 'leaf') return expr.condition.fact ? [expr.condition.fact] : [];
  if (expr.kind === 'not') return decisiveUnknowns(expr.item);
  return [...new Set(expr.items.flatMap(decisiveUnknowns))];
}

// --- Validation ----------------------------------------------------------------------------

export class FactError extends Error {
  readonly field: keyof BuildingFacts;
  constructor(field: keyof BuildingFacts, message: string) {
    super(`${field}: ${message}`);
    this.field = field;
  }
}

function count(value: unknown, field: keyof BuildingFacts): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new FactError(field, 'A verified whole number, not negative, or null where not yet verified');
  }
  return value;
}

function flag(value: unknown, field: keyof BuildingFacts): boolean | null {
  if (value === null) return null;
  if (typeof value !== 'boolean') throw new FactError(field, 'true, false, or null where not yet verified');
  return value;
}

/**
 * Check a set of facts before it is classified or stored.
 *
 * Refuses rather than coerces. A height of 11.001 is refused, not rounded to
 * 11 — the unit is the millimetre and a fractional millimetre means somebody
 * typed metres. The string "false" is refused, not read as false.
 */
export function checkFacts(input: Record<string, unknown>): BuildingFacts {
  const jurisdiction = input.jurisdiction ?? null;
  if (jurisdiction !== null && !(JURISDICTIONS as readonly unknown[]).includes(jurisdiction)) {
    throw new FactError('jurisdiction', `One of ${JURISDICTIONS.join(', ')}, or null where not yet verified`);
  }
  const strategy = input.evacuationStrategy ?? null;
  if (strategy !== null && !(EVACUATION_STRATEGIES as readonly unknown[]).includes(strategy)) {
    throw new FactError('evacuationStrategy', `One of ${EVACUATION_STRATEGIES.join(', ')}, or null where not yet verified`);
  }
  return {
    jurisdiction: jurisdiction as Jurisdiction | null,
    domesticPremisesCount: count(input.domesticPremisesCount ?? null, 'domesticPremisesCount'),
    topStoreyHeightMm: count(input.topStoreyHeightMm ?? null, 'topStoreyHeightMm'),
    qualifyingStoreys: count(input.qualifyingStoreys ?? null, 'qualifyingStoreys'),
    sharedEvacuationCommonParts: flag(input.sharedEvacuationCommonParts ?? null, 'sharedEvacuationCommonParts'),
    excluded2022: flag(input.excluded2022 ?? null, 'excluded2022'),
    excluded2025: flag(input.excluded2025 ?? null, 'excluded2025'),
    evacuationStrategy: strategy as EvacuationStrategy | null,
    fsoApplicable: flag(input.fsoApplicable ?? null, 'fsoApplicable'),
  };
}

// --- Dates -----------------------------------------------------------------------------------

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Today's calendar date in England, which is the calendar the regime's dates are written in. */
export function londonDate(now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const part = (type: string) => parts.find((p) => p.type === type)!.value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}

function onOrAfter(date: string, commencement: string): Tri {
  // ISO calendar dates compare correctly as strings.
  return date >= commencement ? 'YES' : 'NO';
}

// --- The predicates -------------------------------------------------------------------------

function leaf(code: string, label: string, value: Tri, fact?: keyof BuildingFacts): Expr {
  return { kind: 'leaf', condition: fact && value === 'UNKNOWN' ? { code, label, value, fact } : { code, label, value } };
}

function isValue<T>(value: T | null, expected: T): Tri {
  return value === null ? 'UNKNOWN' : value === expected ? 'YES' : 'NO';
}

function atLeast(value: number | null, threshold: number): Tri {
  return value === null ? 'UNKNOWN' : value >= threshold ? 'YES' : 'NO';
}

function over(value: number | null, threshold: number): Tri {
  return value === null ? 'UNKNOWN' : value > threshold ? 'YES' : 'NO';
}

function expressions(facts: BuildingFacts, asOf: string): Record<PredicateKey, Expr> {
  const england = leaf('ENGLAND', 'The building is in England', isValue(facts.jurisdiction, 'ENGLAND'), 'jurisdiction');
  const wales = leaf('WALES', 'The building is in Wales', isValue(facts.jurisdiction, 'WALES'), 'jurisdiction');
  const multi = leaf('TWO_OR_MORE_HOMES', 'Two or more sets of domestic premises', atLeast(facts.domesticPremisesCount, 2), 'domesticPremisesCount');
  const over11 = leaf('OVER_11000_MM', 'Top storey more than 11,000 mm above ground', over(facts.topStoreyHeightMm, 11_000), 'topStoreyHeightMm');
  const at18 = leaf('AT_LEAST_18000_MM', 'Top storey at least 18,000 mm above ground', atLeast(facts.topStoreyHeightMm, 18_000), 'topStoreyHeightMm');
  const seven = leaf('SEVEN_OR_MORE_STOREYS', 'At least seven qualifying storeys', atLeast(facts.qualifyingStoreys, 7), 'qualifyingStoreys');

  const fsaCommenced: Expr = {
    kind: 'or',
    items: [
      { kind: 'and', items: [england, leaf('FSA_IN_FORCE_ENGLAND', `On or after ${COMMENCEMENT.FSA_ENGLAND} (FSA21 s.1, England)`, onOrAfter(asOf, COMMENCEMENT.FSA_ENGLAND))] },
      { kind: 'and', items: [wales, leaf('FSA_IN_FORCE_WALES', `On or after ${COMMENCEMENT.FSA_WALES} (FSA21 s.1, Wales)`, onOrAfter(asOf, COMMENCEMENT.FSA_WALES))] },
    ],
  };

  const e22: Expr = {
    kind: 'and',
    items: [
      england,
      leaf('FS22_IN_FORCE', `On or after ${COMMENCEMENT.FS22} (FS22 in force)`, onOrAfter(asOf, COMMENCEMENT.FS22)),
      { kind: 'not', item: leaf('EXCLUDED_2022', 'Excluded from FS22', tri(facts.excluded2022), 'excluded2022'), code: 'NOT_EXCLUDED_2022', label: 'Not excluded from FS22' },
    ],
  };

  const e25: Expr = {
    kind: 'and',
    items: [
      england,
      leaf('REP25_IN_FORCE', `On or after ${COMMENCEMENT.REP25} (REP25 in force)`, onOrAfter(asOf, COMMENCEMENT.REP25)),
      { kind: 'not', item: leaf('EXCLUDED_2025', 'Excluded from REP25', tri(facts.excluded2025), 'excluded2025'), code: 'NOT_EXCLUDED_2025', label: 'Not excluded from REP25' },
    ],
  };

  return {
    FSA_SCOPE: {
      kind: 'and',
      items: [
        { kind: 'or', items: [england, wales] },
        multi,
        leaf('FSO_APPLIES', 'The Fire Safety Order applies to the premises (verified separately)', tri(facts.fsoApplicable), 'fsoApplicable'),
        fsaCommenced,
      ],
    },
    BASE_INFO: {
      kind: 'and',
      items: [e22, multi, leaf('SHARED_EVACUATION_COMMON_PARTS', 'Common parts used for evacuation', tri(facts.sharedEvacuationCommonParts), 'sharedEvacuationCommonParts')],
    },
    DOOR_CHECKS: { kind: 'and', items: [e22, multi, over11] },
    HIGH_RISE: { kind: 'and', items: [e22, multi, { kind: 'or', items: [at18, seven] }] },
    SPECIFIED_REP: {
      kind: 'and',
      items: [
        e25,
        multi,
        {
          kind: 'or',
          items: [
            at18,
            seven,
            { kind: 'and', items: [over11, leaf('SIMULTANEOUS', 'Simultaneous evacuation strategy', isValue(facts.evacuationStrategy, 'SIMULTANEOUS'), 'evacuationStrategy')] },
          ],
        },
      ],
    },
  };
}

function uniqueLeaves(expr: Expr): Condition[] {
  const seen = new Set<string>();
  return leaves(expr).filter((condition) => (seen.has(condition.code) ? false : (seen.add(condition.code), true)));
}

/** Classify a building on a date. `asOf` is a calendar date in England, YYYY-MM-DD. */
export function classify(facts: BuildingFacts, asOf: string): Classification {
  if (!ISO_DATE.test(asOf) || Number.isNaN(Date.parse(`${asOf}T00:00:00Z`))) throw new Error(`asOf: a calendar date, YYYY-MM-DD (was ${asOf})`);
  const exprs = expressions(facts, asOf);
  const predicates = {} as Record<PredicateKey, PredicateResult>;
  for (const key of PREDICATES) {
    const expr = exprs[key];
    predicates[key] = { key, value: evaluate(expr), conditions: uniqueLeaves(expr), factsToVerify: decisiveUnknowns(expr) };
  }
  return { asOf, predicates };
}

/** The bare values, the shape the reference fixtures are written in. */
export function values(classification: Classification): Record<PredicateKey, Tri> {
  return Object.fromEntries(PREDICATES.map((key) => [key, classification.predicates[key].value])) as Record<PredicateKey, Tri>;
}

// --- Operational state ----------------------------------------------------------------------

export const DUTY_SCOPES = ['ACTUAL', 'FUTURE', 'UNCERTAIN'] as const;
export type DutyScope = (typeof DUTY_SCOPES)[number];

export type OperationalState = 'NOT_APPLICABLE_TO_THIS_RULE' | 'REVIEW_REQUIRED' | 'FORECAST_READINESS' | 'ASSESS_ACTUAL_DUTYHOLDER';

/**
 * What a predicate means for the work, given whether the duties are live.
 *
 * A building that meets the description but is not yet occupied — a proposed
 * new build — gets readiness work, never an overdue legal duty. A building
 * whose answer is unknown, or whose duty scope is uncertain, gets a review.
 * Who the Responsible Person is stays a separate, human question in every case.
 */
export function operationalState(predicate: Tri, scope: DutyScope): OperationalState {
  if (predicate === 'NO') return 'NOT_APPLICABLE_TO_THIS_RULE';
  if (predicate === 'UNKNOWN' || scope === 'UNCERTAIN') return 'REVIEW_REQUIRED';
  return scope === 'FUTURE' ? 'FORECAST_READINESS' : 'ASSESS_ACTUAL_DUTYHOLDER';
}

// --- FS22 reg 7(3) reporting condition --------------------------------------------------------

export const REPORT_WINDOW_SECONDS = 86_400;

export type ReportCondition = 'REPORT_REQUIRED' | 'MONITOR_REPAIR' | 'REPAIRED_WITHIN_WINDOW_REVIEW_NO_REPORT' | 'BOUNDARY_REVIEW';

/**
 * Whether the FS22 reg 7(3) reporting condition is met for a fault, from the
 * seconds elapsed since it was identified.
 *
 * This is a scheduling condition, not a finding of breach. Twenty-four hours is
 * the condition under which a report is required, not a permitted outage:
 * the moment it is known that the fault cannot be rectified within the window,
 * the report is required, whatever the clock says. A repair at exactly 24 hours
 * goes to a person to decide, because whether "within" includes the boundary is
 * a legal question the code does not answer by default.
 */
export function reportCondition(elapsedSeconds: number, knownCannotRectifyInWindow = false, verifiedRestoredElapsedSeconds: number | null = null): ReportCondition {
  if (knownCannotRectifyInWindow) return 'REPORT_REQUIRED';
  if (verifiedRestoredElapsedSeconds !== null) {
    if (verifiedRestoredElapsedSeconds < REPORT_WINDOW_SECONDS) return 'REPAIRED_WITHIN_WINDOW_REVIEW_NO_REPORT';
    if (verifiedRestoredElapsedSeconds === REPORT_WINDOW_SECONDS) return 'BOUNDARY_REVIEW';
    return 'REPORT_REQUIRED';
  }
  return elapsedSeconds >= REPORT_WINDOW_SECONDS ? 'REPORT_REQUIRED' : 'MONITOR_REPAIR';
}
