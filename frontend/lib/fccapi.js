import { api } from './api.js';

/**
 * The Financial Control Centre's client: one function per route, each naming
 * its path literally. Every rule — who may see a figure, how it rolls up, what
 * colour it is — is the server's (`backend/src/domain/fcc/`); this module only
 * asks. The screen is built on it.
 *
 * A read the identity is refused comes back as the server's refusal, and a
 * figure the identity may not see comes back WITHHELD inside an answer; neither
 * is turned into a zero here.
 */

/** The query string after the `?` each path writes literally; empty values are left out. */
const qs = (params = {}) =>
  new URLSearchParams(
    Object.entries(params)
      .filter(([, value]) => value !== undefined && value !== null && value !== '')
      .map(([key, value]) => [key, Array.isArray(value) ? value.join(',') : String(value)]),
  ).toString();

// --- Reads --------------------------------------------------------------------------------

/** The eight tiles. `query`: { level, scope, period, scenario, compare, status, tags }. */
export const fccSummary = (query) => api.get(`/v1/fcc/summary?${qs(query)}`);
export const fccLens = (lens, query) => api.get(`/v1/fcc/lens/${encodeURIComponent(lens)}?${qs(query)}`);
/** `query` adds { metric, bucket, cursor, limit } to the summary's. */
export const fccLensRecords = (lens, query) => api.get(`/v1/fcc/lens/${encodeURIComponent(lens)}/records?${qs(query)}`);
export const fccLeague = (query) => api.get(`/v1/fcc/league?${qs(query)}`);
/** The project league table: every project in the scope, one colour per lens. */
export const fccLeagueTable = (query) => api.get(`/v1/fcc/league?${qs({ view: 'lenses', ...query })}`);
export const fccPortfolios = () => api.get('/v1/fcc/portfolios');
// The rule every figure read is held to on the server (`authoriseFigures`): asked
// for only where the published matrix and clearance allow it, so a role that is
// not cleared is refused here, with the same error, and the request never made.
const FIGURES = ['BUDGET_COST', 'COMMERCIAL_L3'];
export const fccSettings = () => api.read('/v1/fcc/settings', ...FIGURES);
export const fccThresholds = () => api.get('/v1/fcc/thresholds');
export const fccSnapshots = () => api.get('/v1/fcc/snapshots');
export const fccCostRates = () => api.get('/v1/fcc/cost-rates');
export const fccTime = (filter) => api.get(`/v1/fcc/time?${qs(filter)}`);
export const fccMyTime = () => api.get('/v1/fcc/time/mine');
export const fccPrelims = (projectId) => api.get(`/v1/fcc/prelims?${qs({ projectId })}`);
export const fccContractTerms = (projectId) => api.get(`/v1/fcc/contract-terms?${qs({ projectId })}`);
export const fccCommitments = () => api.get('/v1/fcc/commitments');
/** The group level: the companies that shared their figures, consolidated. `query`: { period, scenario, status }. */
export const fccGroupSummary = (query) => api.get(`/v1/fcc/group/summary?${qs(query)}`);
/** The group's companies and whether each has shared; no figure is read. */
export const fccGroupCompanies = () => api.get('/v1/fcc/group/companies');

// --- Writes -------------------------------------------------------------------------------

export const fccSavePortfolio = (body) => api.post('/v1/fcc/portfolios', body);
export const fccSaveSettings = (body) => api.put('/v1/fcc/settings', body);
export const fccSetThreshold = (body) => api.put('/v1/fcc/thresholds', body);
export const fccTakeSnapshot = () => api.post('/v1/fcc/snapshots', {});
export const fccRecordCostRate = (body) => api.post('/v1/fcc/cost-rates', body);
export const fccRecordTime = (body) => api.post('/v1/fcc/time', body);
export const fccAmendTime = (entryId, body) => api.post(`/v1/fcc/time/${encodeURIComponent(entryId)}/amend`, body);
export const fccWithdrawTime = (entryId, body) => api.post(`/v1/fcc/time/${encodeURIComponent(entryId)}/withdraw`, body);
export const fccSavePrelimLine = (body) => api.post('/v1/fcc/prelims', body);
export const fccSaveContractTerm = (body) => api.post('/v1/fcc/contract-terms', body);
export const fccSaveCommitment = (body) => api.post('/v1/fcc/commitments', body);
/** The screen as a file: `format` pdf, csv or xlsx; `query` the screen's own. Downloads it and records the export. */
export const fccExport = (format, query) => api.download('/v1/fcc/exports', { format, query });
