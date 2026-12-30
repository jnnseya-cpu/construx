import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PREDICATES, type PredicateKey } from './predicates.ts';

/**
 * The fire safety rule registry, as delivered and not yet reviewed.
 *
 * `draft_rule_registry.json` is the seed that came with the specification,
 * byte for byte: fifty-eight rules covering FSA21 and the Fire Safety Order,
 * every FS22 regulation from 4 to 11, REP25 regulations 5 to 14, and the ten
 * construction and handover bridges. Its own header says it is
 * `DRAFT_NOT_APPROVED`, and every rule in it says
 * `DRAFT_REQUIRES_LEGAL_AND_TECHNICAL_REVIEW` with `production_activation:
 * false`.
 *
 * This module reads it as data, never as code: each rule is checked against
 * an allowlist of fields, predicates, deadline types, categories and trigger
 * names (FS-RIEE §8 — "no eval, no execution of text from downloads"). A rule
 * that fails the check is reported and left out of every evaluation; the
 * registry does not throw, so a bad edit to the file cannot stop the platform.
 *
 * Nothing here can publish a rule. Publication needs a named legal reviewer and
 * a named technical reviewer to sign the rule (§12.4), and that workflow is not
 * built — so every rule is DRAFT, every applicability it produces is labelled
 * advisory, and no rule holds any action.
 */

export const RULE_CATEGORIES = ['STATUTORY', 'STATUTORY_GUIDANCE', 'TECHNICAL_GUIDANCE', 'PLATFORM_BRIDGE_REVIEW_REQUIRED'] as const;
export type RuleCategory = (typeof RULE_CATEGORIES)[number];

/**
 * What a rule's applicability is decided by. A building predicate, or
 * REVIEW_REQUIRED where the rule's scope is a person's assessment (the FSO
 * core rules, the guidance, the construction bridges), or the one composite
 * the seed uses for the REP25 reg 14 box capacity.
 */
export const APPLIES = [...PREDICATES, 'REVIEW_REQUIRED', 'HIGH_RISE_OR_REP25_REQUIRED_BOX'] as const;
export type Applies = PredicateKey | 'REVIEW_REQUIRED' | 'HIGH_RISE_OR_REP25_REQUIRED_BOX';

export const DEADLINE_TYPES = [
  'CONTINUOUS',
  'PERIODIC',
  'INITIAL',
  'INITIAL_AND_ON_REVISION',
  'PERIODIC_AND_EVENT_REVIEW',
  'ON_CHANGE',
  'INITIAL_AND_ASAP_ON_CHANGE',
  'INITIAL_AND_REVIEW',
  'SIGNIFICANT_CHANGE',
  'ASAP_REASONABLE_ON_CHANGE',
  'ON_FAULT',
  'CONDITION_24H_ASAP',
  'ASAP_REASONABLE_ON_RESTORATION',
  'ON_CHECK',
  'ASAP_REASONABLE_ON_MOVEIN',
  'FIXED_COMMENCEMENT_PERIOD',
  'MATERIAL_CHANGE',
  'MOVEIN_AND_FIXED_COMMENCEMENT_PERIOD',
  'BEST_ENDEAVOURS_PERIOD',
  'CONTINUOUS_REASONABLE_ENDEAVOURS',
  'ON_IDENTIFICATION',
  'ON_REQUEST',
  'ON_ASSESSMENT',
  'ON_ASSESSMENT_AND_DISCUSSION',
  'CONSENT_AND_CHANNEL',
  'AUTHORITY_PAPER_CHANNEL',
  'REQUEST_DISCUSSION_STATEMENT_REVIEW_OR_CONSENT',
  'ASAP_REASONABLE_ON_AMENDMENT',
] as const;

export const ADDITIONAL_CONDITIONS = [
  'SIGNIFICANT_ACTUAL_WALL_CHANGE',
  'ACTUAL_LAYOUT_OR_KEY_EQUIPMENT_LOCATION_CHANGE',
  'ELIGIBLE_EQUIPMENT',
  'QUALIFYING_FAULT',
  'QUALIFYING_FAULT_AND_CANNOT_RECTIFY_WITHIN_24H',
  'QUALIFYING_REPORTED_CONDITION_AND_RECTIFIED',
  'MATERIAL_INSTRUCTION_CHANGE',
] as const;

/**
 * The trigger names the seed uses. They are the specification's semantic
 * events, not CONSTRUX event types: mapping each to the commands that produce
 * it is the work of the operational phases, and until then they are carried
 * as labels and never fired.
 */
export const TRIGGERS = [
  'authority.channel_verified',
  'building.layout.changed',
  'building.profile.verified',
  'building_evacuation_plan.approved',
  'building_evacuation_plan.reviewed',
  'consent.changed',
  'disclosure.dispatch_requested',
  'disclosure.status_changed',
  'document.approved',
  'door.access_attempted',
  'dutyholder.changed',
  'equipment.location.changed',
  'fire_asset.registered',
  'fire_equipment.fault_identified',
  'fire_equipment.forecast_changed',
  'fire_equipment.restored_verified',
  'fra.reviewed',
  'inspection.completed',
  'instructions.approved',
  'plan.approved',
  'representative.authority_verified',
  'resident.eligibility.changed',
  'resident.movein',
  'resident_delivery.recorded',
  'resident_evacuation.case_changed',
  'scheduler.tick',
  'secure_box.changed',
  'secure_box.contents_verified',
  'secure_box.installed',
  'signage.changed',
  'signage.defect_reported',
  'strategy.materially_changed',
  'wall.actual_changed',
  'wall_record.approved',
] as const;

const RULE_FIELDS = new Set([
  'key',
  'category',
  'source_url',
  'source_provision',
  'valid_from',
  'applies_predicate',
  'additional_condition',
  'deadline',
  'trigger_actions',
  'workflow',
  'evidence_requirements',
  'workflow_and_evidence',
  'dutyholder',
  'version',
  'status',
  'production_activation',
  'requires_human_verification',
]);
const DEADLINE_FIELDS = new Set(['type', 'period', 'anchor_date', 'anchor', 'condition_seconds', 'trigger_on_early_known_inability']);

/** The one status the seed may carry. A different one in the file is refused, not trusted. */
export const DRAFT_STATUS = 'DRAFT_REQUIRES_LEGAL_AND_TECHNICAL_REVIEW';

export type FireRule = {
  key: string;
  version: number;
  category: RuleCategory;
  provision: string;
  sourceUrl: string | null;
  validFrom: string | null;
  applies: Applies;
  additionalCondition: string | null;
  deadline: { type: string; period?: string; anchorDate?: string; anchor?: string; conditionSeconds?: number; triggerOnEarlyKnownInability?: boolean } | null;
  triggers: string[];
  workflow: string;
  evidence: string;
  dutyholder: string | null;
  status: typeof DRAFT_STATUS;
};

export type RuleProblem = { key: string; message: string };

export type Registry = {
  schemaVersion: string;
  status: string;
  researchDate: string;
  notice: string;
  /** sha256 of the file as read: the identity of this rule set on every evaluation. */
  contentHash: string;
  rules: FireRule[];
  problems: RuleProblem[];
};

const LEGISLATION = /^https:\/\/www\.legislation\.gov\.uk\/uksi\/\d{4}\/\d+\/(regulation\/\d+|part\/\d+)$/;
const RULE_KEY = /^[A-Z0-9]+(-[A-Z0-9]+)+$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DURATION = /^P\d+[DMY]$/;

function str(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Check one rule against the allowlists. Returns the rule, or the reasons it was refused. */
export function checkRule(raw: unknown): { rule: FireRule } | { problems: string[] } {
  const problems: string[] = [];
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { problems: ['not an object'] };
  const r = raw as Record<string, unknown>;
  for (const field of Object.keys(r)) if (!RULE_FIELDS.has(field)) problems.push(`unknown field ${field}`);
  if (!str(r.key) || !RULE_KEY.test(r.key)) problems.push('key: upper-case words joined by hyphens');
  if (!Number.isSafeInteger(r.version) || (r.version as number) < 1) problems.push('version: a whole number from 1');
  if (!(RULE_CATEGORIES as readonly unknown[]).includes(r.category)) problems.push(`category: one of ${RULE_CATEGORIES.join(', ')}`);
  if (!str(r.source_provision)) problems.push('source_provision: required');
  if (r.source_url !== undefined && !(str(r.source_url) && LEGISLATION.test(r.source_url))) problems.push('source_url: a legislation.gov.uk regulation or part');
  if (r.valid_from !== undefined && !(str(r.valid_from) && ISO_DATE.test(r.valid_from))) problems.push('valid_from: YYYY-MM-DD');
  if (!(APPLIES as readonly unknown[]).includes(r.applies_predicate)) problems.push(`applies_predicate: one of ${APPLIES.join(', ')}`);
  if (r.additional_condition !== undefined && r.additional_condition !== null && !(ADDITIONAL_CONDITIONS as readonly unknown[]).includes(r.additional_condition)) problems.push('additional_condition: not in the allowlist');
  if (r.status !== DRAFT_STATUS) problems.push(`status: must be ${DRAFT_STATUS}; nothing in the seed may claim to be reviewed`);
  if (r.production_activation !== false) problems.push('production_activation: must be false');
  if (r.requires_human_verification !== true) problems.push('requires_human_verification: must be true');
  if (r.dutyholder !== undefined && r.dutyholder !== 'RESPONSIBLE_PERSON') problems.push('dutyholder: RESPONSIBLE_PERSON');

  const triggers = r.trigger_actions;
  if (triggers !== undefined) {
    if (!Array.isArray(triggers) || triggers.length === 0) problems.push('trigger_actions: a non-empty list');
    else for (const t of triggers) if (!(TRIGGERS as readonly unknown[]).includes(t)) problems.push(`trigger_actions: ${String(t)} is not a known trigger`);
  }

  let deadline: FireRule['deadline'] = null;
  if (r.deadline !== undefined) {
    const d = r.deadline as Record<string, unknown>;
    if (typeof d !== 'object' || d === null) problems.push('deadline: an object');
    else {
      for (const field of Object.keys(d)) if (!DEADLINE_FIELDS.has(field)) problems.push(`deadline: unknown field ${field}`);
      if (!(DEADLINE_TYPES as readonly unknown[]).includes(d.type)) problems.push(`deadline.type: ${String(d.type)} is not a known type`);
      if (d.period !== undefined && !(str(d.period) && ISO_DURATION.test(d.period))) problems.push('deadline.period: an ISO 8601 duration such as P3M');
      if (d.anchor_date !== undefined && !(str(d.anchor_date) && ISO_DATE.test(d.anchor_date))) problems.push('deadline.anchor_date: YYYY-MM-DD');
      if (d.condition_seconds !== undefined && d.condition_seconds !== 86_400) problems.push('deadline.condition_seconds: 86400 is the only reviewed window');
      deadline = {
        type: String(d.type),
        ...(d.period !== undefined ? { period: String(d.period) } : {}),
        ...(d.anchor_date !== undefined ? { anchorDate: String(d.anchor_date) } : {}),
        ...(d.anchor !== undefined ? { anchor: String(d.anchor) } : {}),
        ...(d.condition_seconds !== undefined ? { conditionSeconds: Number(d.condition_seconds) } : {}),
        ...(d.trigger_on_early_known_inability !== undefined ? { triggerOnEarlyKnownInability: d.trigger_on_early_known_inability === true } : {}),
      };
    }
  }

  const combined = str(r.workflow_and_evidence) ? r.workflow_and_evidence : null;
  const workflow = str(r.workflow) ? r.workflow : combined;
  const evidence = str(r.evidence_requirements) ? r.evidence_requirements : combined;
  if (!workflow || !evidence) problems.push('workflow and evidence: required, together or apart');

  if (problems.length > 0) return { problems };
  return {
    rule: {
      key: r.key as string,
      version: r.version as number,
      category: r.category as RuleCategory,
      provision: r.source_provision as string,
      sourceUrl: (r.source_url as string | undefined) ?? null,
      validFrom: (r.valid_from as string | undefined) ?? null,
      applies: r.applies_predicate as Applies,
      additionalCondition: (r.additional_condition as string | null | undefined) ?? null,
      deadline,
      triggers: (triggers as string[] | undefined) ?? [],
      workflow: workflow!,
      evidence: evidence!,
      dutyholder: (r.dutyholder as string | undefined) ?? null,
      status: DRAFT_STATUS,
    },
  };
}

/** Read and check a registry document. Pure over its input, so a test can hand it a broken one. */
export function parseRegistry(text: string): Registry {
  const contentHash = `sha256:${createHash('sha256').update(text).digest('hex')}`;
  let document: Record<string, unknown>;
  try {
    document = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { schemaVersion: 'unreadable', status: 'UNREADABLE', researchDate: '', notice: '', contentHash, rules: [], problems: [{ key: '(file)', message: 'not valid JSON' }] };
  }
  const rules: FireRule[] = [];
  const problems: RuleProblem[] = [];
  const seen = new Set<string>();
  const list = Array.isArray(document.rules) ? document.rules : [];
  if (!Array.isArray(document.rules)) problems.push({ key: '(file)', message: 'rules: a list' });
  for (const raw of list) {
    const key = typeof (raw as { key?: unknown })?.key === 'string' ? (raw as { key: string }).key : '(no key)';
    const checked = checkRule(raw);
    if ('problems' in checked) {
      for (const message of checked.problems) problems.push({ key, message });
      continue;
    }
    const identity = `${checked.rule.key}@${checked.rule.version}`;
    if (seen.has(identity)) {
      problems.push({ key, message: `duplicate rule ${identity}` });
      continue;
    }
    seen.add(identity);
    rules.push(checked.rule);
  }
  return {
    schemaVersion: String(document.schema_version ?? ''),
    status: String(document.status ?? ''),
    researchDate: String(document.research_date ?? ''),
    notice: String(document.notice ?? ''),
    contentHash,
    rules,
    problems,
  };
}

let cached: Registry | undefined;

/** The registry shipped with this build, read once. */
export function draftRegistry(): Registry {
  cached ??= parseRegistry(readFileSync(new URL('./draft_rule_registry.json', import.meta.url), 'utf8'));
  return cached;
}
