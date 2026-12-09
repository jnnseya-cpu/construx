import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from '../config.ts';
import { DomainError } from '../core/errors.ts';
import { ulid } from '../core/ids.ts';
import type { Platform, PlatformUser } from '../platform.ts';
import { assertTenantGrantable, type Role } from './roles.ts';

/**
 * Provisioning from the company's identity provider (SCIM 2.0, RFC 7643/7644).
 *
 * **A connection per company.** An administrator creates it and is shown its
 * bearer token once; only the token's SHA-256 is kept. It states the roles a
 * person the provider creates is given, and optionally which provider groups
 * carry which roles. Replacing the connection retires the old token.
 *
 * **Users.** The provider creates, finds (by `userName`, `externalId` or e-mail),
 * renames, deactivates and reactivates people — each through the same platform
 * rules an administrator's command meets: one identity per address, the seat
 * limit, no operator role, an external person never touched, never the last
 * administrator deactivated. `DELETE` deactivates; erasure stays the separate,
 * governed act it is. An address is not changed from the provider (`userName`
 * is immutable here): a new address is a new identity.
 *
 * **Groups.** Groups the provider pushes are kept with their members. Where the
 * connection maps a group to roles, a person the provider manages holds the
 * union of their mapped groups' roles — or the connection's default roles when
 * in none — and that is reconciled whenever membership or the mapping changes.
 * A person the provider has never written to keeps the roles an administrator
 * gave them.
 *
 * Everything is recorded as the connection (`scim:<id>`), a System actor.
 */

export type ScimConnection = {
  id: string;
  tenantId: string;
  tokenDigest: string;
  defaultRoles: Role[];
  groupRoles: Array<{ group: string; roles: Role[] }>;
  status: 'ACTIVE' | 'REVOKED';
  createdBy: string;
  createdAt: string;
  revokedAt?: string;
  revokedBy?: string;
};
/** A person the provider has written to: managed by it from then on. */
type ScimIdentity = { id: string; tenantId: string; connectionId: string; externalId?: string; linkedAt: string };
type ScimGroup = { id: string; tenantId: string; displayName: string; externalId?: string; members: string[]; deleted?: boolean; created: string; lastModified: string };

const governance = (tenantId: string) => `${tenantId}-governance`;
const digest = (token: string) => createHash('sha256').update(token).digest('hex');
const SCHEMA = {
  user: 'urn:ietf:params:scim:schemas:core:2.0:User',
  group: 'urn:ietf:params:scim:schemas:core:2.0:Group',
  list: 'urn:ietf:params:scim:api:messages:2.0:ListResponse',
  patch: 'urn:ietf:params:scim:api:messages:2.0:PatchOp',
  error: 'urn:ietf:params:scim:api:messages:2.0:Error',
};

/** A SCIM answer: the status and the body the gateway sends as application/scim+json. */
export type ScimAnswer = { status: number; body?: unknown };

export class ScimError extends Error {
  status: number;
  scimType: string | undefined;
  constructor(status: number, message: string, scimType?: string) {
    super(message);
    this.status = status;
    this.scimType = scimType;
  }
}
const scimError = (error: unknown): ScimAnswer => {
  if (error instanceof ScimError) return { status: error.status, body: { schemas: [SCHEMA.error], status: String(error.status), ...(error.scimType ? { scimType: error.scimType } : {}), detail: error.message } };
  const domain = error as { status?: number; code?: string; message?: string };
  const status = domain.status && domain.status >= 400 && domain.status < 600 ? domain.status : 500;
  const scimType = domain.code === 'EMAIL_IN_USE' ? 'uniqueness' : status === 400 || status === 422 ? 'invalidValue' : undefined;
  return { status: status === 422 ? 400 : status, body: { schemas: [SCHEMA.error], status: String(status === 422 ? 400 : status), ...(scimType ? { scimType } : {}), detail: status === 500 ? 'The request could not be completed.' : String(domain.message ?? 'Refused') } };
};

// --- the connection ------------------------------------------------------------------

export function connections(platform: Platform, tenantId: string): ScimConnection[] {
  return platform.ledger.listByTenant(tenantId, 'ScimConnection').map((record) => record.state as unknown as ScimConnection);
}
const activeConnection = (platform: Platform, tenantId: string) => connections(platform, tenantId).find((connection) => connection.status === 'ACTIVE');

function commit(platform: Platform, tenantId: string, actor: { refType: 'User' | 'System'; refId: string }, input: { eventType: string; refType: string; refId: string; state: Record<string, unknown> }): void {
  platform.ledger.commit({ tenantId, projectId: governance(tenantId), actor, source: actor.refType === 'System' ? 'SYSTEM' : 'WEB', correlationId: ulid(), eventType: input.eventType, entity: { refType: input.refType, refId: input.refId }, nextState: input.state });
}

function rolesOf(raw: unknown, field: string): Role[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new DomainError('FIELD_INVALID', `${field} names at least one role.`, 422, [{ field, message: 'At least one role' }]);
  return assertTenantGrantable(raw.map(String));
}

export function describeConnection(connection: ScimConnection | undefined) {
  const base = `${config.publicBaseUrl.replace(/\/$/, '')}/scim/v2`;
  if (!connection) return { connection: null, baseUrl: base };
  const { tokenDigest: _digest, ...rest } = connection;
  return { connection: rest, baseUrl: base };
}

/** Create (or replace) the company's connection. The token is in this answer and nowhere else, ever. */
export function createConnection(platform: Platform, actor: { actorId: string; tenantId: string }, input: { defaultRoles: string[]; groupRoles?: Array<{ group: string; roles: string[] }> }): ReturnType<typeof describeConnection> & { token: string } {
  const defaultRoles = rolesOf(input.defaultRoles, 'defaultRoles');
  const groupRoles = (input.groupRoles ?? []).map((entry, index) => {
    const group = String(entry.group ?? '').trim();
    if (!group || group.length > 200) throw new DomainError('FIELD_INVALID', `groupRoles[${index}] names a provider group.`, 422, [{ field: `groupRoles[${index}].group`, message: 'Required' }]);
    return { group, roles: rolesOf(entry.roles, `groupRoles[${index}].roles`) };
  });
  if (new Set(groupRoles.map((entry) => entry.group.toLowerCase())).size !== groupRoles.length) throw new DomainError('FIELD_INVALID', 'Each provider group is mapped once.', 422, [{ field: 'groupRoles', message: 'Repeated group' }]);
  const at = new Date().toISOString();
  const earlier = activeConnection(platform, actor.tenantId);
  if (earlier) commit(platform, actor.tenantId, { refType: 'User', refId: actor.actorId }, { eventType: 'SCIM_CONNECTION_REVOKED', refType: 'ScimConnection', refId: earlier.id, state: { ...earlier, status: 'REVOKED', revokedAt: at, revokedBy: actor.actorId } });
  const id = ulid();
  const token = `scim_${id}_${randomBytes(32).toString('base64url')}`;
  const connection: ScimConnection = { id, tenantId: actor.tenantId, tokenDigest: digest(token), defaultRoles, groupRoles, status: 'ACTIVE', createdBy: actor.actorId, createdAt: at };
  commit(platform, actor.tenantId, { refType: 'User', refId: actor.actorId }, { eventType: 'SCIM_CONNECTION_CREATED', refType: 'ScimConnection', refId: id, state: connection as unknown as Record<string, unknown> });
  // Mappings may have changed what managed people hold.
  reconcileAll(platform, connection);
  return { ...describeConnection(connection), token };
}

export function revokeConnection(platform: Platform, actor: { actorId: string; tenantId: string }): ReturnType<typeof describeConnection> {
  const connection = activeConnection(platform, actor.tenantId);
  if (!connection) throw new DomainError('SCIM_NOT_CONNECTED', 'Provisioning is not connected.', 404);
  const next: ScimConnection = { ...connection, status: 'REVOKED', revokedAt: new Date().toISOString(), revokedBy: actor.actorId };
  commit(platform, actor.tenantId, { refType: 'User', refId: actor.actorId }, { eventType: 'SCIM_CONNECTION_REVOKED', refType: 'ScimConnection', refId: connection.id, state: next as unknown as Record<string, unknown> });
  return describeConnection(undefined);
}

/** The connection a bearer token opens, or a refusal that says nothing about which part was wrong. */
export function connectionFor(platform: Platform, token: string | undefined): ScimConnection {
  const refuse = () => new ScimError(401, 'The provisioning token is not valid.');
  const match = /^scim_([0-9A-Z]{26})_[A-Za-z0-9_-]{43}$/.exec(token ?? '');
  if (!match) throw refuse();
  const record = platform.ledger.entitiesOfType('ScimConnection').find((entry) => entry.refId === match[1]);
  const connection = record?.state as unknown as ScimConnection | undefined;
  if (!connection || connection.status !== 'ACTIVE') throw refuse();
  const expected = Buffer.from(connection.tokenDigest, 'hex');
  const actual = Buffer.from(digest(token!), 'hex');
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw refuse();
  return connection;
}

// --- resources ---------------------------------------------------------------------

const actorOf = (connection: ScimConnection) => `scim:${connection.id}`;
const identities = (platform: Platform, tenantId: string) => new Map(platform.ledger.listByTenant(tenantId, 'ScimIdentity').map((record) => [record.refId, record.state as unknown as ScimIdentity]));
const groups = (platform: Platform, tenantId: string) => platform.ledger.listByTenant(tenantId, 'ScimGroup').map((record) => record.state as unknown as ScimGroup).filter((group) => !group.deleted);
const location = (kind: 'Users' | 'Groups', id: string) => `${config.publicBaseUrl.replace(/\/$/, '')}/scim/v2/${kind}/${id}`;

/** The people the provider may see: this company's own, never a guest from another organisation, never an erased identity. */
const visible = (platform: Platform, tenantId: string) => platform.users(tenantId).filter((user) => !user.external && user.erasedAt === undefined);

function userResource(platform: Platform, user: PlatformUser, link: ScimIdentity | undefined) {
  const [givenName, ...rest] = user.name.split(' ');
  return {
    schemas: [SCHEMA.user],
    id: user.id,
    ...(link?.externalId ? { externalId: link.externalId } : {}),
    userName: user.email,
    name: { formatted: user.name, ...(rest.length ? { givenName, familyName: rest.join(' ') } : { givenName: user.name }) },
    displayName: user.name,
    emails: [{ value: user.email, type: 'work', primary: true }],
    active: user.status === 'ACTIVE',
    groups: groups(platform, user.tenantId).filter((group) => group.members.includes(user.id)).map((group) => ({ value: group.id, display: group.displayName })),
    meta: { resourceType: 'User', location: location('Users', user.id) },
  };
}

function groupResource(group: ScimGroup, platform: Platform) {
  return {
    schemas: [SCHEMA.group],
    id: group.id,
    displayName: group.displayName,
    ...(group.externalId ? { externalId: group.externalId } : {}),
    members: group.members.map((id) => ({ value: id, display: platform.user(id).name, $ref: location('Users', id) })),
    meta: { resourceType: 'Group', created: group.created, lastModified: group.lastModified, location: location('Groups', group.id) },
  };
}

/** `attribute eq "value"` — the filters providers send to find a person or a group before writing. */
function parseFilter(filter: string | null): { attribute: string; value: string } | null {
  if (!filter) return null;
  const match = /^\s*([A-Za-z.[\]" ]+?)\s+eq\s+"((?:[^"\\]|\\.)*)"\s*$/i.exec(filter);
  if (!match) throw new ScimError(400, 'Only filters of the form attribute eq "value" are supported.', 'invalidFilter');
  const attribute = match[1]!.replace(/\s+/g, ' ').trim().toLowerCase();
  return { attribute, value: match[2]!.replace(/\\(.)/g, '$1') };
}

function page<T>(items: T[], query: URLSearchParams) {
  const startIndex = Math.max(1, Number.parseInt(query.get('startIndex') ?? '1', 10) || 1);
  const count = Math.min(200, Math.max(0, Number.parseInt(query.get('count') ?? '100', 10) || 0));
  const slice = items.slice(startIndex - 1, startIndex - 1 + count);
  return { status: 200, body: { schemas: [SCHEMA.list], totalResults: items.length, startIndex, itemsPerPage: slice.length, Resources: slice } };
}

function requireUser(platform: Platform, connection: ScimConnection, id: string): PlatformUser {
  const user = visible(platform, connection.tenantId).find((candidate) => candidate.id === id);
  if (!user) throw new ScimError(404, `No user ${id}.`);
  return user;
}

/** Record that the provider manages this person. `externalId`: a new one, `null` to clear it, `undefined` to keep it. */
function link(platform: Platform, connection: ScimConnection, user: PlatformUser, externalId: string | null | undefined): void {
  const current = identities(platform, connection.tenantId).get(user.id);
  const kept = externalId === null ? undefined : externalId ?? current?.externalId;
  if (current && current.connectionId === connection.id && current.externalId === kept) return;
  const next: ScimIdentity = { id: user.id, tenantId: connection.tenantId, connectionId: connection.id, ...(kept ? { externalId: kept } : {}), linkedAt: current?.linkedAt ?? new Date().toISOString() };
  commit(platform, connection.tenantId, { refType: 'System', refId: actorOf(connection) }, { eventType: 'SCIM_IDENTITY_LINKED', refType: 'ScimIdentity', refId: user.id, state: next as unknown as Record<string, unknown> });
}

/** The roles a person the provider manages holds: their mapped groups' roles, or the connection's defaults. */
function reconcile(platform: Platform, connection: ScimConnection, userId: string): void {
  if (!identities(platform, connection.tenantId).has(userId)) return;
  const user = platform.user(userId);
  if (user.external || user.erasedAt !== undefined) return;
  const mapped = groups(platform, connection.tenantId)
    .filter((group) => group.members.includes(userId))
    .flatMap((group) => connection.groupRoles.find((entry) => entry.group.toLowerCase() === group.displayName.toLowerCase())?.roles ?? []);
  const roles = [...new Set(mapped.length ? mapped : connection.defaultRoles)];
  try {
    platform.provisionRoles(connection.tenantId, userId, roles, actorOf(connection), mapped.length ? 'Roles from the groups the identity provider holds them in' : 'In no mapped group: the provisioning connection’s default roles');
  } catch (error) {
    // The company's last administrator keeps administering, whatever the provider's groups say.
    if ((error as { code?: string }).code !== 'LAST_ADMINISTRATOR') throw error;
  }
}

function reconcileAll(platform: Platform, connection: ScimConnection): void {
  for (const userId of identities(platform, connection.tenantId).keys()) {
    try {
      reconcile(platform, connection, userId);
    } catch {
      // A person whose roles cannot change (the last administrator, the seat limit) keeps what they hold.
    }
  }
}

const bool = (value: unknown): boolean | undefined => (typeof value === 'boolean' ? value : typeof value === 'string' && /^(true|false)$/i.test(value) ? value.toLowerCase() === 'true' : undefined);
const nameFrom = (body: Record<string, any>, fallback: string): string => {
  const name = (body.name ?? {}) as Record<string, unknown>;
  const formatted = String(name.formatted ?? '').trim() || [name.givenName, name.familyName].filter(Boolean).map(String).join(' ').trim() || String(body.displayName ?? '').trim();
  return formatted || fallback;
};
const emailFrom = (body: Record<string, any>): string => {
  const emails = Array.isArray(body.emails) ? (body.emails as Array<Record<string, unknown>>) : [];
  const chosen = emails.find((entry) => bool(entry.primary)) ?? emails.find((entry) => entry.type === 'work') ?? emails[0];
  const email = String(chosen?.value ?? body.userName ?? '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ScimError(400, 'userName (or a primary e-mail) must be an e-mail address: it is how the person signs in.', 'invalidValue');
  return email;
};

function sameAddress(user: PlatformUser, body: Record<string, any>): void {
  if (body.userName !== undefined && String(body.userName).trim().toLowerCase() !== user.email.toLowerCase()) throw new ScimError(400, 'An address is not changed from the provider: a new address is a new identity here.', 'mutability');
}

// --- the operations ----------------------------------------------------------------

export function serviceProviderConfig(): ScimAnswer {
  return {
    status: 200,
    body: {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig'],
      patch: { supported: true },
      bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
      filter: { supported: true, maxResults: 200 },
      changePassword: { supported: false },
      sort: { supported: false },
      etag: { supported: false },
      authenticationSchemes: [{ type: 'oauthbearertoken', name: 'Bearer token', description: 'The provisioning token shown once when the connection was made', primary: true }],
    },
  };
}

export function resourceTypes(): ScimAnswer {
  const type = (name: 'User' | 'Group') => ({ schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'], id: name, name, endpoint: `/${name}s`, schema: name === 'User' ? SCHEMA.user : SCHEMA.group });
  return { status: 200, body: { schemas: [SCHEMA.list], totalResults: 2, startIndex: 1, itemsPerPage: 2, Resources: [type('User'), type('Group')] } };
}

export function schemas(): ScimAnswer {
  const attribute = (name: string, type: string, extra: Record<string, unknown> = {}) => ({ name, type, multiValued: false, required: false, mutability: 'readWrite', returned: 'default', ...extra });
  return {
    status: 200,
    body: {
      schemas: [SCHEMA.list],
      totalResults: 2,
      startIndex: 1,
      itemsPerPage: 2,
      Resources: [
        { schemas: ['urn:ietf:params:scim:schemas:core:2.0:Schema'], id: SCHEMA.user, name: 'User', attributes: [attribute('userName', 'string', { required: true, mutability: 'immutable', uniqueness: 'server' }), attribute('name', 'complex'), attribute('displayName', 'string'), attribute('emails', 'complex', { multiValued: true }), attribute('active', 'boolean'), attribute('externalId', 'string')] },
        { schemas: ['urn:ietf:params:scim:schemas:core:2.0:Schema'], id: SCHEMA.group, name: 'Group', attributes: [attribute('displayName', 'string', { required: true }), attribute('members', 'complex', { multiValued: true }), attribute('externalId', 'string')] },
      ],
    },
  };
}

/** Run one SCIM operation for a token, answering errors in SCIM's own form. */
export function handle(platform: Platform, token: string | undefined, operation: (connection: ScimConnection) => ScimAnswer): ScimAnswer {
  try {
    return operation(connectionFor(platform, token));
  } catch (error) {
    return scimError(error);
  }
}

export function listUsers(platform: Platform, connection: ScimConnection, query: URLSearchParams): ScimAnswer {
  const filter = parseFilter(query.get('filter'));
  const links = identities(platform, connection.tenantId);
  let people = visible(platform, connection.tenantId);
  if (filter) {
    const value = filter.value.toLowerCase();
    if (filter.attribute === 'username' || filter.attribute === 'emails.value' || filter.attribute === 'emails[type eq "work"].value') people = people.filter((user) => user.email.toLowerCase() === value);
    else if (filter.attribute === 'externalid') people = people.filter((user) => links.get(user.id)?.externalId === filter.value);
    else if (filter.attribute === 'id') people = people.filter((user) => user.id === filter.value);
    else throw new ScimError(400, `Filtering by ${filter.attribute} is not supported; use userName, externalId, emails.value or id.`, 'invalidFilter');
  }
  return page(people.map((user) => userResource(platform, user, links.get(user.id))), query);
}

export function getUser(platform: Platform, connection: ScimConnection, id: string): ScimAnswer {
  const user = requireUser(platform, connection, id);
  return { status: 200, body: userResource(platform, user, identities(platform, connection.tenantId).get(user.id)) };
}

export function createUser(platform: Platform, connection: ScimConnection, body: Record<string, any>): ScimAnswer {
  if (!body || typeof body !== 'object') throw new ScimError(400, 'A user resource is required.', 'invalidSyntax');
  const email = emailFrom(body);
  if (platform.userByEmail(email)) throw new ScimError(409, 'That address already holds an identity on this platform. Find it by userName and update it instead.', 'uniqueness');
  const user = platform.provisionUser(connection.tenantId, { name: nameFrom(body, email), email, roles: connection.defaultRoles });
  link(platform, connection, user, body.externalId ? String(body.externalId) : undefined);
  reconcile(platform, connection, user.id);
  if (bool(body.active) === false) platform.provisionActive(connection.tenantId, user.id, false, actorOf(connection), 'Created inactive by the identity provider');
  return { status: 201, body: userResource(platform, platform.user(user.id), identities(platform, connection.tenantId).get(user.id)) };
}

export function replaceUser(platform: Platform, connection: ScimConnection, id: string, body: Record<string, any>): ScimAnswer {
  const user = requireUser(platform, connection, id);
  sameAddress(user, body);
  // What can refuse goes first, so a refused request writes nothing.
  const active = bool(body.active);
  if (active !== undefined) platform.provisionActive(connection.tenantId, user.id, active, actorOf(connection), active ? 'Reactivated by the identity provider' : 'Deactivated by the identity provider');
  platform.provisionName(connection.tenantId, user.id, nameFrom(body, user.name), actorOf(connection));
  link(platform, connection, user, body.externalId ? String(body.externalId) : undefined);
  reconcile(platform, connection, user.id);
  return getUser(platform, connection, id);
}

export function patchUser(platform: Platform, connection: ScimConnection, id: string, body: Record<string, any>): ScimAnswer {
  const user = requireUser(platform, connection, id);
  const operations = Array.isArray(body?.Operations) ? (body.Operations as Array<Record<string, any>>) : null;
  if (!operations) throw new ScimError(400, 'A PatchOp with Operations is required.', 'invalidSyntax');
  // Fold every operation into one set of changes, then apply them once.
  const changes: { name?: string; givenName?: string; familyName?: string; active?: boolean; externalId?: string } = {};
  const apply = (path: string, value: unknown) => {
    const key = path.toLowerCase();
    if (key === 'active') {
      const flag = bool(value);
      if (flag === undefined) throw new ScimError(400, 'active is true or false.', 'invalidValue');
      changes.active = flag;
    } else if (key === 'displayname' || key === 'name.formatted') changes.name = String(value ?? '');
    else if (key === 'name.givenname') changes.givenName = String(value ?? '');
    else if (key === 'name.familyname') changes.familyName = String(value ?? '');
    else if (key === 'externalid') changes.externalId = String(value ?? '');
    else if (key === 'name' && value && typeof value === 'object') changes.name = nameFrom({ name: value }, user.name);
    else if (key === 'username' || key.startsWith('emails')) {
      const next = key === 'username' ? String(value ?? '') : String((Array.isArray(value) ? value[0]?.value : (value as { value?: unknown })?.value ?? value) ?? '');
      if (next.trim().toLowerCase() !== user.email.toLowerCase()) throw new ScimError(400, 'An address is not changed from the provider: a new address is a new identity here.', 'mutability');
    } else if (!key.startsWith('urn:') && key !== 'title' && key !== 'phonenumbers' && key !== 'preferredlanguage' && key !== 'locale' && key !== 'timezone' && !key.startsWith('addresses') && key !== 'usertype') {
      throw new ScimError(400, `${path} cannot be changed here.`, 'invalidPath');
    }
    // Attributes the platform does not hold (job title, phone numbers, extension schemas) are accepted and not kept.
  };
  for (const operation of operations) {
    const op = String(operation.op ?? '').toLowerCase();
    if (op !== 'add' && op !== 'replace' && op !== 'remove') throw new ScimError(400, `${String(operation.op)} is not a patch operation.`, 'invalidSyntax');
    if (op === 'remove') {
      if (String(operation.path ?? '').toLowerCase() === 'externalid') changes.externalId = '';
      continue;
    }
    if (operation.path) apply(String(operation.path), operation.value);
    else if (operation.value && typeof operation.value === 'object') for (const [path, value] of Object.entries(operation.value as Record<string, unknown>)) apply(path, value);
  }
  const given = changes.givenName ?? user.name.split(' ')[0];
  const family = changes.familyName ?? user.name.split(' ').slice(1).join(' ');
  const name = changes.name ?? (changes.givenName !== undefined || changes.familyName !== undefined ? `${given} ${family}`.trim() : undefined);
  // What can refuse goes first, so a refused request writes nothing.
  if (changes.active !== undefined) platform.provisionActive(connection.tenantId, user.id, changes.active, actorOf(connection), changes.active ? 'Reactivated by the identity provider' : 'Deactivated by the identity provider');
  if (name) platform.provisionName(connection.tenantId, user.id, name, actorOf(connection));
  // Any write makes the person one the provider manages.
  link(platform, connection, user, changes.externalId === undefined ? undefined : changes.externalId || null);
  reconcile(platform, connection, user.id);
  return getUser(platform, connection, id);
}

export function deleteUser(platform: Platform, connection: ScimConnection, id: string): ScimAnswer {
  const user = requireUser(platform, connection, id);
  platform.provisionActive(connection.tenantId, user.id, false, actorOf(connection), 'Removed by the identity provider (deactivated; erasure is a separate act)');
  link(platform, connection, user, undefined);
  return { status: 204 };
}

// --- groups ---------------------------------------------------------------------

function saveGroup(platform: Platform, connection: ScimConnection, group: ScimGroup): void {
  const actor = { refType: 'System' as const, refId: actorOf(connection) };
  const state = group as unknown as Record<string, unknown>;
  if (group.deleted) commit(platform, connection.tenantId, actor, { eventType: 'SCIM_GROUP_DELETED', refType: 'ScimGroup', refId: group.id, state });
  else commit(platform, connection.tenantId, actor, { eventType: 'SCIM_GROUP_SAVED', refType: 'ScimGroup', refId: group.id, state });
}

function requireGroup(platform: Platform, connection: ScimConnection, id: string): ScimGroup {
  const group = groups(platform, connection.tenantId).find((candidate) => candidate.id === id);
  if (!group) throw new ScimError(404, `No group ${id}.`);
  return group;
}

function membersFrom(platform: Platform, connection: ScimConnection, raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const ids = list.map((entry) => String((entry as { value?: unknown })?.value ?? entry ?? ''));
  const people = new Set(visible(platform, connection.tenantId).map((user) => user.id));
  const unknown = ids.filter((id) => !people.has(id));
  if (unknown.length) throw new ScimError(400, `No user ${unknown[0]} in this company.`, 'invalidValue');
  return ids;
}

/** Membership changed: those it touched are linked (the provider now manages them) and their roles reconciled. */
function afterMembership(platform: Platform, connection: ScimConnection, touched: string[]): void {
  for (const userId of new Set(touched)) {
    link(platform, connection, platform.user(userId), undefined);
    reconcile(platform, connection, userId);
  }
}

export function listGroups(platform: Platform, connection: ScimConnection, query: URLSearchParams): ScimAnswer {
  const filter = parseFilter(query.get('filter'));
  let found = groups(platform, connection.tenantId);
  if (filter) {
    if (filter.attribute === 'displayname') found = found.filter((group) => group.displayName.toLowerCase() === filter.value.toLowerCase());
    else if (filter.attribute === 'externalid') found = found.filter((group) => group.externalId === filter.value);
    else if (filter.attribute === 'id') found = found.filter((group) => group.id === filter.value);
    else throw new ScimError(400, `Filtering groups by ${filter.attribute} is not supported; use displayName, externalId or id.`, 'invalidFilter');
  }
  const excluded = (query.get('excludedAttributes') ?? '').toLowerCase().includes('members');
  return page(found.map((group) => { const resource = groupResource(group, platform); return excluded ? { ...resource, members: undefined } : resource; }), query);
}

export function getGroup(platform: Platform, connection: ScimConnection, id: string): ScimAnswer {
  return { status: 200, body: groupResource(requireGroup(platform, connection, id), platform) };
}

export function createGroup(platform: Platform, connection: ScimConnection, body: Record<string, any>): ScimAnswer {
  const displayName = String(body?.displayName ?? '').trim();
  if (!displayName || displayName.length > 200) throw new ScimError(400, 'displayName is required.', 'invalidValue');
  if (groups(platform, connection.tenantId).some((group) => group.displayName.toLowerCase() === displayName.toLowerCase())) throw new ScimError(409, `A group called ${displayName} exists already.`, 'uniqueness');
  const at = new Date().toISOString();
  const group: ScimGroup = { id: ulid(), tenantId: connection.tenantId, displayName, ...(body.externalId ? { externalId: String(body.externalId) } : {}), members: [...new Set(membersFrom(platform, connection, body.members))], created: at, lastModified: at };
  saveGroup(platform, connection, group);
  afterMembership(platform, connection, group.members);
  return { status: 201, body: groupResource(group, platform) };
}

export function replaceGroup(platform: Platform, connection: ScimConnection, id: string, body: Record<string, any>): ScimAnswer {
  const group = requireGroup(platform, connection, id);
  const displayName = String(body?.displayName ?? group.displayName).trim();
  const members = [...new Set(membersFrom(platform, connection, body?.members))];
  const next: ScimGroup = { ...group, displayName, ...(body?.externalId ? { externalId: String(body.externalId) } : {}), members, lastModified: new Date().toISOString() };
  saveGroup(platform, connection, next);
  // Renamed, a group can move in or out of a mapping: everyone in it before or after.
  afterMembership(platform, connection, [...group.members, ...members]);
  return { status: 200, body: groupResource(next, platform) };
}

export function patchGroup(platform: Platform, connection: ScimConnection, id: string, body: Record<string, any>): ScimAnswer {
  const group = requireGroup(platform, connection, id);
  const operations = Array.isArray(body?.Operations) ? (body.Operations as Array<Record<string, any>>) : null;
  if (!operations) throw new ScimError(400, 'A PatchOp with Operations is required.', 'invalidSyntax');
  let members = [...group.members];
  let displayName = group.displayName;
  let externalId = group.externalId;
  for (const operation of operations) {
    const op = String(operation.op ?? '').toLowerCase();
    const path = String(operation.path ?? '');
    const filtered = /^members\[value eq "([^"]+)"\]$/i.exec(path);
    if (op === 'add' && path.toLowerCase() === 'members') members = [...new Set([...members, ...membersFrom(platform, connection, operation.value)])];
    else if (op === 'remove' && filtered) members = members.filter((member) => member !== filtered[1]);
    else if (op === 'remove' && path.toLowerCase() === 'members') {
      const gone = operation.value === undefined ? members : membersFrom(platform, connection, operation.value);
      members = members.filter((member) => !gone.includes(member));
    } else if (op === 'replace' && path.toLowerCase() === 'members') members = [...new Set(membersFrom(platform, connection, operation.value))];
    else if (op === 'replace' && path.toLowerCase() === 'displayname') displayName = String(operation.value ?? '').trim() || displayName;
    else if (op === 'replace' && path.toLowerCase() === 'externalid') externalId = String(operation.value ?? '') || undefined;
    else if (op === 'replace' && !path && operation.value && typeof operation.value === 'object') {
      const value = operation.value as Record<string, unknown>;
      if (value.displayName !== undefined) displayName = String(value.displayName).trim() || displayName;
      if (value.externalId !== undefined) externalId = String(value.externalId) || undefined;
      if (value.members !== undefined) members = [...new Set(membersFrom(platform, connection, value.members))];
    } else throw new ScimError(400, `${String(operation.op)} ${path || '(no path)'} is not supported on a group.`, 'invalidPath');
  }
  const next: ScimGroup = { ...group, displayName, members, lastModified: new Date().toISOString() };
  if (externalId) next.externalId = externalId;
  else delete next.externalId;
  saveGroup(platform, connection, next);
  afterMembership(platform, connection, [...group.members, ...members]);
  return { status: 200, body: groupResource(next, platform) };
}

export function deleteGroup(platform: Platform, connection: ScimConnection, id: string): ScimAnswer {
  const group = requireGroup(platform, connection, id);
  saveGroup(platform, connection, { ...group, deleted: true, lastModified: new Date().toISOString() });
  afterMembership(platform, connection, group.members);
  return { status: 204 };
}

/** What the administrator sees: the connection, the people it manages and the groups it holds. */
export function overview(platform: Platform, tenantId: string) {
  const connection = activeConnection(platform, tenantId);
  const links = identities(platform, tenantId);
  return {
    ...describeConnection(connection),
    managed: connection ? [...links.values()].filter((entry) => entry.connectionId === connection.id).length : 0,
    groups: connection ? groups(platform, tenantId).map((group) => ({ id: group.id, displayName: group.displayName, members: group.members.length, mappedTo: connection.groupRoles.find((entry) => entry.group.toLowerCase() === group.displayName.toLowerCase())?.roles ?? null })) : [],
  };
}
