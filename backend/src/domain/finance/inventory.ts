/**
 * Materials held in stock (specification §10.2, §13.2 C06).
 *
 * An order finance codes to stock (account 1200, naming the item) posts its
 * deliveries to inventory instead of to project cost — purchasing's receipt is
 * the stock receipt, so nothing is keyed twice. Stock is issued to a project
 * as its materials cost at the weighted average cost, returned from it the
 * same way, and moved between the company's own stores at no profit. Stock is
 * never issued below nil. A count that differs from the book, or a write-down
 * for loss or obsolescence, waits for a controller or director who did not
 * propose it before it posts. The unit-cost method is weighted average; FIFO
 * is not offered.
 */
import { DomainError, NotFoundError } from '../../core/errors.ts';
import { write, type EngineContext } from '../../engines/context.ts';
import { invalid, isoDate, minor, oneOf, tenantProject, text } from '../commercialrisk/common.ts';
import { entityOf, guard, guardRead, independent, nowIso, personOnly, requireFunction, stateOf, states, gbp } from './common.ts';
import { postSource, sourceJournal, subledgerBalance, type LineInput } from './ledger.ts';
import { CODING, postingDate, type PurchaseCoding } from './p2p.ts';
import { requireSettings } from './setup.ts';

export const STOCK_ITEM = 'FinanceStockItem';
export const INVENTORY = '1200';
const MATERIALS = '5020';
const WRITE_DOWN = '7030';

/** Quantities are held in thousandths of the item's unit. */
const toThousandths = (value: unknown, field: string): number => {
  const number = typeof value === 'string' ? Number(value) : value;
  if (typeof number !== 'number' || !Number.isFinite(number) || number <= 0 || number > 1_000_000_000) invalid(field, 'A quantity more than nil');
  return Math.round((number as number) * 1000);
};

export type StockMovement = {
  id: string;
  kind: 'ISSUE' | 'RETURN' | 'TRANSFER' | 'COUNT' | 'WRITE_DOWN';
  date: string;
  location: string;
  toLocation?: string;
  projectId?: string;
  costCode?: string;
  /** Signed effect on the quantity at `location` (a transfer adds the same at `toLocation`). */
  quantityThousandths: number;
  /** Signed effect on the stock value. */
  valueMinor: number;
  status: 'POSTED' | 'PROPOSED' | 'DECLINED';
  note: string;
  journalId?: string;
  by: string;
  at: string;
  decidedBy?: string;
  decidedAt?: string;
  decisionNote?: string;
};

export type StockItem = {
  id: string;
  code: string;
  description: string;
  unit: string;
  receivingLocation: string;
  locations: string[];
  costMethod: 'WEIGHTED_AVERAGE';
  movements: StockMovement[];
  createdBy: string;
  createdAt: string;
};

export const stockItems = (ctx: EngineContext) => states<StockItem>(ctx, STOCK_ITEM).sort((a, b) => a.code.localeCompare(b.code));
export const stockItemOf = (ctx: EngineContext, id: string) => stateOf<StockItem>(ctx, STOCK_ITEM, id);

function requireItem(ctx: EngineContext, id: string) {
  const found = stockItemOf(ctx, id);
  if (!found) throw new NotFoundError('No stock item of this company has that id.');
  return found;
}

export function createItem(ctx: EngineContext, input: { code: string; description: string; unit: string; receivingLocation: string; locations?: string[] }): StockItem {
  guard(ctx, 'C');
  personOnly(ctx, 'Adding a stock item');
  requireFunction(ctx, ['CONTROLLER', 'AP_CLERK'], 'Adding a stock item');
  requireSettings(ctx);
  const code = text(input.code, 'code', 2, 40).toUpperCase();
  if (stockItems(ctx).some((item) => item.code === code)) throw new DomainError('FINANCE_STOCK_EXISTS', `${code} is already a stock item.`, 409);
  const receivingLocation = text(input.receivingLocation, 'receivingLocation', 2, 80);
  const locations = [...new Set([receivingLocation, ...(Array.isArray(input.locations) ? input.locations.map((entry, index) => text(entry, `locations.${index}`, 2, 80)) : [])])];
  const item: StockItem = {
    id: `STK-${String(stockItems(ctx).length + 1).padStart(4, '0')}`,
    code,
    description: text(input.description, 'description', 3, 200),
    unit: text(input.unit, 'unit', 1, 20),
    receivingLocation,
    locations,
    costMethod: 'WEIGHTED_AVERAGE',
    movements: [],
    createdBy: ctx.auth.actorId,
    createdAt: nowIso(),
  };
  write(ctx, { eventType: 'FINANCE_STOCK_ITEM_ADDED', entity: entityOf(ctx, STOCK_ITEM, item.id), nextState: item, reason: item.description });
  return item;
}

/** Deliveries purchasing accepted against orders coded to this item, once their receipt posted. */
function receivedThousandths(ctx: EngineContext, itemId: string): number {
  const orders = new Set(states<PurchaseCoding & { stockItemId?: string }>(ctx, CODING).filter((coding) => coding.stockItemId === itemId).map((coding) => coding.id));
  let total = 0;
  for (const record of ctx.ledger.listByTenant(ctx.tenantId, 'Receipt')) {
    const receipt = record.state as { id: string; orderId: string; kind: string; lines?: Array<{ acceptedQuantity: string }>; returned?: Array<{ quantity: string }> };
    if (!orders.has(receipt.orderId)) continue;
    const returning = receipt.kind === 'RETURN';
    if (!sourceJournal(ctx, { type: 'Receipt', id: receipt.id, revision: 1, eventKind: returning ? 'RETURNED' : 'RECEIVED' })) continue;
    const quantities = returning ? (receipt.returned ?? []).map((line) => line.quantity) : (receipt.lines ?? []).map((line) => line.acceptedQuantity);
    total += (returning ? -1 : 1) * quantities.reduce((sum, quantity) => sum + Math.round(Number(quantity) * 1000), 0);
  }
  return total;
}

/** What is on hand, where, and at what value and average cost. */
export function positionOf(ctx: EngineContext, item: StockItem) {
  const byLocation = new Map<string, number>(item.locations.map((location) => [location, 0]));
  byLocation.set(item.receivingLocation, (byLocation.get(item.receivingLocation) ?? 0) + receivedThousandths(ctx, item.id));
  for (const movement of item.movements) {
    if (movement.status !== 'POSTED') continue;
    byLocation.set(movement.location, (byLocation.get(movement.location) ?? 0) + movement.quantityThousandths);
    if (movement.toLocation) byLocation.set(movement.toLocation, (byLocation.get(movement.toLocation) ?? 0) - movement.quantityThousandths);
  }
  const quantityThousandths = [...byLocation.values()].reduce((sum, value) => sum + value, 0);
  const valueMinor = subledgerBalance(ctx, { type: STOCK_ITEM, id: item.id }, INVENTORY);
  return {
    quantityThousandths,
    valueMinor,
    averageCostMinorPerUnit: quantityThousandths > 0 ? Math.round((valueMinor * 1000) / quantityThousandths) : null,
    byLocation: [...byLocation.entries()].map(([location, quantity]) => ({ location, quantityThousandths: quantity })),
  };
}

/** The value of a quantity at the weighted average; taking all of it takes all of the value. */
function valueAt(position: ReturnType<typeof positionOf>, quantityThousandths: number): number {
  if (quantityThousandths >= position.quantityThousandths) return position.valueMinor;
  return Math.round((position.valueMinor * quantityThousandths) / position.quantityThousandths);
}

function locationOf(item: StockItem, value: unknown, field: string): string {
  const location = text(value, field, 2, 80);
  if (!item.locations.includes(location)) invalid(field, `One of this item's stores: ${item.locations.join(', ')}`);
  return location;
}

function save(ctx: EngineContext, item: StockItem & { version?: number }, movement: StockMovement, { eventType }: { eventType: string }): StockItem {
  const { version: _version, ...rest } = item;
  const next: StockItem = { ...rest, movements: [...rest.movements.filter((entry) => entry.id !== movement.id), movement].sort((a, b) => a.id.localeCompare(b.id)) };
  write(ctx, { eventType, entity: entityOf(ctx, STOCK_ITEM, item.id), nextState: next, reason: movement.note });
  return next;
}

const nextId = (item: StockItem) => `M${String(item.movements.length + 1).padStart(5, '0')}`;

function post(ctx: EngineContext, item: StockItem, movement: { id: string; date: string; narrative: string; lines: LineInput[] }): string {
  const when = postingDate(ctx, movement.date);
  if (!('date' in when)) throw new DomainError('FINANCE_NO_OPEN_PERIOD', 'hold' in when ? when.hold : 'The date is before the books.', 409);
  return postSource(ctx, { source: { type: STOCK_ITEM, id: item.id, revision: 1, eventKind: movement.id, profile: 'inventory-v1' }, accountingDate: when.date, narrative: movement.narrative, lines: movement.lines }).id;
}

/** Issue stock to a project: its materials cost at the weighted average, never below nil. */
export function issueStock(ctx: EngineContext, id: string, input: { date: string; quantity: number | string; location: string; projectId: string; costCode?: string; note: string }): StockItem {
  guard(ctx, 'U');
  personOnly(ctx, 'Issuing stock');
  requireFunction(ctx, ['CONTROLLER', 'AP_CLERK'], 'Issuing stock');
  const item = requireItem(ctx, id);
  const quantity = toThousandths(input.quantity, 'quantity');
  const location = locationOf(item, input.location, 'location');
  const position = positionOf(ctx, item);
  const here = position.byLocation.find((entry) => entry.location === location)?.quantityThousandths ?? 0;
  if (quantity > here) throw new DomainError('FINANCE_NEGATIVE_STOCK', `${location} holds ${here / 1000} ${item.unit} of ${item.code}; ${quantity / 1000} cannot be issued.`, 409, [{ field: 'quantity', message: `at most ${here / 1000}` }]);
  const project = tenantProject(ctx, input.projectId).projectId;
  const valueMinor = valueAt(position, quantity);
  const date = isoDate(input.date, 'date');
  const note = text(input.note, 'note', 3, 500);
  const costCode = input.costCode ? text(input.costCode, 'costCode', 1, 40) : undefined;
  const movementId = nextId(item);
  const sub = { type: STOCK_ITEM, id: item.id };
  const journalId = valueMinor > 0
    ? post(ctx, item, { id: movementId, date, narrative: `${item.code} issued to the project: ${quantity / 1000} ${item.unit}`, lines: [{ account: MATERIALS, debitMinor: valueMinor, projectId: project, ...(costCode ? { costCode } : {}), description: `${item.code} ${item.description}`.slice(0, 200) }, { account: INVENTORY, creditMinor: valueMinor, subledger: sub, description: `${quantity / 1000} ${item.unit} issued` }] })
    : undefined;
  return save(ctx, item, { id: movementId, kind: 'ISSUE', date, location, projectId: project, ...(costCode ? { costCode } : {}), quantityThousandths: -quantity, valueMinor: -valueMinor, status: 'POSTED', note, ...(journalId ? { journalId } : {}), by: ctx.auth.actorId, at: nowIso() }, { eventType: 'FINANCE_STOCK_ISSUED' });
}

/** Unused stock returned from a project at the cost it is held at, never more than the project was issued. */
export function returnStock(ctx: EngineContext, id: string, input: { date: string; quantity: number | string; location: string; projectId: string; note: string }): StockItem {
  guard(ctx, 'U');
  personOnly(ctx, 'Returning stock');
  requireFunction(ctx, ['CONTROLLER', 'AP_CLERK'], 'Returning stock');
  const item = requireItem(ctx, id);
  const quantity = toThousandths(input.quantity, 'quantity');
  const location = locationOf(item, input.location, 'location');
  const project = tenantProject(ctx, input.projectId).projectId;
  const ofProject = item.movements.filter((movement) => movement.status === 'POSTED' && movement.projectId === project && (movement.kind === 'ISSUE' || movement.kind === 'RETURN'));
  const issued = -ofProject.reduce((sum, movement) => sum + movement.quantityThousandths, 0);
  if (quantity > issued) throw new DomainError('FINANCE_RETURN_EXCEEDS_ISSUE', `The project has ${issued / 1000} ${item.unit} of ${item.code} issued and not returned.`, 409, [{ field: 'quantity', message: `at most ${issued / 1000}` }]);
  const issuedValue = -ofProject.reduce((sum, movement) => sum + movement.valueMinor, 0);
  // Back at the cost the project was charged for it, so a return never moves profit.
  const valueMinor = quantity === issued ? issuedValue : Math.round((issuedValue * quantity) / issued);
  const date = isoDate(input.date, 'date');
  const note = text(input.note, 'note', 3, 500);
  const movementId = nextId(item);
  const journalId = valueMinor > 0
    ? post(ctx, item, { id: movementId, date, narrative: `${item.code} returned from the project: ${quantity / 1000} ${item.unit}`, lines: [{ account: INVENTORY, debitMinor: valueMinor, subledger: { type: STOCK_ITEM, id: item.id }, description: `${quantity / 1000} ${item.unit} returned` }, { account: MATERIALS, creditMinor: valueMinor, projectId: project, description: `${item.code} returned to stock` }] })
    : undefined;
  return save(ctx, item, { id: movementId, kind: 'RETURN', date, location, projectId: project, quantityThousandths: quantity, valueMinor, status: 'POSTED', note, ...(journalId ? { journalId } : {}), by: ctx.auth.actorId, at: nowIso() }, { eventType: 'FINANCE_STOCK_RETURNED' });
}

/** Between the company's own stores: quantity moves, value and profit do not. */
export function transferStock(ctx: EngineContext, id: string, input: { date: string; quantity: number | string; from: string; to: string; note: string }): StockItem {
  guard(ctx, 'U');
  personOnly(ctx, 'Transferring stock');
  requireFunction(ctx, ['CONTROLLER', 'AP_CLERK'], 'Transferring stock');
  const item = requireItem(ctx, id);
  const quantity = toThousandths(input.quantity, 'quantity');
  const from = locationOf(item, input.from, 'from');
  const to = locationOf(item, input.to, 'to');
  if (from === to) invalid('to', 'A different store');
  const here = positionOf(ctx, item).byLocation.find((entry) => entry.location === from)?.quantityThousandths ?? 0;
  if (quantity > here) throw new DomainError('FINANCE_NEGATIVE_STOCK', `${from} holds ${here / 1000} ${item.unit}.`, 409, [{ field: 'quantity', message: `at most ${here / 1000}` }]);
  return save(ctx, item, { id: nextId(item), kind: 'TRANSFER', date: isoDate(input.date, 'date'), location: from, toLocation: to, quantityThousandths: -quantity, valueMinor: 0, status: 'POSTED', note: text(input.note, 'note', 3, 500), by: ctx.auth.actorId, at: nowIso() }, { eventType: 'FINANCE_STOCK_TRANSFERRED' });
}

/** A count: agreeing with the book it is recorded; differing, the difference waits for approval. */
export function countStock(ctx: EngineContext, id: string, input: { date: string; location: string; countedQuantity: number | string; note: string }): StockItem {
  guard(ctx, 'U');
  personOnly(ctx, 'Recording a stock count');
  requireFunction(ctx, ['CONTROLLER', 'AP_CLERK'], 'Recording a stock count');
  const item = requireItem(ctx, id);
  const location = locationOf(item, input.location, 'location');
  const counted = input.countedQuantity === 0 || input.countedQuantity === '0' ? 0 : toThousandths(input.countedQuantity, 'countedQuantity');
  const position = positionOf(ctx, item);
  const book = position.byLocation.find((entry) => entry.location === location)?.quantityThousandths ?? 0;
  const difference = counted - book;
  const valueMinor = difference === 0 ? 0 : difference < 0 ? -valueAt(position, -difference) : Math.round(((position.averageCostMinorPerUnit ?? 0) * difference) / 1000);
  if (item.movements.some((movement) => movement.status === 'PROPOSED')) throw new DomainError('FINANCE_STOCK_PENDING', 'A count or write-down of this item is waiting for approval.', 409);
  return save(ctx, item, { id: nextId(item), kind: 'COUNT', date: isoDate(input.date, 'date'), location, quantityThousandths: difference, valueMinor, status: difference === 0 ? 'POSTED' : 'PROPOSED', note: text(input.note, 'note', 3, 500), by: ctx.auth.actorId, at: nowIso() }, { eventType: 'FINANCE_STOCK_COUNTED' });
}

/** A write-down for loss, damage or obsolescence: value only, waiting for approval. */
export function proposeWriteDown(ctx: EngineContext, id: string, input: { date: string; amountMinor: number; reason: string }): StockItem {
  guard(ctx, 'U');
  personOnly(ctx, 'Proposing a stock write-down');
  requireFunction(ctx, ['CONTROLLER', 'AP_CLERK'], 'Proposing a stock write-down');
  const item = requireItem(ctx, id);
  const amount = minor(input.amountMinor, 'amountMinor', { positive: true });
  const position = positionOf(ctx, item);
  if (amount > position.valueMinor) invalid('amountMinor', `At most the value held, ${gbp(position.valueMinor)}`);
  if (item.movements.some((movement) => movement.status === 'PROPOSED')) throw new DomainError('FINANCE_STOCK_PENDING', 'A count or write-down of this item is waiting for approval.', 409);
  return save(ctx, item, { id: nextId(item), kind: 'WRITE_DOWN', date: isoDate(input.date, 'date'), location: item.receivingLocation, quantityThousandths: 0, valueMinor: -amount, status: 'PROPOSED', note: text(input.reason, 'reason', 10, 1000), by: ctx.auth.actorId, at: nowIso() }, { eventType: 'FINANCE_STOCK_WRITE_DOWN_PROPOSED' });
}

/** A controller or director who did not propose it decides a count difference or a write-down. */
export function decideAdjustment(ctx: EngineContext, id: string, input: { movementId: string; decision: 'APPROVE' | 'DECLINE'; note: string }): StockItem {
  guard(ctx, 'A');
  personOnly(ctx, 'Deciding a stock adjustment');
  requireFunction(ctx, ['CONTROLLER', 'DIRECTOR'], 'Deciding a stock adjustment');
  const item = requireItem(ctx, id);
  const movement = item.movements.find((entry) => entry.id === input.movementId);
  if (!movement || movement.status !== 'PROPOSED') throw new DomainError('FINANCE_STOCK_PENDING', 'Nothing of that id is waiting for a decision on this item.', 409);
  independent(ctx, movement.by, 'Deciding a stock adjustment');
  const decision = oneOf(input.decision, 'decision', ['APPROVE', 'DECLINE'] as const);
  const note = text(input.note, 'note', 5, 1000);
  let journalId: string | undefined;
  if (decision === 'APPROVE' && movement.valueMinor !== 0) {
    const amount = Math.abs(movement.valueMinor);
    const sub = { type: STOCK_ITEM, id: item.id };
    const narrative = movement.kind === 'WRITE_DOWN' ? `${item.code} written down: ${movement.note}`.slice(0, 300) : `${item.code} count at ${movement.location}: ${movement.quantityThousandths / 1000} ${item.unit}`;
    journalId = post(ctx, item, {
      id: movement.id,
      date: movement.date,
      narrative,
      lines: movement.valueMinor < 0
        ? [{ account: WRITE_DOWN, debitMinor: amount, description: narrative.slice(0, 200) }, { account: INVENTORY, creditMinor: amount, subledger: sub, description: 'Stock reduced' }]
        : [{ account: INVENTORY, debitMinor: amount, subledger: sub, description: 'Stock found on count' }, { account: WRITE_DOWN, creditMinor: amount, description: narrative.slice(0, 200) }],
    });
  }
  return save(ctx, item, { ...movement, status: decision === 'APPROVE' ? 'POSTED' : 'DECLINED', ...(journalId ? { journalId } : {}), decidedBy: ctx.auth.actorId, decidedAt: nowIso(), decisionNote: note }, { eventType: decision === 'APPROVE' ? 'FINANCE_STOCK_ADJUSTMENT_APPROVED' : 'FINANCE_STOCK_ADJUSTMENT_DECLINED' });
}

export function stockOverview(ctx: EngineContext) {
  guardRead(ctx);
  return stockItems(ctx).map((item) => ({ ...item, position: positionOf(ctx, item), pending: item.movements.filter((movement) => movement.status === 'PROPOSED') }));
}
