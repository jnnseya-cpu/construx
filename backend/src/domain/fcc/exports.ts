import { hashState } from '../../core/canonical.ts';
import { write, type EngineContext } from '../../engines/context.ts';
import type { ClientBranding, ExportDocument } from '../../export/exporter.ts';
import { renderPdf } from '../../export/pdf.ts';
import { renderXlsx, type Sheet } from '../../export/xlsx.ts';
import type { Platform } from '../../platform.ts';
import { governanceProject, invalid, today } from '../commercialrisk/common.ts';
import { csvCell } from '../purchasing/payables.ts';
import type { Unit } from './catalogue.ts';
import { leagueTable, summary, type FccQuery, type LeagueTable, type MetricValue, type Summary } from './engine.ts';

/**
 * The Financial Control Centre exported: the eight tiles and the project league
 * table, as PDF (A4 landscape), CSV or a workbook.
 *
 * The figures are the screen's, from the same engine calls with the same query —
 * or the frozen snapshot's, when the period names one — so an export can never
 * say something the screen did not. A figure the identity may not see is
 * exported as "withheld", never as a zero. Every export is recorded: who, when,
 * which format and which query.
 */

export const FCC_EXPORT_FORMATS = ['pdf', 'csv', 'xlsx'] as const;
export type FccExportFormat = (typeof FCC_EXPORT_FORMATS)[number];

type Exported = { contentType: string; filename: string; bytes: Buffer; disposition: 'attachment' };

/** A value as the export prints it: the unit, never a bare number, and never a zero for what is withheld. */
export function displayValue(value: number | null, unit: Unit, status: MetricValue['status']): string {
  if (status === 'WITHHELD') return 'Withheld';
  if (status === 'NO_DATA' || value === null) return 'No data';
  switch (unit) {
    case 'minor':
      return `${value < 0 ? '−' : ''}£${(Math.abs(value) / 100).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    case 'pct':
      return `${value.toLocaleString('en-GB', { maximumFractionDigits: 1 })}%`;
    case 'days':
      return `${value.toLocaleString('en-GB', { maximumFractionDigits: 1 })} days`;
    case 'weeks':
      return `${value.toLocaleString('en-GB', { maximumFractionDigits: 1 })} weeks`;
    case 'hours':
      return `${value.toLocaleString('en-GB', { maximumFractionDigits: 2 })} hours`;
    case 'ratio':
      return value.toLocaleString('en-GB', { maximumFractionDigits: 2 });
    case 'count':
      return value.toLocaleString('en-GB');
  }
}

const ragWord = (rag: string | null, status: MetricValue['status']) => (status === 'WITHHELD' ? 'Withheld' : status === 'NO_DATA' ? 'No data' : rag ? rag[0] + rag.slice(1).toLowerCase() : 'Not rated');

/** The query as a sentence, for the cover and the audit record. */
function describe(view: Summary): string {
  const period = view.period.snapshotId ? `snapshot ${view.period.snapshotId}` : `${view.period.kind} ${view.period.from} to ${view.period.to}`;
  const tags = view.tags.length ? `; tags ${view.tags.map((tag) => `${tag.key}:${tag.value}`).join(', ')}` : '';
  return `${view.scope.name} (${view.level.toLowerCase()}), ${period}, ${view.scenario}, status ${view.status.join(', ')}${tags}`;
}

/** The tile rows every format carries, in the screen's order. */
export function tileRows(view: Summary): Array<{ lens: string; label: string; metric: string; value: number | null; unit: Unit; display: string; rag: string; status: MetricValue['status']; delta: number | null; against: string | null }> {
  return view.tiles.map((tile) => ({
    lens: tile.lens,
    label: tile.label,
    metric: tile.headline.label,
    value: tile.headline.status === 'MEASURED' ? tile.headline.value : null,
    unit: tile.headline.unit,
    display: displayValue(tile.headline.value, tile.headline.unit, tile.headline.status),
    rag: ragWord(tile.headline.rag, tile.headline.status),
    status: tile.headline.status,
    delta: tile.delta?.value ?? null,
    against: tile.delta?.against ?? null,
  }));
}

function leagueRows(table: LeagueTable): string[][] {
  return table.rows.map((row) => [
    row.scope.name,
    ...table.lenses.map((entry) => {
      const cell = row.cells[entry.lens];
      return cell ? `${displayValue(cell.value, entry.metric.unit, cell.status)} (${ragWord(cell.rag, cell.status)})` : '—';
    }),
  ]);
}

export function exportFcc(platform: Platform, ctx: EngineContext, query: FccQuery, format: string, branding: ClientBranding): Exported {
  if (!(FCC_EXPORT_FORMATS as readonly string[]).includes(format)) invalid('format', `One of ${FCC_EXPORT_FORMATS.join(', ')}`);
  const day = today();
  const view = summary(platform, ctx, query, day);
  const table = leagueTable(platform, ctx, query, day);
  const tiles = tileRows(view);
  const generatedAt = new Date().toISOString();
  const id = `${ctx.tenantId}-fcc-export-${hashState({ at: generatedAt, by: ctx.auth.actorId, format, query }).slice(0, 24)}`;
  const stamp = view.period.snapshotId ?? `${view.day}`;
  const base = `financial-control-${view.level.toLowerCase()}-${stamp}`;
  const leagueHeaders = ['Project', ...table.lenses.map((entry) => entry.label)];
  const withheldNote = view.withheld.length
    ? `${view.withheld.length} project${view.withheld.length === 1 ? ' is' : 's are'} withheld from this identity and left out of every figure: ${view.withheld.map((entry) => entry.name).join(', ')}.`
    : 'No project is withheld from this identity.';

  let out: Exported;
  if (format === 'csv') {
    const lines = [
      ['Financial Control Centre', describe(view)],
      ['As at', view.asAt],
      [],
      ['Lens', 'Headline', 'Value', 'Unit', 'Shown as', 'Status', 'RAG', 'Change', 'Against'],
      ...tiles.map((row) => [row.label, row.metric, row.value ?? '', row.unit, row.display, row.status, row.rag, row.delta ?? '', row.against ?? '']),
      [],
      leagueHeaders,
      ...leagueRows(table),
      [],
      ['Coverage', `${view.coverage.inFilter} of ${view.coverage.projects} projects in the filter; ${view.coverage.withheld} withheld`],
    ];
    out = { contentType: 'text/csv; charset=utf-8', filename: `${base}.csv`, bytes: Buffer.from(lines.map((line) => line.map(csvCell).join(',')).join('\r\n') + '\r\n', 'utf8'), disposition: 'attachment' };
  } else if (format === 'xlsx') {
    const sheets: Sheet[] = [
      {
        name: 'Tiles',
        headers: ['Lens', 'Headline', 'Value', 'Unit', 'Shown as', 'Status', 'RAG', 'Change', 'Against'],
        rows: tiles.map((row) => [row.label, row.metric, row.value, row.unit, row.display, row.status, row.rag, row.delta, row.against]),
        widths: [22, 40, 16, 8, 20, 12, 10, 12, 30],
      },
      { name: 'League table', headers: leagueHeaders, rows: leagueRows(table), widths: [34, ...table.lenses.map(() => 24)] },
      {
        name: 'About',
        rows: [['View', describe(view)], ['As at', view.asAt], ['Settings', view.settingsSource === 'ACCOUNT' ? 'The company’s own' : 'The starter template'], ['Coverage', `${view.coverage.inFilter} of ${view.coverage.projects} projects in the filter`], ['Withheld', withheldNote]],
        widths: [14, 100],
      },
    ];
    out = { contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', filename: `${base}.xlsx`, bytes: Buffer.from(renderXlsx(sheets, branding)), disposition: 'attachment' };
  } else {
    const content = { query, tiles, league: table.rows, asAt: view.asAt };
    const document: ExportDocument = {
      id,
      reference: `FCC/${view.level}/${stamp}`,
      title: 'Financial Control Centre',
      subtitle: describe(view),
      branding,
      audience: 'INTERNAL',
      format: 'PDF',
      generatedAt,
      generatedBy: ctx.auth.actorId,
      projectId: governanceProject(ctx),
      orientation: 'landscape',
      blocks: [
        { kind: 'KEY_VALUES', rows: [{ label: 'As at', value: view.asAt }, { label: 'Settings', value: view.settingsSource === 'ACCOUNT' ? 'The company’s own' : 'The starter template' }, { label: 'Coverage', value: `${view.coverage.inFilter} of ${view.coverage.projects} projects in the filter` }] },
        { kind: 'HEADING', level: 2, text: 'The eight lenses' },
        { kind: 'TABLE', headers: ['Lens', 'Headline', 'Value', 'RAG', 'Change'], rows: tiles.map((row) => [row.label, row.metric, row.display, row.rag, row.delta === null ? '—' : displayValue(row.delta, row.unit, 'MEASURED')]) },
        { kind: 'HEADING', level: 2, text: 'Project league table' },
        table.rows.length ? { kind: 'TABLE', headers: leagueHeaders, rows: leagueRows(table) } : { kind: 'PARAGRAPH', text: 'No project is in the current filter.' },
        { kind: 'PARAGRAPH', text: withheldNote },
      ],
      contentHash: hashState(content),
      verification: `Recorded as export ${id}; the figures are the centre's as at ${view.asAt}`,
    };
    out = { contentType: 'application/pdf', filename: `${base}.pdf`, bytes: Buffer.from(renderPdf(document)), disposition: 'attachment' };
  }

  write(ctx, {
    projectId: governanceProject(ctx),
    eventType: 'FCC_EXPORT_MADE',
    entity: { refType: 'FccExport', refId: id },
    nextState: { id, format, query: { ...query }, snapshotId: view.period.snapshotId, filename: out.filename, contentHash: hashState(out.bytes.toString('base64')), exportedBy: ctx.auth.actorId, exportedAt: generatedAt },
    reason: `Exported ${format.toUpperCase()}: ${describe(view)}`,
  });
  return out;
}
