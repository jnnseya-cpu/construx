import { ForbiddenError } from '../core/errors.ts';
import type { LifecyclePhase } from '../lifecycle/phases.ts';
import type { AuthContext } from './auth.ts';
import type { CapabilityArea, PermissionCode, Role } from './roles.ts';
import { accountLayerFor, rolesAllow } from './roles.ts';
import { grantsAllow } from './customroles.ts';
import { requiredScope, scopesAllow } from './scopes.ts';
import { noteDisclosure } from './disclosure.ts';

/**
 * Attribute-based access control, evaluated after RBAC and scopes.
 *
 * Decision order is mandatory and fail-closed:
 *   1. Authenticate  2. RBAC  3. Scopes  4. ABAC  5. Final decision
 * Any missing required attribute, any evaluation error, and any explicit deny
 * results in a deny. Least privilege always wins.
 */

export type DataSensitivity = 'PUBLIC' | 'INTERNAL' | 'SAFETY_L2' | 'COMMERCIAL_L3' | 'LEGAL_L4';

export type AccessAttributes = {
  tenantId: string;
  projectId?: string;
  packageId?: string;
  lifecyclePhase?: LifecyclePhase;
  dataSensitivity?: DataSensitivity;
  /** Party the record belongs to — used to keep suppliers inside their own lane. */
  ownerPartyId?: string;
  /** True when the record has been approved/published (regulator visibility gate). */
  published?: boolean;
};

export type AccessDecision = {
  decision: 'ALLOW' | 'DENY' | 'REDACT';
  policyId: string;
  reason?: string;
};

/** Roles cleared for Legal-L4 (contract text, claims strategy, disputes). */
const LEGAL_L4_ROLES = new Set<Role>(['OWNER', 'EPC', 'QS', 'PM', 'ENTERPRISE_ADMIN']);
/**
 * Roles cleared for Commercial-L3 (prices, margins, bid comparisons).
 *
 * `COMMERCIAL_MANAGER` belongs here and was missing. The omission was invisible
 * for as long as a Commercial-L3 *read* did not actually refuse — the gate
 * returned REDACT and nothing acted on it — so the person whose whole function
 * is the commercial position was excluded from it on paper and admitted in
 * practice. Once the gate started refusing, every commercial screen refused the
 * commercial manager, which is how the gap surfaced.
 */
const COMMERCIAL_L3_ROLES = new Set<Role>(['OWNER', 'EPC', 'QS', 'PM', 'ENTERPRISE_ADMIN', 'COMMERCIAL_MANAGER']);

/**
 * Whether these roles are cleared for a classification.
 *
 * Exported so a projection that filters restricted records out of a list reads
 * the same two sets the access decision below reads. A second list of cleared
 * roles kept beside these is a second answer to the same question, and the two
 * diverge the first time either is edited.
 */
export function clearedFor(roles: readonly Role[], sensitivity: DataSensitivity): boolean {
  const cleared = sensitivity === 'LEGAL_L4' ? roles.some((role) => LEGAL_L4_ROLES.has(role)) : sensitivity === 'COMMERCIAL_L3' ? roles.some((role) => COMMERCIAL_L3_ROLES.has(role)) : true;
  // A projection that lets restricted records through has disclosed them.
  if (cleared) noteDisclosure(sensitivity);
  return cleared;
}

/**
 * The same two sets, in the shape the permission matrix publishes.
 *
 * A console that knows a record type is Commercial-L3 and knows its role is not
 * cleared for it can withhold the read without asking — which is what it already
 * does for the capability area. Read from the sets above rather than restated,
 * so the published answer and the enforced one cannot drift. Publishing widens
 * nothing: a client that ignores it is still refused here.
 */
export const SENSITIVITY_CLEARANCE: Readonly<Partial<Record<DataSensitivity, readonly Role[]>>> = {
  LEGAL_L4: [...LEGAL_L4_ROLES],
  COMMERCIAL_L3: [...COMMERCIAL_L3_ROLES],
};

/**
 * Phases in which a capability area may be written. Writing a tender estimate
 * during O&M, or field progress before award, indicates a process error.
 */
export const WRITE_PHASE_GATES: Partial<Record<CapabilityArea, LifecyclePhase[]>> = {
  BOQ_TAKEOFF: ['CONCEPT', 'DESIGN', 'TENDER'],
  ESTIMATE_TENDER: ['CONCEPT', 'DESIGN', 'TENDER'],
  PROCUREMENT_AWARD: ['TENDER', 'CONSTRUCTION'],
  FIELD_EXECUTION: ['CONSTRUCTION', 'COMMISSIONING'],
  QUALITY_COMMISSIONING: ['CONSTRUCTION', 'COMMISSIONING', 'HANDOVER'],
  HANDOVER_OM: ['COMMISSIONING', 'HANDOVER', 'OPERATIONS'],
};

const WRITE_CODES = new Set<PermissionCode>(['C', 'U', 'A', 'I', 'G']);

export function evaluateAccess(
  auth: AuthContext,
  area: CapabilityArea,
  code: PermissionCode,
  attributes: AccessAttributes,
  options: { rbacEnabled: boolean; scopesEnabled: boolean; abacEnabled: boolean },
): AccessDecision {
  const policyId = `policy:${area}:${code}`;

  // --- Missing mandatory attribute -> deny -----------------------------------
  if (!attributes.tenantId) {
    return { decision: 'DENY', policyId, reason: 'tenantId attribute missing' };
  }

  // --- Tenant isolation (always on, never optional) --------------------------
  if (auth.tenantId !== attributes.tenantId) {
    return { decision: 'DENY', policyId, reason: 'Cross-tenant access is never permitted' };
  }

  // --- RBAC ------------------------------------------------------------------
  //
  // Built-in roles first, then any grants the person holds from a role their
  // own company defined. One check, here, because this function is the single
  // place every authorisation decision on the platform is made — engines, the
  // conversational router and the exporter all arrive at this line — so a
  // capability added by a custom role cannot be honoured on one path and
  // refused on another.
  //
  // `auth.grants` is resolved per request from the live record rather than
  // carried in the token. That is what makes retiring a role take effect now
  // instead of at the holder's next sign-in.
  if (options.rbacEnabled && !rolesAllow(auth.roles, area, code) && !grantsAllow(auth.grants, area, code)) {
    return {
      decision: 'DENY',
      policyId,
      reason:
        `No role of ${auth.roles.join('/')} holds "${code}" on ${area}` +
        ((auth.grants ?? []).length > 0 ? ', and no role this company defined carries it either' : ''),
    };
  }

  // --- Decisions are a person's ---------------------------------------------
  //
  // A write scope covers approving and governing as well as creating, so a key
  // minted with `ims:write` by a director approved management reviews, and one
  // with `contracts:write` approved contract drafts and AI agents' proposals.
  // An API key is a machine credential: it records and reads, and it never
  // approves, freezes, executes or governs, whatever roles its issuer holds.
  if (auth.apiKey && (code === 'A' || code === 'G')) {
    return { decision: 'DENY', policyId, reason: 'Approving and governing are done by a person signed in, never by an API key' };
  }

  // --- Scopes ----------------------------------------------------------------
  if (options.scopesEnabled) {
    const scope = requiredScope(area, code);
    if (!scopesAllow(auth.scopes, scope)) {
      return { decision: 'DENY', policyId, reason: `Token is missing scope "${scope}"` };
    }
  }

  if (!options.abacEnabled) return { decision: 'ALLOW', policyId };

  // --- Account-layer separation ---------------------------------------------
  const layer = accountLayerFor(auth.roles);
  // `AI_EXECUTION` joins the three areas an operator may touch, and the bound
  // that makes it safe is not here.
  //
  // The platform runs AI of its own — it drafts articles for its own marketing
  // site — so the operator has to be able to reach an engine. What stops that
  // becoming a way into customer data is `Platform.context`, which refuses a
  // PLATFORM_ADMIN any project outside the platform's own tenancy. An engine
  // context is the only way to reach `runAI`, so an operator can run AI on
  // `platform-marketing` and on nothing else.
  //
  // That is a stricter bound than this list can express: this asks "which
  // area", and the real question is "whose project". Both are asserted —
  // `entitlement.test.ts` proves the refusal in both directions.
  const operatorAreas = ['PLATFORM_ADMINISTRATION', 'BILLING_ACU', 'EVIDENCE_AUDIT', 'AI_EXECUTION'];
  if (layer === 'PLATFORM_ADMIN' && !operatorAreas.includes(area)) {
    return {
      decision: 'DENY',
      policyId,
      reason: 'Platform operators are barred from customer delivery data',
    };
  }
  if (layer !== 'PLATFORM_ADMIN' && area === 'PLATFORM_ADMINISTRATION') {
    return { decision: 'DENY', policyId, reason: 'Platform administration is not visible to customer accounts' };
  }

  // --- Regulator restrictions ------------------------------------------------
  if (auth.roles.includes('REGULATOR')) {
    // Read-only means "may not change the record". Taking a Golden Thread
    // export is the one write code a regulator holds, and it is the entire
    // point of regulator access — refusing it here would contradict the
    // permission matrix, which grants EVIDENCE_AUDIT:I explicitly.
    if (WRITE_CODES.has(code) && code !== 'I') {
      return { decision: 'DENY', policyId, reason: 'Regulator access is read-only' };
    }
    if (code === 'X' && !auth.regulatorAiEnabled) {
      return { decision: 'DENY', policyId, reason: 'AI execution not enabled for this regulator by the asset owner' };
    }
    if (attributes.published === false) {
      return { decision: 'DENY', policyId, reason: 'Regulators see approved and published records only' };
    }
  }

  // --- Supplier confinement --------------------------------------------------
  if (auth.roles.includes('SUPPLIER') && auth.roles.length === 1) {
    if (attributes.ownerPartyId && attributes.ownerPartyId !== auth.partyId) {
      return { decision: 'DENY', policyId, reason: 'Suppliers may only access their own submissions' };
    }
    if (area !== 'SUPPLIER_SUBMISSION' && area !== 'DESIGN_INFORMATION' && area !== 'EVIDENCE_AUDIT') {
      return { decision: 'DENY', policyId, reason: 'Supplier accounts are confined to their own tender lane' };
    }
  }

  // --- Data sensitivity ------------------------------------------------------
  const sensitivity = attributes.dataSensitivity;
  if (sensitivity === 'LEGAL_L4' && !auth.roles.some((r) => LEGAL_L4_ROLES.has(r))) {
    // Safety needs the safety half of a contract, not its liability provisions.
    return { decision: 'REDACT', policyId, reason: 'Legal-L4 content withheld from this role' };
  }
  if (sensitivity === 'COMMERCIAL_L3' && !auth.roles.some((r) => COMMERCIAL_L3_ROLES.has(r))) {
    return { decision: 'REDACT', policyId, reason: 'Commercial-L3 content withheld from this role' };
  }

  // --- Phase gating ----------------------------------------------------------
  if (WRITE_CODES.has(code) && attributes.lifecyclePhase) {
    const allowed = WRITE_PHASE_GATES[area];
    if (allowed && !allowed.includes(attributes.lifecyclePhase)) {
      return {
        decision: 'DENY',
        policyId,
        reason: `${area} cannot be written during the ${attributes.lifecyclePhase} phase`,
      };
    }
  }

  // Recorded for the request, so the response is known by what it disclosed.
  noteDisclosure(sensitivity, area);
  return { decision: 'ALLOW', policyId };
}

/**
 * Throwing wrapper for command handlers. A REDACT is a refusal.
 *
 * It refuses on a read as well as on a write, and that is a correction rather
 * than a tightening. Until this changed, `assertAccess` threw on REDACT only
 * for a write code, so a read that asked to be gated at Commercial-L3 or
 * Legal-L4 — forty-six call sites across estimating, claims, tendering and
 * every ETABLIX commercial position — evaluated the gate, produced a REDACT,
 * and returned it to a caller that ignored it. Every one of those reads looked
 * classified in the source and was open in fact.
 *
 * The redaction path that *does* want a non-throwing answer already calls
 * `evaluateAccess` directly, which is the whole reason the two functions are
 * separate: this one asserts, that one decides. So the fix belongs here, and it
 * removes the possibility of a call site declaring a sensitivity and quietly
 * getting nothing for it.
 */
export function assertAccess(
  auth: AuthContext,
  area: CapabilityArea,
  code: PermissionCode,
  attributes: AccessAttributes,
  options: { rbacEnabled: boolean; scopesEnabled: boolean; abacEnabled: boolean },
): AccessDecision {
  const decision = evaluateAccess(auth, area, code, attributes, options);
  if (decision.decision === 'DENY' || decision.decision === 'REDACT') {
    throw new ForbiddenError(decision.reason ?? 'Not permitted', 'ACCESS_DENIED');
  }
  return decision;
}
