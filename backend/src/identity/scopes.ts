import type { CapabilityArea, PermissionCode, Role } from './roles.ts';
import { rolePermissions } from './roles.ts';

/**
 * OAuth2-style capability scopes. Scopes are the coarse gate at the gateway;
 * the permission matrix is the fine-grained one inside the domain. A request
 * must satisfy both.
 */

export type Scope =
  | 'projects:read'
  | 'projects:write'
  | 'design:read'
  | 'design:write'
  | 'programme:read'
  | 'programme:write'
  | 'commercial:read'
  | 'commercial:write'
  | 'procurement:read'
  | 'procurement:write'
  | 'contracts:read'
  | 'contracts:write'
  | 'claims:write'
  | 'risk:read'
  | 'risk:write'
  | 'safety:read'
  | 'safety:write'
  | 'field:read'
  | 'field:write'
  | 'bim:read'
  | 'bim:write'
  | 'handover:read'
  | 'handover:write'
  | 'audit:read'
  | 'audit:write'
  | 'ai:execute'
  | 'billing:read'
  | 'billing:write'
  // Its own pair rather than reusing `field:*`. A token issued to a site
  // system integrating with the permanent-works programme should not, by
  // holding it, reach the welfare village's occupancy or the accommodation
  // roster — and the reverse is just as true.
  | 'siteservices:read'
  | 'siteservices:write'
  // Its own pair for the same reason, and a sharper one. A token that could
  // reach a provider's bid customers would reach several other companies'
  // unpublished submissions through one credential — the single worst blast
  // radius an integration token has anywhere in this platform.
  | 'bidservices:read'
  | 'bidservices:write'
  | 'planning:read'
  | 'planning:write'
  | 'ims:read'
  | 'ims:write'
  | 'finance:read'
  | 'finance:write'
  | 'firesafety:read'
  | 'firesafety:write'
  | 'fireresidents:read'
  | 'fireresidents:write'
  | 'expenses:read'
  | 'expenses:write'
  | 'media:upload'
  | 'media:read'
  | 'admin:*';

/** Which scope pair guards each capability area. */
const AREA_SCOPES: Record<CapabilityArea, { read: Scope; write: Scope }> = {
  // The pipeline is commercial information before it is anything else: what a
  // contractor is chasing, at what value, is exactly what a competitor wants.
  BUSINESS_DEVELOPMENT: { read: 'commercial:read', write: 'commercial:write' },
  PLATFORM_ADMINISTRATION: { read: 'admin:*', write: 'admin:*' },
  ENTERPRISE_STRUCTURE: { read: 'projects:read', write: 'projects:write' },
  PROJECT_SETUP: { read: 'projects:read', write: 'projects:write' },
  DESIGN_INFORMATION: { read: 'design:read', write: 'design:write' },
  WORKPACKAGES_TASKS: { read: 'programme:read', write: 'programme:write' },
  PROGRAMME_BASELINES: { read: 'programme:read', write: 'programme:write' },
  LOOKAHEAD_CONSTRAINTS: { read: 'programme:read', write: 'programme:write' },
  BOQ_TAKEOFF: { read: 'commercial:read', write: 'commercial:write' },
  ESTIMATE_TENDER: { read: 'commercial:read', write: 'commercial:write' },
  PROCUREMENT_AWARD: { read: 'procurement:read', write: 'procurement:write' },
  SUPPLIER_SUBMISSION: { read: 'procurement:read', write: 'procurement:write' },
  BUDGET_COST: { read: 'commercial:read', write: 'commercial:write' },
  PAYMENT_APPLICATIONS: { read: 'commercial:read', write: 'commercial:write' },
  CHANGE_VARIATION: { read: 'contracts:read', write: 'contracts:write' },
  CONTRACTS_CLAIMS: { read: 'contracts:read', write: 'claims:write' },
  RISK_REGISTER: { read: 'risk:read', write: 'risk:write' },
  SAFETY_RAMS: { read: 'safety:read', write: 'safety:write' },
  FIELD_EXECUTION: { read: 'field:read', write: 'field:write' },
  QUALITY_COMMISSIONING: { read: 'field:read', write: 'field:write' },
  BIM_TWIN: { read: 'bim:read', write: 'bim:write' },
  HANDOVER_OM: { read: 'handover:read', write: 'handover:write' },
  // Exporting is writing: a key that may only read the audit trail may not export it.
  EVIDENCE_AUDIT: { read: 'audit:read', write: 'audit:write' },
  AI_EXECUTION: { read: 'ai:execute', write: 'ai:execute' },
  BILLING_ACU: { read: 'billing:read', write: 'billing:write' },
  SITE_SERVICES: { read: 'siteservices:read', write: 'siteservices:write' },
  BID_SERVICES: { read: 'bidservices:read', write: 'bidservices:write' },
  PLANNING_CONSENT: { read: 'planning:read', write: 'planning:write' },
  MANAGEMENT_SYSTEM: { read: 'ims:read', write: 'ims:write' },
  FINANCE: { read: 'finance:read', write: 'finance:write' },
  FINANCE_EXPENSES: { read: 'expenses:read', write: 'expenses:write' },
  FIRE_SAFETY: { read: 'firesafety:read', write: 'firesafety:write' },
  FIRE_RESIDENTS: { read: 'fireresidents:read', write: 'fireresidents:write' },
};

const WRITE_CODES = new Set<PermissionCode>(['C', 'U', 'A', 'I', 'G']);

export function requiredScope(area: CapabilityArea, code: PermissionCode): Scope {
  const pair = AREA_SCOPES[area];
  if (code === 'X') return 'ai:execute';
  return WRITE_CODES.has(code) ? pair.write : pair.read;
}

/** Derive the default scope set a role should be issued at login. */
export function scopesForRoles(roles: Role[]): Scope[] {
  const scopes = new Set<Scope>();
  for (const role of roles) {
    for (const area of Object.keys(AREA_SCOPES) as CapabilityArea[]) {
      for (const code of rolePermissions(role, area)) {
        scopes.add(requiredScope(area, code));
      }
    }
  }
  return [...scopes].sort();
}

export function scopesAllow(held: string[], required: Scope): boolean {
  if (held.includes('admin:*')) return true;
  return held.includes(required);
}
