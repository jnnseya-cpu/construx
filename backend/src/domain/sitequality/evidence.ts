import { decimal } from '../../core/decimal.ts';
import { DomainError } from '../../core/errors.ts';
import { authorise, registerEvidence, write, type EngineContext } from '../../engines/context.ts';
import { findByHashInProject } from '../../evidence/registry.ts';
import { isCalendarDate } from '../dates.ts';
import { payloadHash, type CommandKey } from '../purchasing/commands.ts';
import { calibrationBlockedReason } from '../qualitycontrol.ts';

/**
 * Site evidence for an inspection: what was captured, how, when and where, and
 * the signals that it may not be what it seems.
 *
 * - **Offline-safe.** A capture is keyed by the id the device gave it. The same
 *   capture synced twice is one record; the same id with different content is
 *   refused rather than overwritten.
 * - **Transport duplicates aggregate.** The same file (by hash) on the same
 *   inspection is one item of evidence however often it arrives.
 * - **Reuse is a signal, not a verdict.** The same file on another inspection,
 *   or a near match by perceptual hash, is flagged for the reviewer: different
 *   photos of the same work corroborate, the same photo of other work does not.
 * - **Originals are kept.** Derivatives (annotated, redacted, resized) are
 *   recorded beside the original by hash, never in place of it.
 * - **A measurement is only a measurement when it is calibrated.** The
 *   instrument's calibration is read from the instrument register at the
 *   capture date; a registered scan records its transformation, anchors,
 *   coverage and residual. Without either, the evidence supports qualitative
 *   checks only.
 */

export const EVIDENCE_KINDS = ['PHOTO', 'VIDEO', 'DOCUMENT', 'TEST_RECORD', 'SURVEY', 'SCAN'] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

const HASH = /^(sha256:)?[a-f0-9]{64}$/i;
const PHASH = /^[a-f0-9]{16}$/i;
/** Perceptual hashes this close (bits of 64) are treated as the same picture for the reviewer to look at. */
export const NEAR_DUPLICATE_BITS = 6;

export type Measurement = {
  value: string;
  unit: string;
  /** ± about the value, in the same unit. */
  uncertainty: string;
  datum?: string;
  instrumentId?: string;
  registration?: { coordinateSystem: string; transformation: string; anchors: string[]; coveragePercent: string; residual: string; algorithmVersion: string };
  /** Derived, never declared: the instrument was in calibration on the day, or the registration was recorded. */
  calibrated: boolean;
  calibrationNote?: string;
};

export type TestRecord = { name: string; result: 'PASS' | 'FAIL'; signedBy: string; testedOn: string; instrumentId?: string; values?: string };

export type EvidenceCapture = {
  id: string;
  inspectionId: string;
  originalHash: string;
  derivativeHashes: string[];
  kind: EvidenceKind;
  origin: 'IN_APP' | 'UPLOAD';
  capturedAt: string;
  uploadedAt: string;
  uploader: string;
  zone: string;
  assetRef?: string;
  gps?: { lat: number; lng: number; accuracyM: number };
  declaredStage: string;
  views: string[];
  records: string[];
  preCover?: boolean;
  perceptualHash?: string;
  measurement?: Measurement;
  testRecord?: TestRecord;
  /** Signals for the reviewer. */
  reusedFrom?: string[];
  similarTo?: Array<{ evidenceId: string; inspectionId: string; distance: number }>;
  arrivals: number;
  createdBy: CommandKey;
};

export const evidenceRef = (id: string) => ({ refType: 'EvidenceCapture', refId: id });

export function evidenceFor(ctx: EngineContext, inspectionId: string): EvidenceCapture[] {
  return ctx.ledger.list(ctx.projectId, 'EvidenceCapture').map((record) => record.state as unknown as EvidenceCapture).filter((entry) => entry.inspectionId === inspectionId);
}

function hamming(a: string, b: string): number {
  let x = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
  let bits = 0;
  while (x > 0n) {
    bits += Number(x & 1n);
    x >>= 1n;
  }
  return bits;
}

const list = (value: unknown, field: string) =>
  [...new Set((Array.isArray(value) ? value : []).map((entry) => String(entry ?? '').trim()).filter(Boolean))].map((entry) => {
    if (entry.length > 120) throw new DomainError('EVIDENCE_FIELD', `${field}: each name is at most 120 characters.`, 422, [{ field, message: 'shorter' }]);
    return entry;
  });

export type EvidenceInput = {
  captureId: string;
  originalHash: string;
  derivativeHashes?: string[];
  kind: string;
  origin: 'IN_APP' | 'UPLOAD';
  capturedAt: string;
  zone: string;
  assetRef?: string;
  gps?: { lat: number; lng: number; accuracyM: number };
  declaredStage: string;
  views?: string[];
  records?: string[];
  preCover?: boolean;
  perceptualHash?: string;
  measurement?: Omit<Measurement, 'calibrated' | 'calibrationNote'>;
  testRecord?: TestRecord;
};

/**
 * Attach a capture to an inspection that is still collecting evidence. Returns
 * the record and whether it was new. The caller has checked the inspection is
 * open and who may add to it.
 */
export function attachEvidence(ctx: EngineContext, inspectionId: string, input: EvidenceInput): { evidence: EvidenceCapture; created: boolean } {
  authorise(ctx, 'QUALITY_COMMISSIONING', 'C');
  const id = String(input.captureId ?? '').trim();
  if (!/^[A-Za-z0-9-]{8,64}$/.test(id)) throw new DomainError('EVIDENCE_FIELD', 'Each capture carries the id its device gave it (8 to 64 letters, digits or dashes), which is how a re-sync is recognised.', 422, [{ field: 'captureId', message: 'the device id' }]);
  const hash = payloadHash('evidence.attach', { inspectionId, ...input });
  const existing = ctx.ledger.get(evidenceRef(id));
  if (existing) {
    const state = existing.state as unknown as EvidenceCapture;
    if (state.createdBy.hash !== hash) throw new DomainError('IDEMPOTENCY_CONFLICT', `Capture ${id} has already been synced with different content. A new capture needs a new id.`, 409);
    return { evidence: state, created: false };
  }
  const given = String(input.originalHash ?? '');
  if (!HASH.test(given)) throw new DomainError('EVIDENCE_FIELD', 'The original file is recorded by its SHA-256.', 422, [{ field: 'originalHash', message: 'a SHA-256' }]);
  // One spelling, the platform's: the file store and the upload route key on it.
  const originalHash = `sha256:${given.toLowerCase().replace(/^sha256:/, '')}`;
  const own = evidenceFor(ctx, inspectionId);
  const twin = own.find((entry) => entry.originalHash === originalHash);
  if (twin) {
    // The same file again on the same inspection: one item of evidence, arrived twice.
    const next: EvidenceCapture = { ...twin, arrivals: twin.arrivals + 1 };
    write(ctx, { eventType: 'EVIDENCE_CAPTURE_REPEATED', entity: evidenceRef(twin.id), nextState: next as unknown as Record<string, unknown>, reason: `The same file arrived again (${id}); kept as one item of evidence` });
    return { evidence: next, created: false };
  }
  if (!(EVIDENCE_KINDS as readonly string[]).includes(String(input.kind))) throw new DomainError('EVIDENCE_FIELD', `Evidence is one of ${EVIDENCE_KINDS.join(', ')}.`, 422, [{ field: 'kind', message: 'choose one' }]);
  if (input.origin !== 'IN_APP' && input.origin !== 'UPLOAD') throw new DomainError('EVIDENCE_FIELD', 'Captured in the app, or uploaded from elsewhere.', 422, [{ field: 'origin', message: 'IN_APP or UPLOAD' }]);
  const capturedAt = String(input.capturedAt ?? '');
  if (Number.isNaN(Date.parse(capturedAt))) throw new DomainError('EVIDENCE_FIELD', 'When it was captured, as the device recorded it.', 422, [{ field: 'capturedAt', message: 'a time' }]);
  const uploadedAt = new Date().toISOString();
  if (Date.parse(capturedAt) > Date.parse(uploadedAt) + 5 * 60_000) throw new DomainError('EVIDENCE_FIELD', 'A capture cannot be later than its upload.', 422, [{ field: 'capturedAt', message: 'not in the future' }]);
  const derivativeHashes = [...new Set((input.derivativeHashes ?? []).map(String))];
  if (derivativeHashes.some((entry) => !HASH.test(entry))) throw new DomainError('EVIDENCE_FIELD', 'Each derivative is recorded by its SHA-256.', 422, [{ field: 'derivativeHashes', message: 'SHA-256 each' }]);
  if (input.perceptualHash !== undefined && !PHASH.test(String(input.perceptualHash))) throw new DomainError('EVIDENCE_FIELD', 'A perceptual hash is 16 hexadecimal characters.', 422, [{ field: 'perceptualHash', message: '64-bit hex' }]);
  let gps: EvidenceCapture['gps'];
  if (input.gps) {
    const { lat, lng, accuracyM } = input.gps;
    if (![lat, lng, accuracyM].every((value) => typeof value === 'number' && Number.isFinite(value)) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || accuracyM < 0) {
      throw new DomainError('EVIDENCE_FIELD', 'GPS is a latitude, longitude and accuracy in metres.', 422, [{ field: 'gps', message: 'lat, lng, accuracy' }]);
    }
    gps = { lat, lng, accuracyM };
  }
  let measurement: Measurement | undefined;
  if (input.measurement) {
    const raw = input.measurement;
    const value = decimal(raw.value, 'measurement.value', { places: 6, allowZero: true, allowNegative: true });
    const uncertainty = decimal(raw.uncertainty, 'measurement.uncertainty', { places: 6, allowZero: true });
    const unit = String(raw.unit ?? '').trim();
    if (!unit) throw new DomainError('EVIDENCE_FIELD', 'A measurement carries its unit.', 422, [{ field: 'measurement.unit', message: 'the unit' }]);
    let calibrated = false;
    let calibrationNote: string;
    if (raw.instrumentId) {
      const blocked = calibrationBlockedReason(ctx, String(raw.instrumentId), capturedAt.slice(0, 10));
      calibrated = !blocked;
      calibrationNote = blocked ?? 'Instrument in calibration on the capture date.';
    } else if (raw.registration) {
      const registration = raw.registration;
      const coverage = decimal(registration.coveragePercent, 'measurement.registration.coveragePercent', { places: 2, allowZero: true });
      decimal(registration.residual, 'measurement.registration.residual', { places: 6, allowZero: true });
      calibrated = (registration.anchors ?? []).length >= 3 && Number(coverage) > 0;
      calibrationNote = calibrated ? `Registered to ${registration.coordinateSystem} on ${(registration.anchors ?? []).length} anchors.` : 'Registration has fewer than three anchors or no coverage; it supports no measurement.';
    } else {
      calibrationNote = 'No instrument and no registration: a photograph supports qualitative checks only.';
    }
    measurement = {
      value,
      unit,
      uncertainty,
      ...(raw.datum ? { datum: String(raw.datum).slice(0, 120) } : {}),
      ...(raw.instrumentId ? { instrumentId: String(raw.instrumentId) } : {}),
      ...(raw.registration ? { registration: { ...raw.registration, anchors: (raw.registration.anchors ?? []).map(String).slice(0, 100) } } : {}),
      calibrated,
      calibrationNote,
    };
  }
  let testRecord: TestRecord | undefined;
  if (input.testRecord) {
    const raw = input.testRecord;
    if (raw.result !== 'PASS' && raw.result !== 'FAIL') throw new DomainError('EVIDENCE_FIELD', 'A test record passed or failed.', 422, [{ field: 'testRecord.result', message: 'PASS or FAIL' }]);
    if (!isCalendarDate(String(raw.testedOn))) throw new DomainError('EVIDENCE_FIELD', 'The date of the test.', 422, [{ field: 'testRecord.testedOn', message: 'YYYY-MM-DD' }]);
    if (raw.instrumentId) {
      const blocked = calibrationBlockedReason(ctx, String(raw.instrumentId), String(raw.testedOn));
      if (blocked) throw new DomainError('INSTRUMENT_NOT_CALIBRATED', `The test was taken with an instrument out of calibration: ${blocked}`, 422, [{ field: 'testRecord.instrumentId', message: 'out of calibration' }]);
    }
    testRecord = { name: String(raw.name ?? '').trim().slice(0, 200), result: raw.result, signedBy: String(raw.signedBy ?? '').trim().slice(0, 200), testedOn: String(raw.testedOn), ...(raw.instrumentId ? { instrumentId: String(raw.instrumentId) } : {}), ...(raw.values ? { values: String(raw.values).slice(0, 2000) } : {}) };
    if (!testRecord.name || !testRecord.signedBy) throw new DomainError('EVIDENCE_FIELD', 'A test record names the test and who signed it.', 422, [{ field: 'testRecord', message: 'name and signatory' }]);
  }
  // Signals: the same file, or a near-identical picture, already used on other work.
  const elsewhere = ctx.ledger.list(ctx.projectId, 'EvidenceCapture').map((record) => record.state as unknown as EvidenceCapture).filter((entry) => entry.inspectionId !== inspectionId);
  const reusedFrom = elsewhere.filter((entry) => entry.originalHash === originalHash).map((entry) => entry.inspectionId);
  const similarTo = input.perceptualHash
    ? elsewhere
        .filter((entry) => entry.perceptualHash && entry.originalHash !== originalHash)
        .map((entry) => ({ evidenceId: entry.id, inspectionId: entry.inspectionId, distance: hamming(entry.perceptualHash!, String(input.perceptualHash)) }))
        .filter((entry) => entry.distance <= NEAR_DUPLICATE_BITS)
    : [];
  const evidence: EvidenceCapture = {
    id,
    inspectionId,
    originalHash,
    derivativeHashes,
    kind: input.kind as EvidenceKind,
    origin: input.origin,
    capturedAt,
    uploadedAt,
    uploader: ctx.auth.actorId,
    zone: String(input.zone ?? '').trim().slice(0, 200),
    ...(input.assetRef ? { assetRef: String(input.assetRef).trim().slice(0, 120) } : {}),
    ...(gps ? { gps } : {}),
    declaredStage: String(input.declaredStage ?? '').trim().slice(0, 60),
    views: list(input.views, 'views'),
    records: list(input.records, 'records'),
    ...(input.preCover !== undefined ? { preCover: input.preCover === true } : {}),
    ...(input.perceptualHash ? { perceptualHash: String(input.perceptualHash).toLowerCase() } : {}),
    ...(measurement ? { measurement } : {}),
    ...(testRecord ? { testRecord } : {}),
    ...(reusedFrom.length ? { reusedFrom: [...new Set(reusedFrom)] } : {}),
    ...(similarTo.length ? { similarTo } : {}),
    arrivals: 1,
    createdBy: { key: id, hash },
  };
  if (!evidence.zone) throw new DomainError('EVIDENCE_FIELD', 'Where it was captured: the zone or location.', 422, [{ field: 'zone', message: 'the zone' }]);
  // The file itself is supplied through the platform's evidence store, which
  // accepts bytes only for a hash the ledger already records as evidence.
  if (!findByHashInProject(ctx.ledger, ctx.projectId, originalHash)) {
    registerEvidence(ctx, { type: 'SITE_QUALITY_EVIDENCE', hash: originalHash, description: `${evidence.kind.toLowerCase()} for ${inspectionId} at ${evidence.zone}`, linkedEntities: [{ refType: 'SiteInspection', refId: inspectionId }] });
  }
  write(ctx, { eventType: 'EVIDENCE_SUBMITTED', entity: evidenceRef(id), nextState: evidence as unknown as Record<string, unknown>, reason: `${evidence.kind.toLowerCase()} ${evidence.origin === 'IN_APP' ? 'captured in the app' : 'uploaded'} for ${inspectionId}${reusedFrom.length ? '; the same file is on other work' : ''}${similarTo.length ? '; a near match is on other work' : ''}` });
  return { evidence, created: true };
}
