import { DomainError } from '../../core/errors.ts';
import { authorise, write, type EngineContext } from '../../engines/context.ts';
import { approvedBaseline } from '../evm/baseline.ts';
import { payableBalances } from '../purchasing/payables.ts';
import { paymentContractOf, paymentRequests, type PaymentRequest } from '../purchasing/payments.ts';
import { finalAccountClosed } from '../purchasing/retentionliability.ts';
import { credits, earnedFromCredits } from '../sitequality/credits.ts';
import { supplierForParty } from '../supplychain.ts';
import { coordinationOf, packageOf, type ScopePackage } from './packages.ts';
import { requireCoordination, states, text } from './shared.ts';

/**
 * A package's commercial position, from the records that already hold it.
 *
 * The package is linked to the commitments it is delivered under — an executed
 * subcontract, or an issued purchase order for construction operations, the
 * two things the platform's payment cycle runs on — and to the earned-value
 * work packages that measure it. Nothing here is a second ledger of money:
 *
 * - **contracted** is each commitment's original value plus its approved,
 *   issued changes (an order's later issued revisions); a commitment is linked
 *   to one package only, so it is counted once;
 * - **potential** is a change prepared and not yet issued — shown beside the
 *   contracted figure, never added to it;
 * - **claimed, approved for payment, paid and retention** come from the
 *   payment requests, their assessments and obligations, and the settlements
 *   against those obligations; pending and disputed applications are shown
 *   apart, and an approval is not called a payment until a settlement says so;
 * - **earned** is the accepted-measurement credit on the linked earned-value
 *   packages against their approved budget — never an average of what the
 *   supplier says it has done.
 *
 * Budget, contingency and margin are not here: they are the host's, on its own
 * screens. A supplier with the commercial action on its grant sees its own
 * commitments and its own applications, and nothing of anybody else's.
 */

export type CommitmentLink = { contractId: string; kind: 'SUBCONTRACT' | 'PURCHASE_ORDER'; linkedAt: string; linkedBy: string };
export type CommercialLinks = { commitments: CommitmentLink[]; evmCodes: string[]; reviewedAt?: string; reviewNote?: string };

const linksOf = (pkg: ScopePackage): CommercialLinks => ((pkg.coordination as unknown as { commercial?: CommercialLinks })?.commercial ?? { commitments: [], evmCodes: [] });

/** The coordinated packages a commitment (a subcontract or order) is linked to. */
export function packagesForContract(ctx: EngineContext, contractId: string): Array<ScopePackage & { version: number }> {
  return states<ScopePackage>(ctx, 'ScopePackage').filter((pkg) => pkg.coordination && linksOf(pkg).commitments.some((link) => link.contractId === contractId));
}

function saveLinks(ctx: EngineContext, pkg: ScopePackage & { version: number }, next: CommercialLinks, eventType: 'PACKAGE_COMMERCIAL_LINKED' | 'PACKAGE_COMMERCIAL_REVIEWED'): void {
  const { version: _version, ...state } = pkg;
  write(ctx, { eventType, entity: { refType: 'ScopePackage', refId: pkg.id }, nextState: { ...state, coordination: { ...pkg.coordination!, commercial: next } } });
}

/** Link the commitment a package is delivered under. Its supplier must be the package's. */
export function linkCommitment(ctx: EngineContext, packageId: string, input: { contractId: string }): { packageId: string; commitments: CommitmentLink[] } {
  requireCoordination(ctx);
  authorise(ctx, 'PROCUREMENT_AWARD', 'U');
  const pkg = packageOf(ctx, packageId);
  const coordination = coordinationOf(pkg);
  const contract = paymentContractOf(ctx, input.contractId);
  if (!contract) throw new DomainError('COMMITMENT_NOT_FOUND', 'No executed subcontract or construction-operations order by that id on this project.', 404, [{ field: 'contractId', message: 'Not a commitment' }]);
  if (coordination.awardedSupplierId) {
    const partyId = String(ctx.ledger.get({ refType: 'Supplier', refId: coordination.awardedSupplierId })?.state.partyId ?? '');
    if (partyId && contract.supplierPartyId !== partyId) throw new DomainError('COMMITMENT_SUPPLIER_MISMATCH', `${contract.reference} is with another organisation than the one ${coordination.code} is awarded to.`, 409);
  }
  const elsewhere = states<ScopePackage>(ctx, 'ScopePackage').find((other) => other.id !== packageId && linksOf(other).commitments.some((link) => link.contractId === contract.contractId));
  if (elsewhere) throw new DomainError('COMMITMENT_ALREADY_LINKED', `${contract.reference} is already linked to package ${elsewhere.coordination?.code ?? elsewhere.id}; a commitment is counted once.`, 409);
  const links = linksOf(pkg);
  if (links.commitments.some((link) => link.contractId === contract.contractId)) return { packageId, commitments: links.commitments };
  const commitments = [...links.commitments, { contractId: contract.contractId, kind: contract.kind, linkedAt: new Date().toISOString(), linkedBy: ctx.auth.actorId }];
  saveLinks(ctx, pkg, { ...links, commitments }, 'PACKAGE_COMMERCIAL_LINKED');
  return { packageId, commitments };
}

/** Link the earned-value work packages that measure this package. */
export function linkEvm(ctx: EngineContext, packageId: string, input: { evmCodes: string[] }): { packageId: string; evmCodes: string[] } {
  requireCoordination(ctx);
  authorise(ctx, 'BUDGET_COST', 'U');
  const pkg = packageOf(ctx, packageId);
  coordinationOf(pkg);
  const baseline = approvedBaseline(ctx);
  if (!baseline) throw new DomainError('NO_EVM_BASELINE', 'There is no approved earned-value baseline on this project.', 409);
  const codes = [...new Set(input.evmCodes ?? [])];
  const unknown = codes.filter((code) => !baseline.packages.some((entry) => entry.code === code));
  if (codes.length === 0 || unknown.length) throw new DomainError('EVM_PACKAGE_UNKNOWN', unknown.length ? `${unknown.join(', ')} ${unknown.length === 1 ? 'is' : 'are'} not in the approved baseline.` : 'Name at least one earned-value package.', 404);
  const elsewhere = states<ScopePackage>(ctx, 'ScopePackage').find((other) => other.id !== packageId && linksOf(other).evmCodes.some((code) => codes.includes(code)));
  if (elsewhere) throw new DomainError('EVM_ALREADY_LINKED', `Earned value measured under those codes is already linked to ${elsewhere.coordination?.code ?? elsewhere.id}.`, 409);
  saveLinks(ctx, pkg, { ...linksOf(pkg), evmCodes: codes }, 'PACKAGE_COMMERCIAL_LINKED');
  return { packageId, evmCodes: codes };
}

const PENDING: ReadonlyArray<PaymentRequest['status']> = ['RECEIVED', 'AWAITING_APPROVAL'];
const DISPUTED: ReadonlyArray<PaymentRequest['status']> = ['RETURNED', 'RECOVERY_REVIEW'];

type CommitmentPosition = {
  contractId: string;
  kind: 'SUBCONTRACT' | 'PURCHASE_ORDER';
  reference: string;
  live: boolean;
  originalMinor: number;
  approvedChangesMinor: number;
  contractedMinor: number;
  potentialChangeMinor: number;
  latestClaimedMinor: number | null;
  approvedForPaymentMinor: number;
  paidMinor: number;
  dueUnpaidMinor: number;
  retentionHeldMinor: number;
  pendingApplications: number;
  disputedApplications: number;
  finalAccountClosed: boolean;
};

function commitmentPosition(ctx: EngineContext, link: CommitmentLink, requests: PaymentRequest[], balances: ReturnType<typeof payableBalances>): CommitmentPosition | undefined {
  const contract = paymentContractOf(ctx, link.contractId);
  if (!contract) return undefined;
  let originalMinor = contract.valueMinor;
  let potentialChangeMinor = 0;
  if (contract.kind === 'PURCHASE_ORDER') {
    const order = ctx.ledger.get({ refType: 'PurchaseOrder', refId: link.contractId })!.state as { revisions: Array<{ revision: number; status: string; totalMinor: number }> };
    const issued = order.revisions.filter((revision) => revision.status === 'ISSUED' || revision.status === 'SUPERSEDED').sort((a, b) => a.revision - b.revision);
    originalMinor = issued[0]?.totalMinor ?? 0;
    const open = order.revisions.find((revision) => ['DRAFT', 'PENDING_APPROVAL', 'APPROVED'].includes(revision.status));
    if (open) potentialChangeMinor = open.totalMinor - contract.valueMinor;
  }
  const own = requests.filter((request) => request.contract?.contractId === link.contractId || (request.orderLines ?? []).some((line) => line.orderId === link.contractId));
  const approved = own.filter((request) => request.status === 'APPROVED' || request.status === 'SUPPORTING');
  const obligations = approved.flatMap((request) => request.obligations);
  const approvedForPaymentMinor = obligations.reduce((sum, obligation) => sum + obligation.amountMinor, 0);
  const paidMinor = obligations.reduce((sum, obligation) => sum + Math.max(0, (balances.get(obligation.id)?.settledMinor ?? 0) - (balances.get(obligation.id)?.returnedMinor ?? 0)), 0);
  const latestCertified = approved.map((request) => request.assessment?.contract).filter(Boolean).sort((a, b) => (a!.cycleNumber - b!.cycleNumber)).at(-1);
  const latest = own.filter((request) => request.status !== 'REJECTED').sort((a, b) => a.documentDate.localeCompare(b.documentDate)).at(-1);
  return {
    contractId: link.contractId,
    kind: contract.kind,
    reference: contract.reference,
    live: contract.live,
    originalMinor,
    approvedChangesMinor: contract.valueMinor - originalMinor,
    contractedMinor: contract.valueMinor,
    potentialChangeMinor,
    latestClaimedMinor: latest ? latest.claimedMinor : null,
    approvedForPaymentMinor,
    paidMinor,
    dueUnpaidMinor: Math.max(0, approvedForPaymentMinor - paidMinor),
    retentionHeldMinor: latestCertified?.retentionHeldMinor ?? 0,
    pendingApplications: own.filter((request) => PENDING.includes(request.status)).length,
    disputedApplications: own.filter((request) => DISPUTED.includes(request.status)).length,
    finalAccountClosed: contract.kind === 'SUBCONTRACT' ? finalAccountClosed(ctx, link.contractId) : false,
  };
}

function earned(ctx: EngineContext, codes: readonly string[], at: string) {
  const baseline = approvedBaseline(ctx);
  if (!baseline || codes.length === 0) return null;
  const entries = baseline.packages.filter((entry) => codes.includes(entry.code));
  const bacMinor = entries.reduce((sum, entry) => sum + entry.bacMinor, 0);
  const evMinor = entries.reduce((sum, entry) => sum + earnedFromCredits(ctx, entry, at.slice(0, 10)).evMinor, 0);
  return { currency: baseline.currency, bacMinor, evMinor, percentComplete: bacMinor > 0 ? Math.round((evMinor / bacMinor) * 1000) / 10 : null };
}

/** The reversals of accepted measurement on a package's linked codes since it was last reviewed. */
export function reversalsSinceReview(ctx: EngineContext, pkg: ScopePackage): Array<{ id: string; packageCode: string; postedAt: string }> {
  const links = linksOf(pkg);
  if (links.evmCodes.length === 0) return [];
  return credits(ctx)
    .filter((entry) => entry.reverses && links.evmCodes.includes(entry.packageCode) && (!links.reviewedAt || entry.postedAt > links.reviewedAt))
    .map((entry) => ({ id: entry.id, packageCode: entry.packageCode, postedAt: entry.postedAt }));
}

export function commercialPosition(ctx: EngineContext, at = new Date().toISOString()) {
  requireCoordination(ctx);
  authorise(ctx, 'PROCUREMENT_AWARD', 'R', { dataSensitivity: 'COMMERCIAL_L3' });
  const requests = paymentRequests(ctx);
  const balances = payableBalances(ctx);
  const currency = String(ctx.ledger.get({ refType: 'Project', refId: ctx.projectId })?.state.currency ?? 'GBP');
  const packages = states<ScopePackage>(ctx, 'ScopePackage').filter((pkg) => pkg.coordination).map((pkg) => {
    const links = linksOf(pkg);
    const commitments = links.commitments.map((link) => commitmentPosition(ctx, link, requests, balances)).filter((entry): entry is CommitmentPosition => Boolean(entry));
    const sum = (field: keyof CommitmentPosition) => commitments.reduce((total, entry) => total + Number(entry[field] ?? 0), 0);
    return {
      packageId: pkg.id,
      code: pkg.coordination!.code,
      lifecycle: pkg.coordination!.lifecycle,
      commitments,
      totals: { originalMinor: sum('originalMinor'), approvedChangesMinor: sum('approvedChangesMinor'), contractedMinor: sum('contractedMinor'), potentialChangeMinor: sum('potentialChangeMinor'), approvedForPaymentMinor: sum('approvedForPaymentMinor'), paidMinor: sum('paidMinor'), dueUnpaidMinor: sum('dueUnpaidMinor'), retentionHeldMinor: sum('retentionHeldMinor') },
      evmCodes: links.evmCodes,
      earned: earned(ctx, links.evmCodes, at),
      reversalsSinceReview: reversalsSinceReview(ctx, pkg),
      reviewedAt: links.reviewedAt ?? null,
    };
  });
  // What a person may link next: live commitments and approved measurement codes not linked to any package yet.
  const linkedContracts = new Set(packages.flatMap((entry) => entry.commitments.map((item) => item.contractId)));
  const linkedCodes = new Set(packages.flatMap((entry) => entry.evmCodes));
  const candidates = [
    ...ctx.ledger.list(ctx.projectId, 'Subcontract').map((record) => record.refId),
    ...ctx.ledger.list(ctx.projectId, 'PurchaseOrder').filter((record) => record.state.constructionOperations === true).map((record) => record.refId),
  ];
  const linkable = candidates
    .filter((id) => !linkedContracts.has(id))
    .map((id) => paymentContractOf(ctx, id))
    .filter((contract): contract is NonNullable<typeof contract> => Boolean(contract?.live))
    .map((contract) => ({ contractId: contract.contractId, kind: contract.kind, reference: contract.reference, supplier: supplierForParty(ctx, contract.supplierPartyId)?.legalName ?? null, valueMinor: contract.valueMinor }));
  const baseline = approvedBaseline(ctx);
  const evmPackages = (baseline?.packages ?? []).filter((entry) => !linkedCodes.has(entry.code)).map((entry) => ({ code: entry.code, name: entry.name, bacMinor: entry.bacMinor }));
  return {
    asOf: at,
    currency,
    packages,
    linkable,
    evmPackages,
    totals: {
      contractedMinor: packages.reduce((sum, entry) => sum + entry.totals.contractedMinor, 0),
      potentialChangeMinor: packages.reduce((sum, entry) => sum + entry.totals.potentialChangeMinor, 0),
      paidMinor: packages.reduce((sum, entry) => sum + entry.totals.paidMinor, 0),
    },
  };
}

/** The commercial team's review after accepted measurement was reversed — recorded, and the exception closed. */
export function recordCommercialReview(ctx: EngineContext, packageId: string, input: { note: string }): { packageId: string; reviewedAt: string } {
  requireCoordination(ctx);
  authorise(ctx, 'PAYMENT_APPLICATIONS', 'U');
  const pkg = packageOf(ctx, packageId);
  coordinationOf(pkg);
  const reviewedAt = new Date().toISOString();
  saveLinks(ctx, pkg, { ...linksOf(pkg), reviewedAt, reviewNote: text(input.note, 'note', 10, 1000) }, 'PACKAGE_COMMERCIAL_REVIEWED');
  return { packageId, reviewedAt };
}

/** A supplier's own commercial view of its granted packages: its commitments and its applications. */
export function supplierCommercial(ctx: EngineContext, packageIds: readonly string[], partyId: string | undefined) {
  if (!partyId) return [];
  const requests = paymentRequests(ctx).filter((request) => request.supplierPartyId === partyId);
  const balances = payableBalances(ctx);
  return states<ScopePackage>(ctx, 'ScopePackage')
    .filter((pkg) => packageIds.includes(pkg.id) && pkg.coordination)
    .map((pkg) => ({
      package: pkg.coordination!.code,
      commitments: linksOf(pkg)
        .commitments.map((link) => commitmentPosition(ctx, link, requests, balances))
        .filter((entry): entry is CommitmentPosition => Boolean(entry) && paymentContractOf(ctx, entry!.contractId)?.supplierPartyId === partyId)
        .map(({ contractId, reference, kind, originalMinor, approvedChangesMinor, contractedMinor, latestClaimedMinor, approvedForPaymentMinor, paidMinor, dueUnpaidMinor, retentionHeldMinor, pendingApplications, disputedApplications }) => ({ contractId, reference, kind, originalMinor, approvedChangesMinor, contractedMinor, latestClaimedMinor, approvedForPaymentMinor, paidMinor, dueUnpaidMinor, retentionHeldMinor, pendingApplications, disputedApplications })),
    }));
}

/** For closeout: the linked subcontracts whose final account is not closed, and retention still owed. */
export function commercialOpenItems(ctx: EngineContext, pkg: ScopePackage): Array<{ code: string; subject: string; message: string }> {
  const requests = paymentRequests(ctx);
  const balances = payableBalances(ctx);
  return linksOf(pkg).commitments.flatMap((link) => {
    const position = commitmentPosition(ctx, link, requests, balances);
    if (!position) return [];
    const items: Array<{ code: string; subject: string; message: string }> = [];
    if (position.kind === 'SUBCONTRACT' && !position.finalAccountClosed) items.push({ code: 'FINAL_ACCOUNT_OPEN', subject: position.reference, message: `The final account of ${position.reference} is not closed.` });
    if (position.retentionHeldMinor > 0) items.push({ code: 'RETENTION_HELD', subject: position.reference, message: `Retention is still held on ${position.reference}.` });
    if (position.pendingApplications + position.disputedApplications > 0) items.push({ code: 'APPLICATIONS_OPEN', subject: position.reference, message: `${position.pendingApplications + position.disputedApplications} application${position.pendingApplications + position.disputedApplications === 1 ? ' is' : 's are'} not decided on ${position.reference}.` });
    return items;
  });
}

/** What closing a package leaves open: commercial items, and snags against its subcontracts or its trade. */
export function closeoutFindings(ctx: EngineContext, pkg: ScopePackage): Array<{ code: string; subject: string; message: string; remedy: string; ids: string[] }> {
  const links = linksOf(pkg);
  const subcontracts = new Set(links.commitments.map((link) => link.contractId));
  const trade = String(pkg.coordination?.trade ?? '').toLowerCase();
  const snags = ctx.ledger
    .list(ctx.projectId, 'Snag')
    .filter((record) => !['CLOSED', 'VERIFIED', 'ACCEPTED'].includes(String(record.state.status)) && (subcontracts.has(String(record.state.responsibleSubcontractId ?? '')) || (trade && String(record.state.responsibleTrade ?? '').toLowerCase() === trade)));
  return [
    ...commercialOpenItems(ctx, pkg).map((item) => ({ ...item, remedy: 'Close it, or record where it is carried (the final account, the retention register, the next application).', ids: [] })),
    ...(snags.length ? [{ code: 'OPEN_DEFECTS', subject: pkg.coordination!.code, message: `${snags.length} snag${snags.length === 1 ? ' is' : 's are'} still open against this package.`, remedy: 'Close them, or record that they pass formally into the defects period with an owner.', ids: snags.map((record) => record.refId) }] : []),
  ];
}
