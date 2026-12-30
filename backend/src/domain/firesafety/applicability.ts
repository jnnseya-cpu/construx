import { and, operationalState, or, type Classification, type DutyScope, type Tri } from './predicates.ts';
import { draftRegistry, type Applies, type FireRule, type Registry } from './registry.ts';

/**
 * What each rule in the registry would mean for one building, from its
 * classified position.
 *
 * The states are FS-RIEE §12.1's first four, the ones a classification alone
 * can decide:
 *
 * - `NOT_APPLICABLE` — the rule's predicate is NO on the verified facts, or
 *   the rule is not yet in force on the date asked about.
 * - `APPLICABILITY_UNKNOWN` — a fact the predicate depends on is unverified,
 *   the duty scope is uncertain, or the rule's scope is a person's assessment
 *   (the Fire Safety Order core, the guidance, the construction bridges).
 * - `FORECAST` — the predicate is YES on a proposed building, or one whose
 *   duties are in the future: readiness work, never an overdue duty.
 * - `ACTIVE_PENDING` — the predicate is YES and the duties are live. Who holds
 *   the duty, and whether it is met, are questions for the operational record,
 *   which this build does not yet keep.
 *
 * **Every row is advisory.** Every rule is a draft that no qualified person has
 * reviewed, and the result says so on every row rather than once at the top,
 * so that no row can be copied out of context and read as a legal position.
 * There is deliberately no overall score: a building is never "compliant" here.
 */

export const OBLIGATION_STATES = ['NOT_APPLICABLE', 'APPLICABILITY_UNKNOWN', 'FORECAST', 'ACTIVE_PENDING'] as const;
export type ObligationState = (typeof OBLIGATION_STATES)[number];

export type RuleApplicability = {
  key: string;
  version: number;
  category: FireRule['category'];
  provision: string;
  sourceUrl: string | null;
  applies: Applies;
  predicate: Tri | null;
  state: ObligationState;
  reason: string;
  /** Set where the rule bites only on an event (a fault, a material change): the condition, as the rule states it. */
  onlyWhen: string | null;
  deadlineType: string | null;
  workflow: string;
  evidence: string;
  ruleStatus: FireRule['status'];
  advisory: true;
};

export type Applicability = {
  ruleSet: { contentHash: string; status: string; researchDate: string; rules: number; refused: number };
  counts: Record<ObligationState, number>;
  rules: RuleApplicability[];
};

function predicateFor(applies: Applies, classification: Classification): Tri | null {
  if (applies === 'REVIEW_REQUIRED') return null;
  if (applies === 'HIGH_RISE_OR_REP25_REQUIRED_BOX') {
    // REP25 reg 10(4): a box is required outside FS22 high-rise only where the
    // fire and rescue authority asks for paper and there is no box — a fact the
    // profile does not hold. So a specified-REP building that is not high-rise
    // is UNKNOWN until that choice is recorded, never NO.
    return or(classification.predicates.HIGH_RISE.value, and(classification.predicates.SPECIFIED_REP.value, 'UNKNOWN'));
  }
  return classification.predicates[applies].value;
}

const PURPOSE_REASON = {
  CURRENT: 'on the verified current profile',
  PROPOSED: 'on the verified proposed profile',
} as const;

export function evaluateRules(
  classification: Classification,
  dutyScope: DutyScope,
  purpose: 'CURRENT' | 'PROPOSED',
  registry: Registry = draftRegistry(),
): Applicability {
  // A proposed building's duties are in the future whatever scope was entered:
  // nobody owes a statutory duty for a building that does not yet exist.
  const scope: DutyScope = purpose === 'PROPOSED' && dutyScope === 'ACTUAL' ? 'FUTURE' : dutyScope;
  const counts = { NOT_APPLICABLE: 0, APPLICABILITY_UNKNOWN: 0, FORECAST: 0, ACTIVE_PENDING: 0 };
  const rules = registry.rules.map((rule): RuleApplicability => {
    const predicate = predicateFor(rule.applies, classification);
    let state: ObligationState;
    let reason: string;
    if (rule.validFrom && classification.asOf < rule.validFrom) {
      state = 'NOT_APPLICABLE';
      reason = `Not in force until ${rule.validFrom}`;
    } else if (predicate === null) {
      state = 'APPLICABILITY_UNKNOWN';
      reason = 'Whether this applies is a competent person’s assessment, not a threshold the profile can decide';
    } else {
      const operational = operationalState(predicate, scope);
      if (operational === 'NOT_APPLICABLE_TO_THIS_RULE') {
        state = 'NOT_APPLICABLE';
        reason = `${rule.applies} is NO ${PURPOSE_REASON[purpose]}`;
      } else if (operational === 'REVIEW_REQUIRED') {
        state = 'APPLICABILITY_UNKNOWN';
        reason = predicate === 'UNKNOWN' ? `${rule.applies} is UNKNOWN: a fact it depends on is not verified` : 'The duty scope is recorded as uncertain';
      } else if (operational === 'FORECAST_READINESS') {
        state = 'FORECAST';
        reason = `${rule.applies} is YES ${PURPOSE_REASON[purpose]}; the duties are in the future, so this is readiness work`;
      } else {
        state = 'ACTIVE_PENDING';
        reason = `${rule.applies} is YES ${PURPOSE_REASON[purpose]}; who holds the duty and whether it is met are for the Responsible Person`;
      }
    }
    counts[state] += 1;
    return {
      key: rule.key,
      version: rule.version,
      category: rule.category,
      provision: rule.provision,
      sourceUrl: rule.sourceUrl,
      applies: rule.applies,
      predicate,
      state,
      reason,
      onlyWhen: rule.additionalCondition,
      deadlineType: rule.deadline?.type ?? null,
      workflow: rule.workflow,
      evidence: rule.evidence,
      ruleStatus: rule.status,
      advisory: true,
    };
  });
  return {
    ruleSet: { contentHash: registry.contentHash, status: registry.status, researchDate: registry.researchDate, rules: registry.rules.length, refused: registry.problems.length },
    counts,
    rules,
  };
}
