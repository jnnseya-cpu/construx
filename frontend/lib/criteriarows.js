/**
 * Inspection criteria as rows a person can type, and back.
 *
 * A criteria set was drafted as JSON in a text box: every field present, every
 * bracket matched, by somebody whose job is quality on site. This writes the
 * same set as four short tables — one row per criterion, then the tolerances,
 * lot plans and document references that hang off them by criterion id — the
 * form the earned value baseline already uses. The server still validates
 * everything; this only refuses what it cannot read as rows, naming the row.
 */

const split = (row) => row.split('|').map((part) => part.trim());
const rowsOf = (text) =>
  String(text ?? '')
    .split('\n')
    .map((row, index) => ({ line: index + 1, row: row.trim() }))
    .filter((entry) => entry.row);
const items = (text) => String(text ?? '').split(';').map((part) => part.trim()).filter(Boolean);

/** Flags a criterion row may carry, besides the defaults (mandatory, seen any time, no waiver). */
export const CRITERION_FLAGS = { optional: 'not mandatory', 'before-concealment': 'seen before it is covered', waiver: 'an absent witness may be waived' };

export const CRITERIA_COLUMNS = 'id | stage | trade | component | what is checked | comparison | views (;) | records (;) | risk | freshness days | inspector role | flags';
export const TOLERANCE_COLUMNS = 'id | expected | unit | lower | upper';
export const SAMPLING_COLUMNS = 'id | lot size | minimum records';
export const REFERENCE_COLUMNS = 'id | document | kind | where in it';

/** The four row tables for a criteria set. */
export function criteriaToRows(criteria) {
  return {
    criteria: criteria
      .map((c) => {
        const flags = [c.mandatory === false ? 'optional' : '', c.beforeConcealment ? 'before-concealment' : '', c.witnessWaiverAllowed ? 'waiver' : ''].filter(Boolean).join(', ');
        return [c.id, c.stageReference, c.trade, c.componentType, c.observation, c.comparison, (c.requiredViews ?? []).join('; '), (c.requiredRecords ?? []).join('; '), c.risk, c.freshnessDays, c.inspectorRole, flags].join(' | ');
      })
      .join('\n'),
    tolerances: criteria.filter((c) => c.expected).map((c) => [c.id, c.expected.value, c.expected.unit, c.expected.lower, c.expected.upper].join(' | ')).join('\n'),
    sampling: criteria.filter((c) => c.sampling).map((c) => [c.id, c.sampling.lotSize, c.sampling.minimumRecords].join(' | ')).join('\n'),
    references: criteria.flatMap((c) => (c.references ?? []).map((r) => [c.id, r.container, r.kind, r.pointer].join(' | '))).join('\n'),
  };
}

/**
 * The criteria set the four tables describe. Throws, naming the table and row,
 * where a row cannot be read; whether a criterion is *right* is the server's to
 * say, and it says so per criterion.
 */
export function rowsToCriteria(values) {
  const fail = (table, line, message) => {
    throw new Error(`${table}, row ${line}: ${message}`);
  };
  const criteria = rowsOf(values.criteria).map(({ line, row }) => {
    const cells = split(row);
    if (cells.length < 11 || cells.length > 12) fail('Criteria', line, `expected ${CRITERIA_COLUMNS}; found ${cells.length} columns.`);
    const [id, stageReference, trade, componentType, observation, comparison, views, records, risk, freshness, inspectorRole, flagText = ''] = cells;
    if (!id) fail('Criteria', line, 'each criterion has an id.');
    const flags = flagText.split(',').map((flag) => flag.trim().toLowerCase()).filter(Boolean);
    const unknown = flags.find((flag) => !(flag in CRITERION_FLAGS));
    if (unknown) fail('Criteria', line, `"${unknown}" is not a flag; use ${Object.keys(CRITERION_FLAGS).join(', ')}.`);
    const days = Number(freshness);
    if (freshness === '' || !Number.isInteger(days)) fail('Criteria', line, 'freshness is a whole number of days.');
    return {
      id,
      stageReference,
      trade,
      componentType,
      observation,
      comparison: comparison.toUpperCase(),
      requiredViews: items(views),
      requiredRecords: items(records),
      risk: risk.toUpperCase(),
      freshnessDays: days,
      inspectorRole,
      mandatory: !flags.includes('optional'),
      beforeConcealment: flags.includes('before-concealment'),
      witnessWaiverAllowed: flags.includes('waiver'),
      references: [],
    };
  });
  if (criteria.length === 0) throw new Error('Criteria: write at least one criterion row.');
  const byId = new Map();
  for (const criterion of criteria) {
    if (byId.has(criterion.id)) throw new Error(`Criteria: ${criterion.id} is written twice.`);
    byId.set(criterion.id, criterion);
  }
  const owner = (table, line, id) => byId.get(id) ?? fail(table, line, `${id || '(blank)'} is not a criterion above.`);

  for (const { line, row } of rowsOf(values.tolerances)) {
    const cells = split(row);
    if (cells.length !== 5) fail('Tolerances', line, `expected ${TOLERANCE_COLUMNS}.`);
    const [id, value, unit, lower, upper] = cells;
    const criterion = owner('Tolerances', line, id);
    if (criterion.expected) fail('Tolerances', line, `${id} has a tolerance already.`);
    criterion.expected = { value, unit, lower, upper };
  }
  for (const { line, row } of rowsOf(values.sampling)) {
    const cells = split(row);
    if (cells.length !== 3) fail('Lot plans', line, `expected ${SAMPLING_COLUMNS}.`);
    const [id, lotSize, minimumRecords] = cells;
    const criterion = owner('Lot plans', line, id);
    if (criterion.sampling) fail('Lot plans', line, `${id} has a lot plan already.`);
    criterion.sampling = { lotSize: Number(lotSize), minimumRecords: Number(minimumRecords) };
  }
  for (const { line, row } of rowsOf(values.references)) {
    const cells = split(row);
    if (cells.length !== 4) fail('References', line, `expected ${REFERENCE_COLUMNS}.`);
    const [id, container, kind, pointer] = cells;
    owner('References', line, id).references.push({ container, kind: kind.toUpperCase(), pointer });
  }
  return criteria;
}
