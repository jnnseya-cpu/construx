import { DomainError } from '../../core/errors.ts';
import type { EngineContext } from '../../engines/context.ts';
import { intakeRequest, type IntakeInput, type PaymentRequest } from './payments.ts';

/**
 * Supplier bills from the ERP, the accounting authority, by file.
 *
 * Two shapes, one meaning. JSON is a list of bills as the intake takes them.
 * CSV is one row per bill line, grouped into bills by `sourceEventId` (the
 * ERP's own document or ledger id), with these columns:
 *
 *   sourceEventId, supplierPartyId, documentType, documentReference,
 *   documentDate, currency, taxMinor, documentHash, documentFilename,
 *   orderId, orderLineId, quantity, rate
 *
 * Each bill goes through the same intake as one received any other way, so it
 * is deduplicated against the portal copy and the manual copy by supplier,
 * type, reference, checksum and the ERP id. A re-sent file is harmless: every
 * bill's idempotency key is its ERP id.
 */

export const CSV_COLUMNS = [
  'sourceEventId',
  'supplierPartyId',
  'documentType',
  'documentReference',
  'documentDate',
  'currency',
  'taxMinor',
  'documentHash',
  'documentFilename',
  'orderId',
  'orderLineId',
  'quantity',
  'rate',
] as const;

/** RFC 4180 fields: quoted, with doubled quotes inside. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]!;
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"') quoted = true;
    else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field);
      if (row.some((value) => value.trim() !== '')) rows.push(row);
      row = [];
      field = '';
    } else field += char;
  }
  if (quoted) throw new DomainError('ERP_CSV_MALFORMED', 'The file ends inside a quoted field.', 422);
  row.push(field);
  if (row.some((value) => value.trim() !== '')) rows.push(row);
  return rows;
}

export function billsFromCsv(text: string): IntakeInput[] {
  const rows = parseCsv(text);
  const header = rows.shift()?.map((value) => value.trim());
  if (!header || CSV_COLUMNS.some((column) => !header.includes(column))) {
    throw new DomainError('ERP_CSV_COLUMNS', `The first row names the columns: ${CSV_COLUMNS.join(', ')}.`, 422);
  }
  const at = (row: string[], column: (typeof CSV_COLUMNS)[number]) => (row[header.indexOf(column)] ?? '').trim();
  const bills = new Map<string, IntakeInput>();
  rows.forEach((row, index) => {
    const sourceEventId = at(row, 'sourceEventId');
    if (!sourceEventId) throw new DomainError('ERP_CSV_ROW', `Row ${index + 2} has no sourceEventId.`, 422);
    const bill = bills.get(sourceEventId) ?? {
      sourceEventId,
      supplierPartyId: at(row, 'supplierPartyId'),
      documentType: at(row, 'documentType'),
      documentReference: at(row, 'documentReference'),
      documentDate: at(row, 'documentDate'),
      currency: at(row, 'currency'),
      taxMinor: Number(at(row, 'taxMinor') || '0'),
      document: { hash: at(row, 'documentHash'), filename: at(row, 'documentFilename') },
      lines: [],
    };
    bill.lines!.push({ orderId: at(row, 'orderId'), orderLineId: at(row, 'orderLineId'), quantity: at(row, 'quantity'), rate: at(row, 'rate') });
    bills.set(sourceEventId, bill);
  });
  return [...bills.values()];
}

export type ImportOutcome = { sourceEventId: string; outcome: 'RECEIVED' | 'DUPLICATE' | 'REFUSED'; reference?: string; issues?: string[]; error?: string };

/** Take each bill through intake on its own: one bad bill refuses itself, not the file. */
export function importBills(ctx: EngineContext, input: { format: 'JSON' | 'CSV'; bills?: IntakeInput[]; csv?: string }): { outcomes: ImportOutcome[] } {
  const bills = input.format === 'CSV' ? billsFromCsv(String(input.csv ?? '')) : (input.bills ?? []);
  if (bills.length === 0) throw new DomainError('ERP_EMPTY', 'The file holds no bills.', 422);
  if (bills.length > 500) throw new DomainError('ERP_TOO_MANY', 'At most 500 bills in one file.', 422);
  const outcomes = bills.map((bill): ImportOutcome => {
    const sourceEventId = String(bill.sourceEventId ?? '');
    if (!sourceEventId) return { sourceEventId: '', outcome: 'REFUSED', error: 'Each bill carries the ERP’s own id (sourceEventId), which is how a re-sent file is recognised.' };
    try {
      const result: PaymentRequest & { duplicateOf?: string } = intakeRequest(ctx, bill, 'ERP', `erp:${sourceEventId}`);
      return { sourceEventId, outcome: result.duplicateOf ? 'DUPLICATE' : 'RECEIVED', reference: result.reference, ...(result.issues.length ? { issues: result.issues } : {}) };
    } catch (error) {
      return { sourceEventId, outcome: 'REFUSED', error: (error as Error).message };
    }
  });
  return { outcomes };
}
