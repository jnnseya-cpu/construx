/**
 * The statutory pack for a financial year (§13.3) and its filings.
 *
 * Generated only from a year whose every period is hard-closed, the pack is a
 * manifest with a hash: the entity, the framework, the size classification
 * with the rule it used, the audit status a person stated, the ledger sequence
 * and the fingerprint of the journals behind the year, each period's close
 * snapshot, the signed trial balance, the profit and loss and balance sheet
 * with the prior year beside them where these books hold it, and the tax
 * position (the corporation tax computation, the VAT returns of the year).
 *
 * For a private company filing micro-entity (FRS 105) or small-company
 * (FRS 102 Section 1A) accounts, CONSTRUX generates the accounts in iXBRL from
 * the pack's own figures (`ixbrl.ts`); that file is both the iXBRL accounts and
 * the version for the public register, and is attached by its SHA-256 like
 * anything else. What CONSTRUX does not produce, it names and waits for: the
 * full statutory accounts with their notes and policies, the iXBRL computation,
 * the CT600, the auditor's report where one is required, and any accounts it
 * does not generate. The accountant produces them in other software and
 * attaches each one here by its SHA-256, so the pack's hash covers them.
 *
 * The accountant reviews and a director approves against that hash; adding or
 * changing an attachment, or a journal posted into the year, invalidates both.
 * Filing-ready (C12) is the check that the approvals are of the pack as it now
 * is, everything required is attached and the books have not moved. The
 * accounts then go to Companies House either through its XML Gateway from here
 * (`companieshouse.ts`, once the operator's presenter credentials are
 * configured) or outside CONSTRUX, recorded with the registrar's receipt. A
 * rejection is corrected in a new edition of the pack, reviewed and approved
 * again. Accepted accounts are corrected by an **amended edition**, with its
 * reason: it supersedes the original record without overwriting it. The CT600
 * is recorded on the corporation tax computation it came from, so it has one
 * record, and Companies House accepting the accounts says nothing about HMRC
 * accepting the return. Neither Companies House nor HMRC has recognised or
 * accredited CONSTRUX.
 */
import { DomainError, NotFoundError } from '../../core/errors.ts';
import type { AccountsPreparation } from './ixbrl.ts';
import { write, type EngineContext } from '../../engines/context.ts';
import { invalid, isoDate, oneOf, optionalText, text } from '../commercialrisk/common.ts';
import { companySize } from './calc.ts';
import { reviewOf } from './closereview.ts';
import { entityOf, guard, guardRead, hashOf, independent, nowIso, personOnly, requireFunction, stateOf, states } from './common.ts';
import { ctComputations } from './corptax.ts';
import { fixedAssets, leases } from './assets.ts';
import { fingerprintThrough } from './intercompany.ts';
import { postedJournals, verifyChain, watermark } from './ledger.ts';
import { payRuns } from './payroll.ts';
import { balanceSheet, profitAndLoss, trialBalance } from './reports.ts';
import { FRAMEWORKS, periods, requireSettings } from './setup.ts';
import { vatReturns } from './vat.ts';

export const PACK = 'FinanceStatutoryPack';

/** What the screen says about filing, and nothing more than is true. */
export const COMPANIES_HOUSE_LABEL =
  'Micro-entity and small-company accounts are generated here in iXBRL from the pack. They are filed through the Companies House XML Gateway once the operator’s presenter credentials are configured, or outside CONSTRUX and recorded here. CONSTRUX is not recognised by HMRC or Companies House as filing software: Companies House’s own checks decide whether accounts filed from here are accepted.';

export const ARTIFACT_KINDS = {
  FULL_ACCOUNTS: 'Full statutory accounts with notes and accounting policies, as approved',
  IXBRL_ACCOUNTS: 'The accounts in iXBRL — generated here, or from other software',
  IXBRL_COMPUTATION: 'The tax computation in iXBRL',
  CT600: 'The CT600 return and its supplementary pages',
  AUDIT_REPORT: 'The independent auditor’s report',
  PUBLIC_FILING_EXTRACT: 'The version filed on the public register',
} as const;
export type ArtifactKind = keyof typeof ARTIFACT_KINDS;
/** The register the pack itself is filed with. The CT600 is recorded on the corporation tax computation it came from. */
export const AUTHORITIES = ['COMPANIES_HOUSE'] as const;
export type Authority = (typeof AUTHORITIES)[number];

type Approval = { by: string; at: string; hash: string; note: string };
export type Submission = {
  authority: Authority;
  /** Outside CONSTRUX (an accountant's export or other software), or from here through the registrar's XML Gateway. */
  channel: 'ACCOUNTANT_EXPORT' | 'COMMERCIAL_SOFTWARE' | 'CONSTRUX_XML_GATEWAY';
  /**
   * SUBMITTED_EXTERNALLY: recorded as sent elsewhere. Through the gateway:
   * SENDING (written before the request, so a lost answer is retried under the
   * same submission number and never filed twice), SUBMITTED (acknowledged,
   * awaiting the examiner), NOT_DELIVERED (the gateway refused the message; it
   * never reached Companies House). Then ACCEPTED or REJECTED.
   */
  state: 'SUBMITTED_EXTERNALLY' | 'SENDING' | 'SUBMITTED' | 'NOT_DELIVERED' | 'ACCEPTED' | 'REJECTED';
  submittedOn: string;
  reference: string;
  payloadHash: string;
  outcome?: { on: string; receiptReference: string; reason?: string; by: string; at: string };
  /** Through the gateway: the presenter's submission number, the message's transaction id and the file sent. */
  submissionNumber?: string;
  transactionId?: string;
  documentSha256?: string;
  /** The registrar's rejection codes and descriptions, as it gave them. */
  rejections?: Array<{ code: string; description: string }>;
  /** Why the gateway refused the message, as it said. */
  error?: string;
  declaration?: string;
  by: string;
  at: string;
};

/** What an amended edition corrects: the accounts accepted for the year, and why. */
export type Amendment = { packId: string; originalDeliveredOn: string; originalReference: string; reason: string };

export type StatutoryPack = {
  id: string;
  /** The pack's edition for its year: a regenerated pack is a new edition. */
  edition: number;
  yearStart: string;
  yearEnd: string;
  status: 'GENERATED' | 'ACCOUNTANT_REVIEWED' | 'DIRECTOR_APPROVED' | 'FILING_READY' | 'SUPERSEDED';
  manifest: Record<string, unknown>;
  ledgerFingerprint: string;
  artifacts: Array<{ kind: ArtifactKind; sha256: string; reference: string; by: string; at: string }>;
  requiredArtifacts: ArtifactKind[];
  manifestHash: string;
  accountantReview?: Approval;
  directorApproval?: Approval;
  submissions: Submission[];
  history: Array<{ at: string; by: string; status: string; note?: string }>;
  generatedBy: string;
  generatedAt: string;
  /** The accounts generated in iXBRL for this edition, and what the director entered for them. */
  accounts?: AccountsPreparation;
  /** Set on an amended edition: the accepted accounts it replaces. */
  amends?: Amendment;
};

export const packs = (ctx: EngineContext) => states<StatutoryPack>(ctx, PACK).sort((a, b) => a.yearEnd.localeCompare(b.yearEnd) || a.edition - b.edition);
const livePack = (ctx: EngineContext, yearEnd: string) => packs(ctx).filter((pack) => pack.yearEnd === yearEnd && pack.status !== 'SUPERSEDED').at(-1);

function requirePack(ctx: EngineContext, id: string): StatutoryPack & { version: number } {
  const pack = stateOf<StatutoryPack>(ctx, PACK, id);
  if (!pack) throw new NotFoundError('No statutory pack of this company has that id.');
  return pack as StatutoryPack & { version: number };
}

export const hashPack = (pack: Pick<StatutoryPack, 'manifest' | 'artifacts' | 'ledgerFingerprint'>) => hashOf({ manifest: pack.manifest, artifacts: pack.artifacts.map(({ kind, sha256, reference }) => ({ kind, sha256, reference })), ledgerFingerprint: pack.ledgerFingerprint });

/** The year's periods, and the year itself, from a year end. */
function yearOf(ctx: EngineContext, yearEnd: string) {
  const last = periods(ctx).find((period) => period.end === yearEnd && period.number === 12);
  if (!last) invalid('yearEnd', 'The last day of a financial year of these books');
  const year = periods(ctx).filter((period) => period.fiscalYear === last.fiscalYear);
  return { label: last.fiscalYear, start: year[0]!.start, end: yearEnd, periods: year, lastPeriodId: last.id };
}

/** A submission still waiting on the registrar: recorded as sent elsewhere, being sent, or acknowledged. */
export const AWAITING_STATES: ReadonlyArray<Submission['state']> = ['SUBMITTED_EXTERNALLY', 'SENDING', 'SUBMITTED'];

/** Generate the pack for a year whose periods are all hard-closed. A new version supersedes one not yet filed. */
export function generatePack(ctx: EngineContext, input: { yearEnd: string; averageEmployees?: number; employeesBasis?: string }): StatutoryPack {
  guard(ctx, 'C');
  personOnly(ctx, 'Generating the statutory pack');
  requireFunction(ctx, ['CONTROLLER', 'ACCOUNTANT'], 'Generating the statutory pack');
  return makePack(ctx, input, null);
}

/**
 * An amended edition of accounts Companies House has accepted. Generated from
 * the year as the books hold it now: a figure changes only if a period was
 * reopened through the close's own reopening (a reason, a second person) and
 * closed again; otherwise what changes is what the director enters for the
 * accounts. It supersedes the accepted edition's record without overwriting
 * it, and is reviewed and approved again under the same rules.
 */
export function amendPack(ctx: EngineContext, input: { yearEnd: string; reason: string; averageEmployees?: number; employeesBasis?: string }): StatutoryPack {
  guard(ctx, 'C');
  personOnly(ctx, 'Preparing amended accounts');
  requireFunction(ctx, ['CONTROLLER', 'ACCOUNTANT'], 'Preparing amended accounts');
  const yearEnd = isoDate(input.yearEnd, 'yearEnd');
  const reason = text(input.reason, 'reason', 20, 2000);
  const accepted = packs(ctx)
    .filter((pack) => pack.yearEnd === yearEnd)
    .flatMap((pack) => pack.submissions.filter((entry) => entry.authority === 'COMPANIES_HOUSE' && entry.state === 'ACCEPTED').map((entry) => ({ pack, entry })))
    .at(-1);
  if (!accepted) throw new DomainError('FINANCE_PACK_NOT_FILED', 'Companies House has not accepted accounts for this year: there is nothing to amend. Correct the pack in a new edition instead.', 409);
  return makePack(ctx, input, { packId: accepted.pack.id, originalDeliveredOn: accepted.entry.submittedOn, originalReference: accepted.entry.outcome?.receiptReference ?? accepted.entry.reference, reason });
}

function makePack(ctx: EngineContext, input: { yearEnd: string; averageEmployees?: number; employeesBasis?: string }, amendment: Amendment | null): StatutoryPack {
  const settings = requireSettings(ctx);
  const year = yearOf(ctx, isoDate(input.yearEnd, 'yearEnd'));
  const open = year.periods.filter((period) => period.status !== 'HARD_CLOSED');
  if (open.length) throw new DomainError('FINANCE_PACK_NOT_CLOSED', `Every period of the year is hard-closed first: ${open.map((period) => period.id).join(', ')}.`, 409);
  if (settings.framework === 'IFRS') throw new DomainError('FINANCE_FRAMEWORK_UNSUPPORTED', FRAMEWORKS.IFRS, 409);
  const review = reviewOf(ctx, year.lastPeriodId, 'YEAR_END');
  if (!review) throw new DomainError('FINANCE_PACK_NO_REVIEW', 'The year-end technical review (C11) states the audit status the pack carries; record it first.', 409);
  const previous = livePack(ctx, year.end);
  const awaiting = packs(ctx).filter((pack) => pack.yearEnd === year.end).flatMap((pack) => pack.submissions).find((entry) => AWAITING_STATES.includes(entry.state));
  if (awaiting) throw new DomainError('FINANCE_PACK_AWAITING', `${awaiting.authority} has not answered the filing ${awaiting.reference}; record or fetch its outcome first.`, 409);
  if (!amendment && settings.companyNumber && packFiling(ctx, year.end, 'COMPANIES_HOUSE') === 'ACCEPTED') {
    throw new DomainError('FINANCE_PACK_FILED', 'Companies House has accepted the accounts for this year. Correcting them is an amended edition, prepared with its reason.', 409);
  }

  const company = settings.registrationType !== 'SOLE_TRADER' && settings.registrationType !== 'PARTNERSHIP';
  const pnl = profitAndLoss(ctx, { from: year.start, to: year.end });
  const sheet = balanceSheet(ctx, { asOf: year.end });
  const tb = trialBalance(ctx, { asOf: year.end });
  const runs = payRuns(ctx).filter((run) => run.status === 'POSTED' && run.payDate >= year.start && run.payDate <= year.end);
  let averageEmployees: number;
  let employeesBasis: string;
  if (runs.length) {
    averageEmployees = Math.round(runs.reduce((sum, run) => sum + run.totals.headcount, 0) / runs.length);
    employeesBasis = `Average headcount of the ${runs.length} pay run(s) posted in the year`;
  } else {
    if (typeof input.averageEmployees !== 'number' || !Number.isInteger(input.averageEmployees) || input.averageEmployees < 0) invalid('averageEmployees', 'No pay runs were posted in the year: give the average number of employees');
    averageEmployees = input.averageEmployees;
    employeesBasis = text(input.employeesBasis, 'employeesBasis', 10, 500);
  }
  let size: ReturnType<typeof companySize> | { size: null; reason: string };
  try {
    size = companySize({ turnoverMinor: pnl.summary.turnoverMinor, balanceSheetTotalMinor: sheet.totals.assetsMinor, averageEmployees, periodStart: year.start });
  } catch (error) {
    if (!(error instanceof DomainError)) throw error;
    size = { size: null, reason: error.message };
  }
  const prior = periods(ctx).filter((period) => period.end < year.start && period.number === 12).at(-1);
  const comparatives = prior
    ? { yearEnd: prior.end, profitAndLoss: profitAndLoss(ctx, { from: periods(ctx).find((period) => period.fiscalYear === prior.fiscalYear && period.number === 1)!.start, to: prior.end }).summary, balanceSheet: balanceSheet(ctx, { asOf: prior.end }).totals }
    : null;
  const ct = ctComputations(ctx).filter((entry) => entry.periodStart >= year.start && entry.periodEnd <= year.end);
  const head = watermark(ctx);
  const chain = verifyChain(ctx);
  if (!chain.intact) throw new DomainError('FINANCE_CHAIN_BROKEN', `The posted sequence is broken at ${chain.brokenAt}: no pack is generated on it.`, 409);
  const register = fixedAssets(ctx);
  const leaseRegister = leases(ctx);
  const manifest = {
    entity: { legalName: settings.legalName, companyNumber: settings.companyNumber, registrationType: settings.registrationType, framework: settings.framework, frameworkLabel: FRAMEWORKS[settings.framework], currency: 'GBP' },
    period: { start: year.start, end: year.end, label: year.label },
    size: { ...size, inputs: { turnoverMinor: pnl.summary.turnoverMinor, balanceSheetTotalMinor: sheet.totals.assetsMinor, averageEmployees, employeesBasis }, auditExemptionDetermined: false },
    audit: { status: review.review.auditStatus, basis: review.review.auditBasis, reviewedBy: review.review.reviewedBy, current: review.current },
    ledger: { sequence: head.sequence, chainHash: head.chainHash, intact: chain.intact },
    close: year.periods.map((period) => ({ id: period.id, closedAt: period.closeSnapshot?.closedAt ?? null, trialBalanceHash: period.closeSnapshot?.trialBalanceHash ?? null, gatesHash: period.closeSnapshot?.gatesHash ?? null })),
    trialBalance: { hash: tb.hash, rows: tb.rows, balanced: tb.balanced },
    statements: { profitAndLoss: { sections: pnl.sections, summary: pnl.summary }, balanceSheet: { assets: sheet.assets, liabilities: sheet.liabilities, equity: sheet.equity, totals: sheet.totals, currentYearProfitMinor: sheet.currentYearProfitMinor, restrictedCashMinor: sheet.restrictedCashMinor } },
    comparatives,
    comparativesNote: comparatives ? `Prior year to ${comparatives.yearEnd} from these books` : 'No prior year is kept in these books: comparatives come from the previous accounts and are entered by the accountant in the full accounts.',
    tax: {
      corporationTax: company ? ct.map((entry) => ({ id: entry.id, status: entry.status, contentHash: entry.contentHash, taxMinor: entry.taxMinor })) : null,
      vatReturns: vatReturns(ctx).filter((entry) => entry.periodEnd >= year.start && entry.periodEnd <= year.end).map((entry) => ({ id: entry.id, periodEnd: entry.periodEnd, status: entry.status })),
    },
    fromTheRegisters: {
      fixedAssets: { count: register.length, costMinor: register.reduce((sum, asset) => sum + asset.costMinor, 0), netBookValueMinor: register.reduce((sum, asset) => sum + asset.netBookValueMinor, 0) },
      leases: { count: leaseRegister.length, liabilityMinor: leaseRegister.reduce((sum, lease) => sum + lease.liabilityMinor, 0) },
      averageEmployees,
    },
    notGenerated: 'The full accounts with their notes and policies, the iXBRL computation, the CT600 and any auditor’s report are produced in other software by the accountant and attached by hash. Micro-entity and small-company accounts for Companies House can be generated here in iXBRL from these figures.',
  };
  const required: ArtifactKind[] = ['FULL_ACCOUNTS'];
  if (company) required.push('IXBRL_ACCOUNTS', 'IXBRL_COMPUTATION', 'CT600');
  if (settings.companyNumber) required.push('PUBLIC_FILING_EXTRACT');
  if (review.review.auditStatus === 'AUDIT_REQUIRED') required.push('AUDIT_REPORT');
  const edition = (packs(ctx).filter((pack) => pack.yearEnd === year.end).at(-1)?.edition ?? 0) + 1;
  const at = nowIso();
  if (previous) {
    const { version: _v, ...rest } = previous;
    write(ctx, { eventType: 'FINANCE_PACK_SUPERSEDED', entity: entityOf(ctx, PACK, previous.id), nextState: { ...rest, status: 'SUPERSEDED', history: [...rest.history, { at, by: ctx.auth.actorId, status: 'SUPERSEDED', note: amendment ? `Amended by edition ${edition}: ${amendment.reason}` : `Replaced by edition ${edition}` }] } });
  }
  const body = { manifest, artifacts: [] as StatutoryPack['artifacts'], ledgerFingerprint: fingerprintThrough(postedJournals(ctx), year.end) };
  const pack: StatutoryPack = {
    id: `PACK-${year.end}-e${edition}`,
    edition,
    yearStart: year.start,
    yearEnd: year.end,
    status: 'GENERATED',
    ...body,
    requiredArtifacts: required,
    manifestHash: hashPack(body),
    submissions: [],
    history: [{ at, by: ctx.auth.actorId, status: 'GENERATED' }],
    generatedBy: ctx.auth.actorId,
    generatedAt: at,
    ...(amendment ? { amends: amendment } : {}),
  };
  write(ctx, { eventType: 'FINANCE_PACK_GENERATED', entity: entityOf(ctx, PACK, pack.id), nextState: pack, reason: amendment ? `Amended statutory pack for the year to ${year.end}: ${amendment.reason}` : `Statutory pack for the year to ${year.end}` });
  return pack;
}

function save(ctx: EngineContext, current: StatutoryPack & { version: number }, { eventType }: { eventType: string }, changes: Partial<StatutoryPack>, note?: string): StatutoryPack {
  const { version: _v, ...rest } = current;
  const status = changes.status ?? rest.status;
  const next: StatutoryPack = { ...rest, ...changes, history: [...rest.history, { at: nowIso(), by: ctx.auth.actorId, status, ...(note ? { note } : {}) }] };
  write(ctx, { eventType, entity: entityOf(ctx, PACK, current.id), nextState: next, ...(note ? { reason: note } : {}) });
  return next;
}

/** The books moved into the year after the pack was generated. */
const booksMoved = (ctx: EngineContext, pack: StatutoryPack) => fingerprintThrough(postedJournals(ctx), pack.yearEnd) !== pack.ledgerFingerprint;

/** Attach a document the accountant produced elsewhere, by its SHA-256. Any approval given is withdrawn: the pack changed. */
export function attachArtifact(ctx: EngineContext, id: string, input: { kind: string; sha256: string; reference: string }): StatutoryPack {
  guard(ctx, 'U');
  personOnly(ctx, 'Attaching to the statutory pack');
  requireFunction(ctx, ['ACCOUNTANT', 'CONTROLLER'], 'Attaching to the statutory pack');
  const current = requirePack(ctx, id);
  if (current.status === 'SUPERSEDED' || current.status === 'FILING_READY') throw new DomainError('FINANCE_PACK_STATE', `${id} is ${current.status.toLowerCase().replace('_', ' ')}.`, 409);
  const kind = oneOf(input.kind, 'kind', Object.keys(ARTIFACT_KINDS) as ArtifactKind[]);
  const sha256 = String(input.sha256 ?? '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(sha256)) invalid('sha256', 'The SHA-256 of the file, 64 hexadecimal characters');
  const reference = text(input.reference, 'reference', 3, 200);
  const artifacts = [...current.artifacts.filter((entry) => entry.kind !== kind), { kind, sha256, reference, by: ctx.auth.actorId, at: nowIso() }];
  const manifestHash = hashPack({ manifest: current.manifest, artifacts, ledgerFingerprint: current.ledgerFingerprint });
  const { version: _v, accountantReview: _a, directorApproval: _d, ...rest } = current;
  const withdrawn = Boolean(current.accountantReview || current.directorApproval);
  const next: StatutoryPack = { ...rest, artifacts, manifestHash, status: 'GENERATED', history: [...rest.history, { at: nowIso(), by: ctx.auth.actorId, status: 'GENERATED', note: `${kind} attached${withdrawn ? '; approvals withdrawn' : ''}` }] };
  write(ctx, { eventType: 'FINANCE_PACK_ARTIFACT_ATTACHED', entity: entityOf(ctx, PACK, id), nextState: next, reason: `${ARTIFACT_KINDS[kind]}: ${reference}` });
  return next;
}

/** The accountant reviews the pack as it is, by its hash. */
export function reviewPack(ctx: EngineContext, id: string, input: { hash: string; note: string }): StatutoryPack {
  guard(ctx, 'A');
  personOnly(ctx, 'Reviewing the statutory pack');
  requireFunction(ctx, 'ACCOUNTANT', 'Reviewing the statutory pack');
  const current = requirePack(ctx, id);
  if (current.status !== 'GENERATED') throw new DomainError('FINANCE_PACK_STATE', 'Only a generated pack is reviewed.', 409);
  if (input.hash !== current.manifestHash) throw new DomainError('FINANCE_STALE_DECISION', 'The pack changed after you read it.', 409);
  if (booksMoved(ctx, current)) throw new DomainError('FINANCE_STALE_DECISION', 'The books moved into the year after the pack was generated. Generate it again.', 409);
  const note = text(input.note, 'note', 5, 1000);
  return save(ctx, current, { eventType: 'FINANCE_PACK_ACCOUNTANT_REVIEWED' }, { status: 'ACCOUNTANT_REVIEWED', accountantReview: { by: ctx.auth.actorId, at: nowIso(), hash: current.manifestHash, note } }, note);
}

/** A director approves the exact pack the accountant reviewed: never the reviewer. */
export function approvePack(ctx: EngineContext, id: string, input: { hash: string; note: string }): StatutoryPack {
  guard(ctx, 'A');
  personOnly(ctx, 'Approving the statutory pack');
  requireFunction(ctx, 'DIRECTOR', 'Approving the statutory pack');
  const current = requirePack(ctx, id);
  if (current.status !== 'ACCOUNTANT_REVIEWED') throw new DomainError('FINANCE_PACK_STATE', 'The accountant reviews the pack before a director approves it.', 409);
  independent(ctx, current.accountantReview?.by, 'Approving the statutory pack');
  if (input.hash !== current.manifestHash || current.accountantReview?.hash !== current.manifestHash) throw new DomainError('FINANCE_STALE_DECISION', 'The pack changed after it was reviewed.', 409);
  if (booksMoved(ctx, current)) throw new DomainError('FINANCE_STALE_DECISION', 'The books moved into the year after the pack was generated. Generate it again.', 409);
  const note = text(input.note, 'note', 5, 1000);
  return save(ctx, current, { eventType: 'FINANCE_PACK_DIRECTOR_APPROVED' }, { status: 'DIRECTOR_APPROVED', directorApproval: { by: ctx.auth.actorId, at: nowIso(), hash: current.manifestHash, note } }, note);
}

/**
 * C12-E. Accounts generated here passed the structural check before they were
 * kept (declaration, well-formed XHTML, schema reference, every context and
 * unit resolving, required facts present); the taxonomy itself is checked by
 * Companies House when the accounts are filed. A file attached from other
 * software was checked by that software.
 */
function ixbrlGate(pack: StatutoryPack): { id: string; title: string; status: 'PASS' | 'BLOCKED'; detail: string } {
  const title = 'iXBRL accounts checked';
  if (!pack.requiredArtifacts.includes('IXBRL_ACCOUNTS')) return { id: 'C12-E', title, status: 'PASS', detail: 'No iXBRL accounts are required of this entity' };
  const attached = pack.artifacts.find((entry) => entry.kind === 'IXBRL_ACCOUNTS');
  if (!attached) return { id: 'C12-E', title, status: 'BLOCKED', detail: 'No iXBRL accounts attached or generated' };
  if (pack.accounts && pack.accounts.sha256 === attached.sha256) return { id: 'C12-E', title, status: 'PASS', detail: `Generated here and checked: ${pack.accounts.validation.facts} facts in ${pack.accounts.validation.contexts} contexts, FRC ${pack.accounts.taxonomy.suite} taxonomy. Companies House validates the taxonomy on filing.` };
  return { id: 'C12-E', title, status: 'PASS', detail: 'Attached from other software, which checked it; CONSTRUX did not generate this file' };
}

/** C12: the approvals are of the pack as it is now, everything required is attached, and the books have not moved. */
export function packGates(ctx: EngineContext, id: string) {
  guardRead(ctx);
  const pack = requirePack(ctx, id);
  const missing = pack.requiredArtifacts.filter((kind) => !pack.artifacts.some((entry) => entry.kind === kind));
  const gates = [
    { id: 'C12-A', title: 'Required documents attached', status: missing.length ? 'BLOCKED' : 'PASS', detail: missing.length ? `Missing: ${missing.map((kind) => ARTIFACT_KINDS[kind]).join('; ')}` : `${pack.artifacts.length} attached by SHA-256` },
    { id: 'C12-B', title: 'Accountant review of this exact pack', status: pack.accountantReview?.hash === pack.manifestHash ? 'PASS' : 'BLOCKED', detail: pack.accountantReview ? `Reviewed ${pack.accountantReview.at.slice(0, 10)}` : 'Not reviewed' },
    { id: 'C12-C', title: 'Director approval of the reviewed hash', status: pack.directorApproval?.hash === pack.manifestHash ? 'PASS' : 'BLOCKED', detail: pack.directorApproval ? `Approved ${pack.directorApproval.at.slice(0, 10)}` : 'Not approved' },
    { id: 'C12-D', title: 'Books unchanged since the pack was generated', status: booksMoved(ctx, pack) ? 'BLOCKED' : 'PASS', detail: booksMoved(ctx, pack) ? 'A journal was posted into the year: generate the pack again' : 'The journals behind the year are those the pack was generated on' },
    ixbrlGate(pack),
  ] as Array<{ id: string; title: string; status: 'PASS' | 'BLOCKED'; detail: string }>;
  return { pack, gates, blocked: gates.some((gate) => gate.status === 'BLOCKED') };
}

export function markFilingReady(ctx: EngineContext, id: string): StatutoryPack {
  guard(ctx, 'A');
  personOnly(ctx, 'Marking the pack ready to file');
  requireFunction(ctx, ['CONTROLLER', 'ACCOUNTANT'], 'Marking the pack ready to file');
  const current = requirePack(ctx, id);
  if (current.status !== 'DIRECTOR_APPROVED') throw new DomainError('FINANCE_PACK_STATE', 'A director approves the pack before it is ready to file.', 409);
  const { gates, blocked } = packGates(ctx, id);
  if (blocked) throw new DomainError('FINANCE_PACK_BLOCKED', gates.filter((gate) => gate.status === 'BLOCKED').map((gate) => `${gate.id} ${gate.title}: ${gate.detail}`).join(' | '), 409);
  return save(ctx, current, { eventType: 'FINANCE_PACK_FILING_READY' }, { status: 'FILING_READY' }, 'C12 passed');
}

/** Record that the pack went to an authority outside CONSTRUX: labelled as externally submitted until its receipt is recorded. */
export function recordPackSubmission(ctx: EngineContext, id: string, input: { authority: string; channel: string; submittedOn: string; reference: string }): StatutoryPack {
  guard(ctx, 'U');
  personOnly(ctx, 'Recording a filing');
  requireFunction(ctx, ['ACCOUNTANT', 'CONTROLLER', 'TAX'], 'Recording a filing');
  const current = requirePack(ctx, id);
  if (current.status !== 'FILING_READY') throw new DomainError('FINANCE_PACK_STATE', 'Only a filing-ready pack is submitted.', 409);
  const authority = oneOf(input.authority, 'authority', AUTHORITIES);
  if (!current.requiredArtifacts.includes('PUBLIC_FILING_EXTRACT')) invalid('authority', 'This entity files no accounts at Companies House');
  if (!current.amends && packFiling(ctx, current.yearEnd, authority) === 'ACCEPTED') throw new DomainError('FINANCE_PACK_SUBMITTED', 'Companies House has already accepted accounts for this year: correcting them is an amended edition.', 409);
  const earlier = current.submissions.find((entry) => entry.authority === authority && entry.state !== 'NOT_DELIVERED');
  if (earlier) throw new DomainError('FINANCE_PACK_SUBMITTED', earlier.state === 'REJECTED' ? 'This edition was rejected: correct it in a new edition of the pack, reviewed and approved again.' : earlier.channel === 'CONSTRUX_XML_GATEWAY' ? 'This edition was sent through the XML Gateway; fetch its outcome from Companies House.' : 'This edition is already with the authority; record its outcome.', 409);
  const submittedOn = isoDate(input.submittedOn, 'submittedOn');
  if (submittedOn > nowIso().slice(0, 10)) invalid('submittedOn', 'Not in the future');
  const submission: Submission = { authority, channel: oneOf(input.channel, 'channel', ['ACCOUNTANT_EXPORT', 'COMMERCIAL_SOFTWARE'] as const), state: 'SUBMITTED_EXTERNALLY', submittedOn, reference: text(input.reference, 'reference', 3, 120), payloadHash: current.manifestHash, by: ctx.auth.actorId, at: nowIso() };
  return save(ctx, current, { eventType: 'FINANCE_PACK_SUBMISSION_RECORDED' }, { submissions: [...current.submissions, submission] }, `${authority}: ${submission.reference}`);
}

/** The authority's answer, from its receipt. A rejection needs a corrected version and fresh approvals. */
export function recordPackOutcome(ctx: EngineContext, id: string, input: { authority: string; outcome: string; on: string; receiptReference: string; reason?: string }): StatutoryPack {
  guard(ctx, 'U');
  personOnly(ctx, 'Recording a filing outcome');
  requireFunction(ctx, ['ACCOUNTANT', 'CONTROLLER', 'TAX'], 'Recording a filing outcome');
  const current = requirePack(ctx, id);
  const authority = oneOf(input.authority, 'authority', AUTHORITIES);
  const index = current.submissions.findIndex((entry) => entry.authority === authority && entry.state === 'SUBMITTED_EXTERNALLY');
  if (index < 0) throw new DomainError('FINANCE_PACK_STATE', `Nothing is awaiting ${authority}'s answer on this pack.`, 409);
  const outcome = oneOf(input.outcome, 'outcome', ['ACCEPTED', 'REJECTED'] as const);
  const reason = outcome === 'REJECTED' ? text(input.reason, 'reason', 5, 1000) : optionalText(input.reason, 'reason', 1000);
  const submissions = current.submissions.map((entry, at) => (at === index ? { ...entry, state: outcome, outcome: { on: isoDate(input.on, 'on'), receiptReference: text(input.receiptReference, 'receiptReference', 3, 120), ...(reason ? { reason } : {}), by: ctx.auth.actorId, at: nowIso() } } : entry));
  return save(ctx, current, { eventType: 'FINANCE_PACK_OUTCOME_RECORDED' }, { submissions }, `${authority} ${outcome.toLowerCase()}`);
}

/** Where an authority's filing of a year's accounts stands, for the obligations calendar. A message the gateway refused was never filed. */
export function packFiling(ctx: EngineContext, yearEnd: string, authority: Authority): Submission['state'] | null {
  const submissions = packs(ctx).filter((pack) => pack.yearEnd === yearEnd).flatMap((pack) => pack.submissions).filter((entry) => entry.authority === authority && entry.state !== 'NOT_DELIVERED');
  if (submissions.some((entry) => entry.state === 'ACCEPTED')) return 'ACCEPTED';
  return submissions.at(-1)?.state ?? null;
}

/** Each financial year: whether it is closed, its live pack, the Companies House filing and the CT600 as recorded on the computation. */
export function packOverview(ctx: EngineContext) {
  guardRead(ctx);
  const all = periods(ctx);
  const computations = ctComputations(ctx);
  const years = [...new Set(all.map((period) => period.fiscalYear))].map((label) => {
    const year = all.filter((period) => period.fiscalYear === label);
    const start = year[0]!.start;
    const end = year.at(-1)!.end;
    const live = livePack(ctx, end);
    return {
      label,
      start,
      end,
      closed: year.length === 12 && year.every((period) => period.status === 'HARD_CLOSED'),
      openPeriods: year.filter((period) => period.status !== 'HARD_CLOSED').map((period) => period.id),
      packId: live?.id ?? null,
      companiesHouse: packFiling(ctx, end, 'COMPANIES_HOUSE'),
      ct600: computations.filter((entry) => entry.periodStart >= start && entry.periodEnd <= end).map((entry) => ({ id: entry.id, status: entry.status, receiptReference: entry.submission?.receiptReference ?? null })),
    };
  });
  return {
    years,
    packs: packs(ctx).map((pack) => ({ ...pack, gates: pack.status === 'SUPERSEDED' ? [] : packGates(ctx, pack.id).gates })),
    artifactKinds: ARTIFACT_KINDS,
    label: COMPANIES_HOUSE_LABEL,
  };
}
