import { DomainError } from '../../core/errors.ts';
import { authorise, write, type EngineContext } from '../../engines/context.ts';
import { ENDED, assertHostReader, coordinationOf, effectiveAssignments, issuedScope, packageOf, revisionsOf, type ScopePackage } from './packages.ts';
import { requireCoordination, scopeKey, states, text } from './shared.ts';

/**
 * Which scope delivered which asset.
 *
 * A scope unit is drafted long before the plant it installs is on the asset
 * register — an asset is registered once it is in the ground — so the link is
 * its own record rather than a field of a scope revision, exactly as the link
 * to the programme is. Each registered asset is delivered by one scope unit;
 * linking it to a second is refused with the first named, and moving it is a
 * deliberate act with a reason, kept with the link's history.
 *
 * Read the other way, the link answers the question handover and every later
 * defect asks: who installed this, under which package, and on which scope.
 */

export type ScopeAssetLink = {
  id: string;
  projectId: string;
  packageId: string;
  scopeKey: string;
  assetIds: string[];
  linkedBy: string;
  linkedAt: string;
  previous: Array<{ assetIds: string[]; until: string; reason: string }>;
};

type Asset = { id: string; assetTag: string; description: string; assetClass: string; location: string; status?: string };

const LINK = (packageId: string, key: string) => ({ refType: 'ScopeAssetLink', refId: `${packageId}:${key}` });

export const assetLinks = (ctx: EngineContext): Array<ScopeAssetLink & { version: number }> => states<ScopeAssetLink>(ctx, 'ScopeAssetLink');
export const registeredAssets = (ctx: EngineContext): Asset[] => states<Asset>(ctx, 'AssetRegisterItem');

/** Link registered assets to the scope unit that delivered them. An empty list unlinks, with a reason. */
export function linkAssets(ctx: EngineContext, input: { packageId: string; scopeKey: string; assetIds: string[]; reason?: string }): { linkId: string; assetIds: string[] } {
  requireCoordination(ctx);
  authorise(ctx, 'WORKPACKAGES_TASKS', 'U');
  const pkg = packageOf(ctx, input.packageId);
  const coordination = coordinationOf(pkg);
  const key = scopeKey(input.scopeKey, 'scopeKey');
  const latest = revisionsOf(ctx, input.packageId).at(-1);
  if (!latest?.units.some((unit) => unit.key === key)) throw new DomainError('SCOPE_UNIT_UNKNOWN', `${key} is not in package ${coordination.code}'s scope.`, 404);
  const assetIds = [...new Set(input.assetIds ?? [])];
  const assets = new Map(registeredAssets(ctx).map((asset) => [asset.id, asset]));
  for (const assetId of assetIds) {
    if (!assets.has(assetId)) throw new DomainError('ASSET_UNKNOWN', `Asset ${assetId} is not on this project's asset register.`, 404, [{ field: 'assetIds', message: `${assetId} unknown` }]);
  }
  const ref = LINK(input.packageId, key);
  const others = assetLinks(ctx).filter((link) => link.id !== ref.refId);
  for (const assetId of assetIds) {
    const elsewhere = others.find((link) => link.assetIds.includes(assetId));
    if (elsewhere) {
      const code = String((ctx.ledger.get({ refType: 'ScopePackage', refId: elsewhere.packageId })?.state.coordination as { code?: string } | undefined)?.code ?? elsewhere.packageId);
      throw new DomainError('ASSET_ALREADY_LINKED', `${assets.get(assetId)!.assetTag} is delivered by ${code} ${elsewhere.scopeKey} already. Unlink it there first if that was wrong.`, 409, [{ field: 'assetIds', message: `${assets.get(assetId)!.assetTag} linked elsewhere` }]);
    }
  }
  const existing = ctx.ledger.get(ref)?.state as unknown as ScopeAssetLink | undefined;
  if (!existing && assetIds.length === 0) throw new DomainError('FIELD_INVALID', 'Name at least one asset.', 422, [{ field: 'assetIds', message: 'At least one' }]);
  const at = new Date().toISOString();
  write(ctx, {
    eventType: 'SCOPE_ASSETS_LINKED',
    entity: ref,
    nextState: {
      id: ref.refId,
      projectId: ctx.projectId,
      packageId: input.packageId,
      scopeKey: key,
      assetIds,
      linkedBy: ctx.auth.actorId,
      linkedAt: at,
      // Changing what an earlier link said is a correction, and says why.
      previous: existing ? [...existing.previous, { assetIds: existing.assetIds, until: at, reason: text(input.reason, 'reason', 5, 500) }] : [],
    } satisfies ScopeAssetLink,
  });
  return { linkId: ref.refId, assetIds };
}

/**
 * The asset register read against scope: each asset with the scope unit that
 * delivered it and who executes that unit now; and the assets no scope claims.
 */
export function assetPosition(ctx: EngineContext, at = new Date().toISOString()) {
  requireCoordination(ctx);
  assertHostReader(ctx);
  const assets = registeredAssets(ctx);
  const links = assetLinks(ctx);
  const packages = new Map(states<ScopePackage>(ctx, 'ScopePackage').map((pkg) => [pkg.id, pkg]));
  const executing = effectiveAssignments(ctx, at).filter((assignment) => assignment.role === 'EXECUTE');
  const suppliers = new Map(ctx.ledger.listByTenant(ctx.tenantId, 'Supplier').map((record) => [record.refId, String(record.state.legalName)]));
  const byAsset = new Map(links.flatMap((link) => link.assetIds.map((assetId) => [assetId, link] as const)));
  return {
    linked: links
      .filter((link) => link.assetIds.length)
      .map((link) => {
        const pkg = packages.get(link.packageId);
        const executor = executing.find((assignment) => assignment.packageId === link.packageId && assignment.scopeKey === link.scopeKey);
        const unit = issuedScope(ctx, link.packageId)?.units.find((entry) => entry.key === link.scopeKey);
        return {
          packageId: link.packageId,
          packageCode: pkg?.coordination?.code ?? link.packageId,
          scopeKey: link.scopeKey,
          deliverable: unit?.deliverable ?? null,
          executedBy: executor ? (executor.supplierId ? suppliers.get(executor.supplierId) ?? executor.supplierId : 'Host') : null,
          assets: link.assetIds.map((assetId) => assets.find((asset) => asset.id === assetId)).filter((asset): asset is Asset => Boolean(asset)).map((asset) => ({ id: asset.id, assetTag: asset.assetTag, description: asset.description, location: asset.location })),
          linkedAt: link.linkedAt,
          corrections: link.previous.length,
        };
      }),
    unlinked: assets.filter((asset) => !byAsset.has(asset.id)).map((asset) => ({ id: asset.id, assetTag: asset.assetTag, description: asset.description, assetClass: asset.assetClass, location: asset.location })),
    totals: { assets: assets.length, linked: assets.filter((asset) => byAsset.has(asset.id)).length },
    // Units it could be linked to: issued scope on live packages.
    units: [...packages.values()]
      .filter((pkg) => pkg.coordination && !ENDED.includes(pkg.coordination.lifecycle))
      .flatMap((pkg) => (issuedScope(ctx, pkg.id)?.units ?? []).map((unit) => ({ packageId: pkg.id, packageCode: pkg.coordination!.code, scopeKey: unit.key, deliverable: unit.deliverable, location: unit.location }))),
  };
}
