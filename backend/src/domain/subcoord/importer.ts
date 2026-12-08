import { canonicalize, sha256 } from '../../core/canonical.ts';
import { DomainError } from '../../core/errors.ts';
import { authorise, type EngineContext } from '../../engines/context.ts';
import { parseCsv } from '../purchasing/erpimport.ts';
import { coordinationOf, draftScope, ENDED, issuedScope, normaliseUnit, packageOf, revisionsOf, scopeFindings, softOverlaps, type ScopeRevision, type ScopeUnit, type WorkType } from './packages.ts';
import { requireCoordination } from './shared.ts';

/**
 * Scope units in bulk, from a spreadsheet.
 *
 * Staged, never written blind. Every call reads the file and answers with what
 * it would make of it: each row accepted or refused with the reason (the same
 * rules a hand-drafted revision is held to — one implementation,
 * `normaliseUnit`), the keys it would add, change and remove, the findings the
 * resulting draft would carry, and a hash of exactly that result. Committing
 * takes the hash back: if the file, the mode, the issued revision or the open
 * draft changed in between, the hash no longer matches and nothing is written.
 * A file with any refused row is not committed at all — a half-imported scope
 * is the omission the specification exists to prevent.
 *
 * What is written is an ordinary draft revision (amending an open one), so
 * issuing it is still a separate, approved step, and ownership still follows
 * the lineage only through a restructure — an import never moves who owns
 * what.
 *
 * Columns: key, deliverable, location, workType, quantity, unit, criteria
 * (separated by semicolons), cdeReference, phase. The first row names them.
 * Comma-separated (a saved file) or tab-separated (cells pasted from a
 * spreadsheet).
 */

export const SCOPE_COLUMNS = ['key', 'deliverable', 'location', 'workType', 'quantity', 'unit', 'criteria', 'cdeReference', 'phase'] as const;
const REQUIRED = ['key', 'deliverable', 'location', 'workType', 'criteria'] as const;
export const IMPORT_ROW_LIMIT = 2000;

export type ImportInput = { csv: string; basedOn: number; mode: 'MERGE' | 'REPLACE'; confirm?: string };

function stage(ctx: EngineContext, packageId: string, input: ImportInput) {
  const pkg = packageOf(ctx, packageId);
  const coordination = coordinationOf(pkg);
  if (ENDED.includes(coordination.lifecycle)) throw new DomainError('PACKAGE_ENDED', `Package ${coordination.code} is ${coordination.lifecycle.toLowerCase()}; its scope is history.`, 409);
  if (input.mode !== 'MERGE' && input.mode !== 'REPLACE') throw new DomainError('FIELD_INVALID', 'The mode is MERGE (change and add by key) or REPLACE (the file is the whole scope).', 422, [{ field: 'mode', message: 'MERGE or REPLACE' }]);
  const issued = issuedScope(ctx, packageId);
  if (input.basedOn !== (issued?.revision ?? 0)) throw new DomainError('REVISION_STALE', `You staged on revision ${input.basedOn}; the issued scope is at revision ${issued?.revision ?? 0}. Stage it again.`, 412);
  const draft = revisionsOf(ctx, packageId).at(-1);
  const current: ScopeRevision | undefined = draft?.status === 'DRAFT' ? draft : issued;

  let rows: string[][];
  const textIn = String(input.csv ?? '');
  const firstLine = textIn.split(/\r?\n/, 1)[0] ?? '';
  try {
    // Cells pasted from a spreadsheet arrive tab-separated; a file arrives as CSV.
    rows = firstLine.includes('\t') && !firstLine.includes(',')
      ? textIn.split(/\r?\n/).map((line) => line.split('\t')).filter((row) => row.some((value) => value.trim() !== ''))
      : parseCsv(textIn);
  } catch {
    throw new DomainError('IMPORT_MALFORMED', 'The file ends inside a quoted field.', 422, [{ field: 'csv', message: 'Malformed' }]);
  }
  const header = (rows.shift() ?? []).map((value) => value.trim());
  const missing = REQUIRED.filter((column) => !header.includes(column));
  if (missing.length) throw new DomainError('IMPORT_COLUMNS', `The first row names the columns; missing: ${missing.join(', ')}. Columns: ${SCOPE_COLUMNS.join(', ')}.`, 422, [{ field: 'csv', message: `Missing ${missing.join(', ')}` }]);
  if (rows.length === 0) throw new DomainError('IMPORT_EMPTY', 'The file has a header and no rows.', 422, [{ field: 'csv', message: 'No rows' }]);
  if (rows.length > IMPORT_ROW_LIMIT) throw new DomainError('IMPORT_TOO_LARGE', `At most ${IMPORT_ROW_LIMIT} rows per file; this one has ${rows.length}.`, 413);

  const cell = (row: string[], column: (typeof SCOPE_COLUMNS)[number]) => (header.includes(column) ? (row[header.indexOf(column)] ?? '').trim() : '');
  const accepted: ScopeUnit[] = [];
  const refused: Array<{ row: number; key: string; field: string; message: string }> = [];
  const seen = new Map<string, number>();
  rows.forEach((row, index) => {
    const line = index + 2;
    try {
      const quantity = cell(row, 'quantity');
      const unit = normaliseUnit(
        {
          key: cell(row, 'key'),
          deliverable: cell(row, 'deliverable'),
          location: cell(row, 'location'),
          workType: cell(row, 'workType').toUpperCase() as WorkType,
          ...(quantity ? { quantity, unit: cell(row, 'unit') } : {}),
          acceptanceCriteria: cell(row, 'criteria').split(';').map((item) => item.trim()).filter(Boolean),
          ...(cell(row, 'cdeReference') ? { cdeReference: cell(row, 'cdeReference') } : {}),
          ...(cell(row, 'phase') ? { phase: cell(row, 'phase') } : {}),
        },
        `row ${line}`,
      );
      if (seen.has(unit.key)) {
        refused.push({ row: line, key: unit.key, field: 'key', message: `${unit.key} is also on row ${seen.get(unit.key)}.` });
        return;
      }
      seen.set(unit.key, line);
      accepted.push(unit);
    } catch (error) {
      const fieldErrors = (error as { fieldErrors?: Array<{ field: string }> }).fieldErrors ?? [];
      refused.push({ row: line, key: cell(row, 'key'), field: fieldErrors[0]?.field.replace(/^row \d+\.?/, '') || 'row', message: (error as Error).message });
    }
  });

  const before = new Map((current?.units ?? []).map((unit) => [unit.key, unit]));
  const strip = (unit: ScopeUnit): Omit<ScopeUnit, 'pinned'> => {
    const { pinned: _pinned, ...rest } = unit;
    return rest;
  };
  const merged = input.mode === 'REPLACE' ? accepted : [...[...before.values()].map((unit) => accepted.find((row) => row.key === unit.key) ?? strip(unit)), ...accepted.filter((row) => !before.has(row.key))];
  const added = merged.filter((unit) => !before.has(unit.key)).map((unit) => unit.key);
  const changed = merged.filter((unit) => before.has(unit.key) && canonicalize(strip(before.get(unit.key)!)) !== canonicalize(strip(unit))).map((unit) => unit.key);
  const removed = [...before.keys()].filter((key) => !merged.some((unit) => unit.key === key));
  const units = merged.map(strip);
  const hash = sha256(canonicalize({ packageId, basedOn: input.basedOn, mode: input.mode, draft: draft?.status === 'DRAFT' ? `${draft.revision}:${draft.draftedAt}` : null, units }));
  const hypothetical = { ...(current ?? { id: 'staged', projectId: ctx.projectId, packageId, revision: input.basedOn + 1, inclusions: [], exclusions: [], assumptions: [], draftedBy: ctx.auth.actorId, draftedAt: new Date().toISOString() }), status: 'DRAFT', units } as ScopeRevision;
  return {
    code: coordination.code,
    current,
    units,
    preview: {
      packageId,
      mode: input.mode,
      basedOn: input.basedOn,
      rows: rows.length,
      accepted: accepted.length,
      refused,
      added,
      changed,
      removed,
      findings: refused.length ? [] : [...scopeFindings(ctx, packageId, hypothetical), ...softOverlaps(ctx, packageId, hypothetical)],
      hash,
      committable: refused.length === 0 && (added.length + changed.length + removed.length > 0),
    },
  };
}

/** Stage a file: what it would make of the scope, with the hash a commit must quote. Writes nothing. */
export function stageScopeImport(ctx: EngineContext, packageId: string, input: Omit<ImportInput, 'confirm'>) {
  requireCoordination(ctx);
  authorise(ctx, 'WORKPACKAGES_TASKS', 'U');
  return { ...stage(ctx, packageId, input).preview, dryRun: true as const };
}

/** Commit exactly what was staged, as a draft revision — or nothing. */
export function commitScopeImport(ctx: EngineContext, packageId: string, input: ImportInput) {
  requireCoordination(ctx);
  authorise(ctx, 'WORKPACKAGES_TASKS', 'U');
  const staged = stage(ctx, packageId, input);
  if (staged.preview.refused.length) throw new DomainError('IMPORT_HAS_REFUSED_ROWS', `${staged.preview.refused.length} row${staged.preview.refused.length === 1 ? ' was' : 's were'} refused; correct the file and stage it again. Nothing was imported.`, 422);
  if (!input.confirm || input.confirm !== staged.preview.hash) throw new DomainError('IMPORT_CHANGED', 'The file, the mode or the scope changed since it was staged. Stage it again and confirm what it shows now.', 412, [{ field: 'confirm', message: 'Stage again' }]);
  if (!staged.preview.committable) throw new DomainError('IMPORT_NO_CHANGE', `The file makes no change to ${staged.code}'s scope.`, 409);
  const result = draftScope(ctx, packageId, {
    basedOn: input.basedOn,
    units: staged.units,
    inclusions: staged.current?.inclusions ?? [],
    exclusions: staged.current?.exclusions ?? [],
    assumptions: staged.current?.assumptions ?? [],
  });
  return { ...staged.preview, dryRun: false as const, revision: result.revision, findings: result.findings };
}
