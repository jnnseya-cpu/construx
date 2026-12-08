import { decimal } from '../../core/decimal.ts';
import { DomainError } from '../../core/errors.ts';
import { authorise, authoriseAny, write, type EngineContext } from '../../engines/context.ts';
import { isCalendarDate } from '../dates.ts';
import { fileEvidence, payloadHash, type CommandKey } from '../purchasing/commands.ts';
import { calibrationBlockedReason } from '../qualitycontrol.ts';
import type { Registration } from './registration.ts';
import { compareFingerprints, deviceMatches, isMaskedFingerprint } from '../../../../shared/fingerprint.js';
import type { MaskedFingerprint } from '../../evidence/fingerprint.ts';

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
/**
 * The older 64-bit hashes this close (bits of 64) are treated as the same
 * picture. Used only where a capture has no masked fingerprint — one recorded
 * before they existed. That hash is unreliable on plain pictures (copies of a
 * mostly-sky photograph measured 20 to 32 bits apart), which is why the masked
 * one replaced it; see `shared/fingerprint.js`.
 */
export const NEAR_DUPLICATE_BITS = 6;

/** The server's own fingerprint of the stored bytes, or why it could not read them. */
export type ServerFingerprint =
  | { status: 'COMPUTED'; hash: string; masked?: MaskedFingerprint; confidentBits?: number; algorithm: string; width: number; height: number; at: string }
  | { status: 'NOT_READ'; reason: string; algorithm: string; at: string };

const confident = (fingerprint: MaskedFingerprint) => [...fingerprint.mask].reduce((sum, digit) => sum + ((parseInt(digit, 16).toString(2).match(/1/g) ?? []).length), 0);

export type Measurement = {
  value: string;
  unit: string;
  /** ± about the value, in the same unit. */
  uncertainty: string;
  datum?: string;
  instrumentId?: string;
  /** Derived, never declared: the instrument was in calibration on the day, or the photograph's registration to its drawing holds (`registration.ts`). */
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
  /** The device's masked fingerprint (`shared/fingerprint.js`), where it sent one. */
  perceptualFingerprint?: MaskedFingerprint;
  /** Computed by the server when the bytes arrive. Where present it is the fingerprint the near-match check uses. */
  serverFingerprint?: ServerFingerprint;
  /** Fitted by the server from points marked on the photograph and its drawing (`registration.ts`). */
  registration?: Registration;
  /** Notes pinned to a point on the picture, in its own pixels. Added, never edited; the picture itself is never changed. */
  notes?: EvidenceNote[];
  /** The device sent a fingerprint that is not this picture's. */
  fingerprintDisagrees?: { declared: string; distance: number; disagreement?: number; shared?: number; overlap?: number };
  measurement?: Measurement;
  testRecord?: TestRecord;
  /** Signals for the reviewer. */
  reusedFrom?: string[];
  similarTo?: Array<{ evidenceId: string; inspectionId: string; distance: number; shared?: number; basis?: 'MASKED' | 'LEGACY' }>;
  arrivals: number;
  createdBy: CommandKey;
};

export const evidenceRef = (id: string) => ({ refType: 'EvidenceCapture', refId: id });

export type EvidenceNote = { id: string; x: number; y: number; text: string; by: string; at: string };

export function evidenceFor(ctx: EngineContext, inspectionId: string): EvidenceCapture[] {
  return ctx.ledger.list(ctx.projectId, 'EvidenceCapture').map((record) => record.state as unknown as EvidenceCapture).filter((entry) => entry.inspectionId === inspectionId);
}

/** The fingerprint a capture is compared by: the server's where it has one, else what the device sent. */
type Probe = { masked?: MaskedFingerprint; legacy?: string };
const fingerprintOf = (entry: Pick<EvidenceCapture, 'serverFingerprint' | 'perceptualHash' | 'perceptualFingerprint'>): Probe => {
  const server = entry.serverFingerprint?.status === 'COMPUTED' ? entry.serverFingerprint : undefined;
  const masked = server?.masked ?? entry.perceptualFingerprint;
  const legacy = server?.hash ?? entry.perceptualHash;
  return { ...(masked ? { masked } : {}), ...(legacy ? { legacy } : {}) };
};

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
  perceptualFingerprint?: MaskedFingerprint;
  measurement?: Omit<Measurement, 'calibrated' | 'calibrationNote'> & { registration?: unknown };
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
  if (input.perceptualFingerprint !== undefined && !isMaskedFingerprint(input.perceptualFingerprint)) throw new DomainError('EVIDENCE_FIELD', 'A fingerprint carries its version, its bits and its confidence mask, 128 hexadecimal characters each.', 422, [{ field: 'perceptualFingerprint', message: 'version, bits, mask' }]);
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
    } else if (raw.registration !== undefined) {
      // A declared registration — a transformation named, anchors listed — is no longer taken on trust.
      throw new DomainError('REGISTRATION_DECLARED', 'A registration is no longer declared at capture. Capture the photograph, then register it to its drawing by marking the same points on both; the server fits it and checks it.', 422, [{ field: 'measurement.registration', message: 'register it after capture' }]);
    } else {
      calibrationNote = 'No instrument and no registration yet: register the photograph to its drawing, or the measurement supports qualitative checks only.';
    }
    measurement = {
      value,
      unit,
      uncertainty,
      ...(raw.datum ? { datum: String(raw.datum).slice(0, 120) } : {}),
      ...(raw.instrumentId ? { instrumentId: String(raw.instrumentId) } : {}),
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
  const similarTo = nearMatches(elsewhere, originalHash, { ...(input.perceptualFingerprint ? { masked: input.perceptualFingerprint } : {}), ...(input.perceptualHash ? { legacy: String(input.perceptualHash).toLowerCase() } : {}) });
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
    ...(input.perceptualFingerprint ? { perceptualFingerprint: { version: input.perceptualFingerprint.version, bits: input.perceptualFingerprint.bits, mask: input.perceptualFingerprint.mask } } : {}),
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
  fileEvidence(ctx, { type: 'SITE_QUALITY_EVIDENCE', hash: originalHash, description: `${evidence.kind.toLowerCase()} for ${inspectionId} at ${evidence.zone}`, linkedEntities: [{ refType: 'SiteInspection', refId: inspectionId }] });
  write(ctx, { eventType: 'EVIDENCE_SUBMITTED', entity: evidenceRef(id), nextState: evidence as unknown as Record<string, unknown>, reason: `${evidence.kind.toLowerCase()} ${evidence.origin === 'IN_APP' ? 'captured in the app' : 'uploaded'} for ${inspectionId}${reusedFrom.length ? '; the same file is on other work' : ''}${similarTo.length ? '; a near match is on other work' : ''}` });
  return { evidence, created: true };
}

/**
 * The other work this picture nearly matches. By the masked fingerprints where
 * both have one — the same picture only where enough confident bits agree and
 * the confident areas coincide; a picture too plain to compare matches nothing.
 * Only where one side predates them, by the older 64-bit hash.
 */
function nearMatches(elsewhere: EvidenceCapture[], originalHash: string, probe: Probe): NonNullable<EvidenceCapture['similarTo']> {
  const found: NonNullable<EvidenceCapture['similarTo']> = [];
  for (const entry of elsewhere.filter((candidate) => candidate.originalHash !== originalHash)) {
    const theirs = fingerprintOf(entry);
    if (probe.masked && theirs.masked) {
      const compared = compareFingerprints(probe.masked, theirs.masked);
      if (compared.verdict === 'NEAR') found.push({ evidenceId: entry.id, inspectionId: entry.inspectionId, distance: compared.disagree, shared: compared.shared, basis: 'MASKED' });
    } else if (probe.legacy && theirs.legacy) {
      const distance = hamming(theirs.legacy, probe.legacy);
      if (distance <= NEAR_DUPLICATE_BITS) found.push({ evidenceId: entry.id, inspectionId: entry.inspectionId, distance, basis: 'LEGACY' });
    }
  }
  return found;
}

/**
 * Record the server's own fingerprint on every capture of this project that
 * names these bytes and has none yet, and check again for near matches on other
 * work with it. Called when the bytes arrive (and at capture, where the bytes
 * are already held). A capture already fingerprinted is left alone, so a second
 * upload of the same bytes records nothing twice.
 */
export function recordServerFingerprint(ctx: EngineContext, hash: string, read: { hash: string; width: number; height: number; masked?: MaskedFingerprint } | { reason: string }, algorithm: string): EvidenceCapture[] {
  const originalHash = `sha256:${hash.toLowerCase().replace(/^sha256:/, '')}`;
  const all = ctx.ledger.list(ctx.projectId, 'EvidenceCapture').map((record) => record.state as unknown as EvidenceCapture);
  const at = new Date().toISOString();
  const updated: EvidenceCapture[] = [];
  for (const capture of all.filter((entry) => entry.originalHash === originalHash && !entry.serverFingerprint)) {
    const serverFingerprint: ServerFingerprint =
      'hash' in read
        ? { status: 'COMPUTED', hash: read.hash, ...(read.masked ? { masked: read.masked, confidentBits: confident(read.masked) } : {}), algorithm, width: read.width, height: read.height, at }
        : { status: 'NOT_READ', reason: read.reason.slice(0, 300), algorithm, at };
    const elsewhere = all.filter((entry) => entry.inspectionId !== capture.inspectionId);
    const similarTo = 'hash' in read ? nearMatches(elsewhere, originalHash, { ...(read.masked ? { masked: read.masked } : {}), legacy: read.hash }) : (capture.similarTo ?? []);
    // The device's fingerprint against the server's, on the bits both are confident of. The older hash is not used
    // for this: on a plain picture it disagreed with itself, and would accuse an honest device.
    const declared = 'hash' in read && read.masked && capture.perceptualFingerprint ? deviceMatches(capture.perceptualFingerprint, read.masked) : undefined;
    const disagrees = declared && !declared.matches;
    const next: EvidenceCapture = {
      ...capture,
      serverFingerprint,
      ...(disagrees ? { fingerprintDisagrees: { declared: capture.perceptualFingerprint!.bits.slice(0, 16), distance: declared!.disagree, disagreement: declared!.disagreement, shared: declared!.shared, overlap: declared!.overlap } } : {}),
    };
    if (similarTo.length) next.similarTo = similarTo;
    else delete next.similarTo;
    write(ctx, {
      eventType: 'EVIDENCE_FINGERPRINTED',
      entity: evidenceRef(capture.id),
      nextState: next as unknown as Record<string, unknown>,
      reason:
        'hash' in read
          ? `Fingerprint of ${capture.kind.toLowerCase()} for ${capture.inspectionId} computed by the server from the stored file${similarTo.length ? '; a near match is on other work' : ''}${next.fingerprintDisagrees ? `; the device's fingerprint is not this picture's (${declared!.basis === 'ELSEWHERE' ? `confident in different places, ${Math.round(declared!.overlap * 100)}% overlap` : `disagrees on ${Math.round(declared!.disagreement * 100)}% of ${declared!.shared} shared confident bits`})` : ''}`
          : `The server could not fingerprint ${capture.kind.toLowerCase()} for ${capture.inspectionId}: ${serverFingerprint.status === 'NOT_READ' ? serverFingerprint.reason : ''}`,
    });
    updated.push(next);
  }
  return updated;
}

/**
 * Pin a note to a point on a picture — what a reviewer, or whoever took it,
 * wants the next reader to see there. The picture is not touched: notes sit
 * beside it, by its own pixels, and show on it and, where it is registered, on
 * its drawing. A note is added and never edited, at any stage of the
 * inspection. Keyed by the id its device gave it, so a re-sent note is one
 * note.
 */
export function annotateEvidence(ctx: EngineContext, inspectionId: string, evidenceId: string, input: { noteId: string; x: number; y: number; text: string }): EvidenceCapture {
  authoriseAny(ctx, [['QUALITY_COMMISSIONING', 'C'], ['QUALITY_COMMISSIONING', 'A']]);
  const capture = evidenceFor(ctx, inspectionId).find((entry) => entry.id === evidenceId);
  if (!capture) throw new DomainError('EVIDENCE_NOT_FOUND', 'No such evidence on this inspection.', 404);
  const noteId = String(input.noteId ?? '').trim();
  if (!/^[A-Za-z0-9-]{8,64}$/.test(noteId)) throw new DomainError('EVIDENCE_FIELD', 'Each note carries the id its device gave it (8 to 64 letters, digits or dashes).', 422, [{ field: 'noteId', message: 'the device id' }]);
  const text = String(input.text ?? '').trim();
  if (text.length < 2 || text.length > 500) throw new DomainError('EVIDENCE_FIELD', 'A note says something, in at most 500 characters.', 422, [{ field: 'text', message: '2 to 500 characters' }]);
  const { x, y } = input;
  const size = capture.serverFingerprint?.status === 'COMPUTED' ? capture.serverFingerprint : undefined;
  if (![x, y].every((value) => typeof value === 'number' && Number.isFinite(value) && value >= 0) || (size && (x > size.width || y > size.height))) {
    throw new DomainError('EVIDENCE_FIELD', size ? `A note is pinned inside the ${size.width} × ${size.height} picture.` : 'A note is pinned at a point on the picture, in its pixels.', 422, [{ field: 'x', message: 'on the picture' }]);
  }
  const existing = (capture.notes ?? []).find((note) => note.id === noteId);
  if (existing) {
    if (existing.text !== text || existing.x !== x || existing.y !== y || existing.by !== ctx.auth.actorId) throw new DomainError('IDEMPOTENCY_CONFLICT', `Note ${noteId} was already added with different content. A new note needs a new id.`, 409);
    return capture;
  }
  if ((capture.notes ?? []).length >= 200) throw new DomainError('EVIDENCE_FIELD', 'A picture carries at most 200 notes.', 422, [{ field: 'text', message: 'too many notes' }]);
  const note: EvidenceNote = { id: noteId, x, y, text, by: ctx.auth.actorId, at: new Date().toISOString() };
  const next: EvidenceCapture = { ...capture, notes: [...(capture.notes ?? []), note] };
  write(ctx, { eventType: 'EVIDENCE_NOTE_ADDED', entity: evidenceRef(capture.id), nextState: next as unknown as Record<string, unknown>, reason: `Note on ${capture.kind.toLowerCase()} for ${inspectionId} at (${Math.round(x)}, ${Math.round(y)}): ${text.slice(0, 120)}` });
  return next;
}
