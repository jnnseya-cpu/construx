import { SITE_OBSERVATION_CATEGORY, values } from '../../../shared/vocabulary.js';
import { hashEvidence } from '../core/canonical.ts';
import { DomainError } from '../core/errors.ts';
import { ulid } from '../core/ids.ts';
import { config } from '../config.ts';
import type { EvidenceStore } from '../evidence/store.ts';
import { findByHash } from '../evidence/registry.ts';
import { extractText } from '../evidence/ingest.ts';
import { extractPdfPages, PdfPageError, scanPdfBundle, type BundleScan } from '../evidence/pdftext.ts';
import type { CapabilityArea, PermissionCode } from '../identity/roles.ts';
import type { Engine } from '../ai/orchestrator.ts';
import { submitProgress } from '../domain/progressverification.ts';
import { authorise, currentPhase, registerEvidence, runAI, write, type EngineContext } from './context.ts';
import { registerDrawing, updateTwinFromSite } from './bim.ts';
import { captureSiteObservation } from './planning.ts';
import { raiseNCR } from './quality.ts';
import { logSafetyObservation } from './safety.ts';
import { runTakeoff } from './tender.ts';
import {
  analyseITT,
  mergeCommercialTerms,
  mergeRequirements,
  requirementsFromMatrix,
  type CommercialTerms,
  type ITTRequirement,
  type MatrixLine,
} from '../domain/itt.ts';
import { BRIEF_ITEMS, recordFact } from '../domain/etablix/brief.ts';
import { requireModule } from '../identity/modules.ts';
import { bindAnalysis, extractRequirements, type SubmissionChannel, type TenderDeliverable } from '../domain/tenderintake.ts';
import { recordModelReading } from '../evidence/pipeline.ts';
import { locateQuote, sourceDocumentsForDraft } from '../domain/tendersource.ts';
import { SOURCE_MATERIAL_RULE } from '../ai/sourcematerial.ts';
import { mergeParticulars, PARTICULARS_PROMPT, PARTICULARS_SCHEMA, particularsFromReading, type TenderParticulars } from '../domain/tenderparticulars.ts';

/**
 * Perception ingestion: reading a file the platform holds.
 *
 * Three things were treated as three problems — drawing take-off, title-block
 * reading, and voice capture — and they are one. Each takes a file, asks a model
 * that can actually look at or listen to it for a structured answer, and turns
 * that answer into something a person confirms. The differences are the prompt,
 * the schema and where a confirmed answer goes.
 *
 * This became possible only once the object store existed. Before it, the
 * platform held a hash and not the file, so there was nothing to show a model;
 * the title-block path worked from `rawTitleBlockText`, meaning somebody had
 * already read the drawing by hand.
 *
 * ---
 *
 * **Nothing here invents an extraction.** The local adapter derives its answers
 * from a hash of its inputs. It cannot read a drawing, and asking it to produces
 * a confident, deterministic, entirely fictional title block. That was not
 * hypothetical: `registerDrawing` fell back to `String(output.drawingNumber ??
 * 'UNPARSED-…')` and would write `Untitled / P01 / GENERAL` into the drawing
 * register as a governed record. So an adapter declares whether it is
 * multimodal, and a perception command against one that is not is **refused**.
 * A refusal is a true statement about the deployment; a fabricated title block
 * is a false statement about the project.
 *
 * **An extraction is a draft, never a record.** The model's answer is written as
 * a `PerceptionDraft` and goes no further until a person confirms it, with
 * whatever corrections they make. Confirmation then runs the ordinary domain
 * command — the same one a person typing the values by hand would run, with the
 * same authorisation, the same phase gate and the same events. There is no
 * second path into the register for machine-read data, which is the only way the
 * chain stays worth having.
 *
 * **The file goes to the provider as media, not as text.** A base64 string
 * stringified into a JSON prompt is the same bytes charged at text rates and
 * looked at by nothing. `ProviderRequest.media` exists so each adapter places it
 * where its own API expects it.
 *
 * **Not verified against a live provider.** The remote adapters are written to
 * both vendors' documented multimodal request shapes and are exercised in the
 * suite against a stub; no call to OpenAI or Gemini has been made from this
 * environment, and nothing here should be read as saying one has.
 *
 * ---
 *
 * ## The vision tasks
 *
 * `PROGRESS_FROM_IMAGES`, `PPE_COMPLIANCE`, `EQUIPMENT_RECOGNITION` and
 * `DEFECT_DETECTION` are the same pipeline with four more prompts. They were
 * specified as a separate "vision pipeline" and are not built as one, because
 * every rule a vision pipeline needs is already here: refuse where no provider
 * can see, send the file as media, write a draft, let a person confirm it into
 * the ordinary domain command.
 *
 * A second pipeline would have been a second way into the progress register,
 * the NCR register and the safety log — the one thing the draft/confirm
 * discipline exists to prevent.
 *
 * **What the model may not decide.** It reads the photograph; it does not choose
 * the activity being claimed against, the period being claimed for, or whether
 * an NCR is raised. Those are the confirmer's, supplied at confirmation, because
 * they are the fields a valuation is argued over and none of them is visible in
 * an image. A model that returned `taskId` would be guessing at the one number
 * that decides who gets paid.
 *
 * **`PROGRESS_EXTRACTED_FROM_IMAGES`** is written alongside the ordinary
 * `PROGRESS_REPORTED`, against the same submission. It is not a duplicate: the
 * submission event says a quantity was claimed, and this says the quantity was
 * read off a photograph by a named provider at a stated confidence, with the
 * confirmer's corrections beside it. Three years on, that is the difference
 * between a claim somebody measured and a claim somebody accepted.
 */

export type PerceptionTask =
  | 'TITLE_BLOCK'
  | 'DRAWING_TAKEOFF'
  | 'PRICE_LIST_BOQ'
  | 'ITT_REQUIREMENTS'
  | 'VOICE_NOTE'
  | 'PROGRESS_FROM_IMAGES'
  | 'PPE_COMPLIANCE'
  | 'EQUIPMENT_RECOGNITION'
  | 'DEFECT_DETECTION'
  | 'GROUND_MATERIAL'
  | 'SITE_SERVICES_BRIEF'
  | 'DOCUMENT_TEXT'
  | 'TWIN_FROM_IMAGE';

type TaskDefinition = {
  engine: Engine;
  /** A module the tenancy must hold, where the downstream command is gated by one. */
  module?: 'ETABLIX';
  /**
   * Distinct from the text-path task of the same name on purpose.
   * `registerDrawing` runs `title_block_extraction` over text somebody already
   * typed; this reads an image. The costs differ by orders of magnitude, and
   * the platform's estimate is measured per (engine, task) from real history —
   * sharing a key would average a 4MB drawing with a paragraph of text and
   * quote both wrongly.
   */
  taskType: string;
  /**
   * The exact authority the downstream command exercises — not a gate of this
   * pipeline's own.
   *
   * The precedent is `approveProposal`: approving what a machine produced needs
   * the capability the resulting command will need, because approving *is* the
   * authorisation. The same pair governs starting an extraction, so nobody can
   * ask a model to draft something they could not have recorded themselves,
   * and confirming, so a draft is not a way round the register's own rules.
   *
   * Inventing a code here instead would have been a second permission model for
   * the same writes. It was briefly `A`, which no role holds on
   * DESIGN_INFORMATION at all — the person who may register a drawing by hand
   * could not confirm a reading of the same drawing.
   */
  area: CapabilityArea;
  code: PermissionCode;
  label: string;
  /** What the file has to be. Checked before anything is reserved or charged. */
  accepts: string[];
  acceptsLabel: string;
  /**
   * Whether this task can be run over text instead of a file.
   *
   * True only where the task is reading what a document *says*. The four site
   * tasks and the title block read what a page *looks like* — a photograph of
   * a wall has no text to hand over — so running them on text would be asking
   * a model to describe a picture nobody showed it.
   */
  acceptsText?: true;
  prompt: string;
  /**
   * What the caller must say beside the file, where a photograph alone cannot
   * be read for this task — checked and normalised here, sent with the file,
   * and kept on the draft for its confirmation. A task without it takes none.
   */
  context?: (raw: unknown) => Record<string, unknown>;
  responseSchema: Record<string, unknown>;
  /** Whether the model returned enough to be worth showing anybody. */
  usable: (extraction: Record<string, unknown>) => boolean;
  /**
   * What `usable` was looking for and did not find, in the reader's own words.
   *
   * Named per task so a refusal can say "found no requirements in them" rather
   * than "there was not enough in that text" — the second blames the document
   * for the absence, and on a tender pack of drawings that reading was wrong
   * about four files out of five.
   */
  absent: string;
};

/**
 * Put a model's answer under the key the task asked for.
 *
 * A response schema is a request, not a contract a model is bound by. Asked
 * for `{ items: [...] }`, a real provider answers `{ lines: [...] }`, or
 * `{ measurements: [...] }`, or just the bare array — and the reading then
 * found nothing, the run reported the drawing as unreadable, and the whole
 * sheet was silently out of the price. On a three-sheet pack that is a third
 * of the job missing, named as *"the provider could not read enough from this
 * file"*, which blames the file for the reader's strictness.
 *
 * This is the same tolerance the market-rate reading already has, made
 * general, and it is driven by the declared schema rather than by a list of
 * synonyms to keep up to date: for a required array-of-objects property that
 * is absent, take the answer's first array of objects. The discriminator is
 * exact — every auxiliary array in every one of these schemas (`omitted`,
 * `obstructed`, `notJudgeable`) holds strings, never objects — so nothing that
 * means something else can be taken by mistake.
 *
 * What came back is left exactly as it came back. The moved value is added
 * under the expected key and the original key is not removed, so the draft
 * records what the provider actually said and a person reading it later can
 * see which shape arrived.
 */
export function underExpectedKey(
  responseSchema: Record<string, unknown>,
  output: Record<string, unknown>,
): Record<string, unknown> {
  const properties = responseSchema.properties as Record<string, Record<string, unknown>> | undefined;
  const required = (responseSchema.required as string[] | undefined) ?? [];
  if (!properties) return output;

  let moved = output;
  for (const key of required) {
    const property = properties[key];
    if (!property || property.type !== 'array') continue;
    if ((property.items as { type?: string } | undefined)?.type !== 'object') continue;
    if (Array.isArray(moved[key])) continue;

    const objects = (value: unknown): boolean =>
      Array.isArray(value) && value.length > 0 && typeof value[0] === 'object' && value[0] !== null && !Array.isArray(value[0]);

    // A bare array where an object was asked for. Some providers do this when
    // the answer is a single list and nothing else.
    if (objects(output)) {
      moved = { ...moved, [key]: output };
      continue;
    }
    const found = Object.entries(moved).find(([name, value]) => name !== key && objects(value));
    if (found) moved = { ...moved, [key]: found[1] };
  }
  return moved;
}

const IMAGE_OR_PDF = ['image/png', 'image/jpeg', 'image/webp', 'application/pdf'];

/**
 * Site photography. Deliberately not PDF: a drawing is a document about what is
 * intended, and these four tasks report what is there. Letting a PDF through
 * would let somebody read progress off the programme.
 */
const SITE_IMAGE = ['image/png', 'image/jpeg', 'image/webp'];

export const PERCEPTION_TASKS: Record<PerceptionTask, TaskDefinition> = {
  TITLE_BLOCK: {
    engine: 'BIM_TWIN',
    taskType: 'title_block_from_image',
    area: 'DESIGN_INFORMATION',
    // What `registerDrawing` requires: importing design information.
    code: 'I',
    label: 'Read a drawing title block',
    accepts: IMAGE_OR_PDF,
    acceptsLabel: 'a drawing image or PDF',
    prompt:
      'Read the title block of this drawing. Report the drawing number, title, revision, discipline, ' +
      'issue status and issue date exactly as printed. Report a field as null if it is not legible — ' +
      'never infer or complete one.',
    responseSchema: {
      type: 'object',
      properties: {
        drawingNumber: { type: ['string', 'null'] },
        title: { type: ['string', 'null'] },
        revision: { type: ['string', 'null'] },
        discipline: { type: ['string', 'null'] },
        status: { type: ['string', 'null'] },
        issueDate: { type: ['string', 'null'] },
        drawnBy: { type: ['string', 'null'] },
        checkedBy: { type: ['string', 'null'] },
      },
      required: ['drawingNumber', 'title', 'revision', 'discipline'],
    },
    // A title block with no drawing number is not a title block. Registering it
    // would create a drawing nobody can supersede, because supersession keys on
    // the number.
    usable: (extraction) => typeof extraction.drawingNumber === 'string' && extraction.drawingNumber.trim() !== '',
    absent: 'drawing number in a title block',
  },

  GROUND_MATERIAL: {
    engine: 'BIM_TWIN',
    taskType: 'ground_material_from_photograph',
    area: 'LOOKAHEAD_CONSTRAINTS',
    // What placing a zone on the site model requires. Classifying the ground is
    // an input to that decision, so it takes the same authority.
    code: 'C',
    label: 'Read what the ground is made of',
    accepts: SITE_IMAGE,
    acceptsLabel: 'a site photograph',
    // The half of the site-capture specification that geometry cannot answer.
    // `domain/segmentation.ts` classifies the *shape* of the ground exactly and
    // says on every region that it read form and not material. This is the
    // other half, and it is genuinely a vision problem: a 2% plane is level
    // ground whether it is tarmac, hardcore or wet clay, and what it is made of
    // decides whether a crane can stand on it.
    prompt:
      'Report what the ground surface in this photograph is made of. For each distinct surface visible, give ' +
      'the material, roughly what share of the frame it occupies, and whether it appears trafficable by ' +
      'tracked plant, by wheeled plant, or by neither. Report standing water, soft or rutted ground, and ' +
      'vegetation separately where present. Do not estimate bearing capacity, and do not report a material ' +
      'you cannot see — an area you are unsure of is reported as UNCERTAIN rather than guessed.',
    responseSchema: {
      type: 'object',
      properties: {
        surfaces: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              material: {
                type: 'string',
                enum: [
                  'HARDSTANDING',
                  'COMPACTED_GRANULAR',
                  'ASPHALT',
                  'CONCRETE',
                  'SOFT_GROUND',
                  'CLAY',
                  'TOPSOIL',
                  'VEGETATION',
                  'STANDING_WATER',
                  'RUTTED_OR_CHURNED',
                  'UNCERTAIN',
                ],
              },
              sharePercent: { type: 'number' },
              trafficable: { type: 'string', enum: ['TRACKED', 'WHEELED', 'NEITHER', 'UNCERTAIN'] },
              note: { type: ['string', 'null'] },
            },
            required: ['material', 'sharePercent', 'trafficable'],
          },
        },
        // Said by the model rather than assumed by the platform: a photograph
        // taken into the sun or at dusk is not a classification.
        conditionsLimiting: { type: ['string', 'null'] },
      },
      required: ['surfaces'],
    },
    // A classification with no surface in it is not one. It stays on the record
    // as a draft — it was paid for — and cannot be confirmed.
    usable: (extraction) => Array.isArray(extraction.surfaces) && extraction.surfaces.length > 0,
    absent: 'surfaces',
  },

  DRAWING_TAKEOFF: {
    engine: 'TENDER',
    taskType: 'quantity_extraction_from_image',
    area: 'BOQ_TAKEOFF',
    // What `runTakeoff` requires.
    code: 'C',
    label: 'Measure quantities from a drawing',
    accepts: IMAGE_OR_PDF,
    acceptsLabel: 'a drawing image or PDF',
    prompt:
      'Measure the quantities shown on this drawing. For each item report a description, the unit of ' +
      'measurement, the quantity, the sheet or grid reference it was measured from, and the NRM2 ' +
      'measurement rule applied. Report only quantities that are dimensioned or scalable on the sheet; ' +
      'omit anything that would require an assumption, and say what was omitted and why.',
    responseSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              description: { type: 'string' },
              unit: { type: 'string' },
              quantity: { type: 'number' },
              sourceSheet: { type: ['string', 'null'] },
              measurementRule: { type: ['string', 'null'] },
            },
            required: ['description', 'unit', 'quantity'],
          },
        },
        omitted: { type: 'array', items: { type: 'string' } },
        scale: { type: ['string', 'null'] },
      },
      required: ['items'],
    },
    usable: (extraction) => Array.isArray(extraction.items) && extraction.items.length > 0,
    absent: 'measurable items',
  },

  /**
   * Read the buyer's own bill of quantities / pricing schedule into the bill.
   *
   * The take-off above measures the drawings. But a civils tender — MMHW, CESMM —
   * arrives with a priced schedule the buyer has already written: every work item,
   * its unit and its quantity, waiting for a rate. Measuring the drawing for a job
   * like that is the wrong source and reads as dimensions, not quantities; the
   * right source is the schedule itself. This reads it, so the estimator does not
   * retype sixty lines by hand.
   *
   * **It reads quantities, never money.** The schema carries no rate and no price,
   * and the prompt forbids inventing one, because a generic rate against a civils
   * item is exactly how a bid is won at a loss. The model structures the BoQ; the
   * estimator and their subcontractors price it. The confirmed items land in the
   * bill unpriced, ready for "Price the bill".
   */
  PRICE_LIST_BOQ: {
    engine: 'TENDER',
    taskType: 'boq_price_list_extraction',
    area: 'BOQ_TAKEOFF',
    // What `runTakeoff` requires.
    code: 'C',
    label: 'Read a pricing schedule (Bill of Quantities)',
    accepts: IMAGE_OR_PDF,
    acceptsLabel: 'the buyer’s pricing schedule as a PDF or scan',
    // A pricing schedule is words and numbers; most arrive as a Word or PDF the
    // platform has already ingested, or pasted out of a portal.
    acceptsText: true,
    prompt:
      'Read this bill of quantities or pricing schedule. List every priced work item exactly as the document states ' +
      'it: its item number or reference, its full description, its unit of measurement, and its quantity. Keep the ' +
      'section or work-group heading each item sits under as `section`, and any note on what the item covers as ' +
      '`coverage`. Quote the document; do not summarise, reorder or merge items, and omit nothing it states — list ' +
      'what you omitted and why. Report the quantity and the unit only. NEVER report, infer, carry forward or invent ' +
      'a rate, a price, a total or any money figure of any kind — pricing is the estimator’s, not yours. ' +
      'State the method of measurement the document names for the bill — for example "NRM2", "CESMM4", or the ' +
      '"Method of Measurement for Highway Works" — as `methodOfMeasurement`, exactly as the document writes it. ' +
      'If the document does not name one, return null. Do not infer it from the item numbering or the kind of work.',
    responseSchema: {
      type: 'object',
      properties: {
        methodOfMeasurement: { type: ['string', 'null'] },
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              reference: { type: ['string', 'null'] },
              description: { type: 'string' },
              unit: { type: 'string' },
              quantity: { type: 'number' },
              section: { type: ['string', 'null'] },
              coverage: { type: ['string', 'null'] },
            },
            required: ['description', 'unit', 'quantity'],
          },
        },
        omitted: { type: 'array', items: { type: 'string' } },
      },
      required: ['items'],
    },
    usable: (extraction) => Array.isArray(extraction.items) && extraction.items.length > 0,
    absent: 'bill of quantities items',
  },

  /**
   * Read the invitation to tender itself.
   *
   * The take-off above measures the drawings that come *with* an ITT. This
   * reads the document that sent them — and until it existed the platform
   * could analyse an invitation it had never seen: `analyseITT` takes a
   * requirement list as an argument, so somebody had to sit and type out
   * ninety numbered clauses before the compliance matrix could say anything
   * about them. That is the half-day of work the bid team actually loses, and
   * it is the half where things get missed, because the requirement nobody
   * typed is the requirement nobody answers.
   *
   * Two properties this keeps, and both are the reason it is a perception task
   * rather than a new command.
   *
   * **The model reads; it does not judge.** Requirements come back as the
   * document states them — reference, category, mandatory or scored, the
   * evidence demanded, the date. Whether the business can meet one is
   * `analyseITT`'s answer, from the company profile, and whether to chase the
   * job at all is the bid/no-bid algorithm's. Asking one model to do all three
   * would produce a confident recommendation with no working behind it.
   *
   * **What the document does not state is not invented.** An ITT names its
   * return date and its contract form; it does not name what this business
   * expects to price the job at, or the margin it needs. Those are commercial
   * judgement and they are supplied by the person confirming — the same
   * division `VOICE_NOTE` draws when it refuses to let a transcript name its
   * own observer.
   */
  ITT_REQUIREMENTS: {
    engine: 'TENDER',
    taskType: 'itt_requirement_extraction',
    area: 'ESTIMATE_TENDER',
    // What `analyseITT` requires.
    code: 'C',
    label: 'Read an invitation to tender',
    accepts: IMAGE_OR_PDF,
    acceptsLabel: 'the invitation as a PDF or scan',
    // An invitation is words. It can be read from a PDF a provider can see, or
    // from the text of any document the platform has already ingested, or from
    // what somebody pasted out of a portal — and the last two are how most of
    // them actually arrive.
    acceptsText: true,
    prompt:
      'Read this invitation to tender. Report its reference, the client, and the return deadline exactly as ' +
      'stated. List every requirement the bidder must satisfy, each with its own reference from the document, ' +
      'its category, whether it is mandatory (pass/fail) or scored, its weighting where one is given, the ' +
      'evidence demanded, and any date earlier than the return. Where the document states how long the answer ' +
      'may be — a word count, a page count, a number of sides of A4 — report it as `wordLimit` or `pageLimit` ' +
      'with the wording it is stated in, because anything past a stated limit is usually not read at all. ' +
      'Report no limit where none is stated rather than a conventional one. Where the document has a quality ' +
      'questionnaire or method-statement questions that the evaluator marks, list each question as its own ' +
      'requirement: its reference as numbered (e.g. "Q1"), the full question text verbatim, its own weighting, and ' +
      'its word or page limit — these are the answers the bid is scored on, so none may be missed or merged — with ' +
      '`subQuestions`, each distinct thing the question asks in its own words, and `scoringCriteria`, what the document ' +
      'says earns the marks for it, where it says. A ' +
      'weighting is the marks for that one question, never the overall quality/price split; the split and the ' +
      'scoring rules are not questions and carry no weighting. Notes printed on drawings (dimensions in metres, ' +
      'read in conjunction with…) are not requirements; leave them out. Separately list every deliverable that must be ' +
      'returned, with its format, page limit, whether a signature or bond is required, and the channel it goes ' +
      'back through. Report the commercial terms it states — contract form, liquidated damages, bond, ' +
      'retention, payment period, design liability. Report the invitation\'s own dates as the document states ' +
      'them: the return deadline as `returnByLocal` (YYYY-MM-DDTHH:MM, the wall-clock time printed), the time zone ' +
      'as `returnTimeZone` (an IANA name such as Europe/London, and only where the document names a zone or a ' +
      'country\'s time — otherwise null), the last date for questions as `clarificationLocal`, a site visit as ' +
      '`siteVisitLocal`, the issue date as `issuedOn`, and how the return is made as `returnChannel`. Report the ' +
      'works dates it states for the contract, not the tender: the start on site or contract commencement as ' +
      '`worksStartOn` and the completion date as `worksCompletionOn` (both YYYY-MM-DD), and the construction period ' +
      'in calendar days as `worksPeriodDays` only where it states a period rather than a date — each null where it ' +
      'does not state one. For every ' +
      'requirement and every deliverable give `sourceQuote`: a short passage copied character for character from ' +
      'the document that states it, so a person can find it. Where the text is several documents, each begins with ' +
      'a "=== Document:" line; a requirement in one may be explained in another, so read them together. Quote the ' +
      'document rather than summarising it, and omit anything it does not state rather than inferring it; list what ' +
      `you omitted and why. ${PARTICULARS_PROMPT}`,
    responseSchema: {
      type: 'object',
      properties: {
        reference: { type: ['string', 'null'] },
        clientName: { type: ['string', 'null'] },
        returnBy: { type: ['string', 'null'] },
        returnByLocal: { type: ['string', 'null'] },
        returnTimeZone: { type: ['string', 'null'] },
        clarificationLocal: { type: ['string', 'null'] },
        siteVisitLocal: { type: ['string', 'null'] },
        issuedOn: { type: ['string', 'null'] },
        returnChannel: { type: ['string', 'null'], enum: ['PORTAL', 'EMAIL', 'PHYSICAL', 'HAND_DELIVERY', null] },
        worksStartOn: { type: ['string', 'null'] },
        worksCompletionOn: { type: ['string', 'null'] },
        worksPeriodDays: { type: ['integer', 'null'] },
        requirements: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              reference: { type: 'string' },
              category: {
                type: 'string',
                enum: [
                  'QUALIFICATION',
                  'TECHNICAL',
                  'COMMERCIAL',
                  'INSURANCE',
                  'HEALTH_AND_SAFETY',
                  'QUALITY',
                  'ENVIRONMENTAL',
                  'SOCIAL_VALUE',
                  'PROGRAMME',
                  'SUBMISSION',
                ],
              },
              requirement: { type: 'string' },
              mandatory: { type: 'boolean' },
              weightingPercent: { type: ['number', 'null'] },
              evidenceRequired: { type: 'string' },
              dueBy: { type: ['string', 'null'] },
              wordLimit: { type: ['number', 'null'] },
              pageLimit: { type: ['number', 'null'] },
              limitStatedAs: { type: ['string', 'null'] },
              sourceQuote: { type: ['string', 'null'] },
              subQuestions: { type: 'array', items: { type: 'string' } },
              scoringCriteria: { type: ['string', 'null'] },
            },
            required: ['reference', 'category', 'requirement', 'mandatory', 'evidenceRequired'],
          },
        },
        deliverables: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              reference: { type: 'string' },
              title: { type: 'string' },
              mandatory: { type: 'boolean' },
              format: { type: ['string', 'null'] },
              pageLimit: { type: ['number', 'null'] },
              fileSizeLimitMb: { type: ['number', 'null'] },
              signatureRequired: { type: ['boolean', 'null'] },
              bondRequired: { type: ['boolean', 'null'] },
              channel: { type: ['string', 'null'], enum: ['PORTAL', 'EMAIL', 'PHYSICAL', 'HAND_DELIVERY', null] },
              sourceQuote: { type: ['string', 'null'] },
            },
            required: ['reference', 'title', 'mandatory'],
          },
        },
        terms: {
          type: 'object',
          properties: {
            contractForm: { type: ['string', 'null'] },
            liquidatedDamagesPerWeekMinor: { type: ['number', 'null'] },
            liquidatedDamagesCapPercent: { type: ['number', 'null'] },
            performanceBondPercent: { type: ['number', 'null'] },
            parentCompanyGuaranteeRequired: { type: ['boolean', 'null'] },
            retentionPercent: { type: ['number', 'null'] },
            paymentDays: { type: ['number', 'null'] },
            designLiability: {
              type: ['string', 'null'],
              enum: ['NONE', 'REASONABLE_SKILL_AND_CARE', 'FITNESS_FOR_PURPOSE', null],
            },
            sectionalCompletions: { type: ['number', 'null'] },
            other: { type: 'array', items: { type: 'string' } },
          },
        },
        omitted: { type: 'array', items: { type: 'string' } },
        ...PARTICULARS_SCHEMA,
      },
      required: ['requirements'],
    },
    // An invitation with no requirements has not been read. The same guard
    // `analyseITT` applies, applied before anything is shown to anybody.
    usable: (extraction) => Array.isArray(extraction.requirements) && extraction.requirements.length > 0,
    absent: 'tender requirements',
  },

  VOICE_NOTE: {
    engine: 'PLANNING',
    taskType: 'voice_note_transcription',
    area: 'FIELD_EXECUTION',
    // What `captureSiteObservation` requires.
    code: 'C',
    label: 'Transcribe a site voice note',
    // Audio only. A photograph is not a voice note, and letting the task run
    // against one spends ACUs to be told so.
    accepts: ['audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/ogg', 'audio/wav', 'audio/webm', 'audio/x-m4a'],
    acceptsLabel: 'an audio recording',
    // The category list is read from the shared vocabulary, not restated here.
    // Written out by hand it said SAFETY, which is not one of the platform's
    // observation categories at all — the model would have been asked for a
    // value the domain command then refuses.
    prompt:
      'Transcribe this site voice note verbatim. Then classify what it is about using exactly one of ' +
      `${values(SITE_OBSERVATION_CATEGORY).join(', ')}, and report the location mentioned, whether it ` +
      'describes something requiring action, and who is named as responsible. Do not summarise the ' +
      'transcript and do not add anything the speaker did not say.',
    responseSchema: {
      type: 'object',
      properties: {
        transcript: { type: 'string' },
        category: { type: 'string', enum: values(SITE_OBSERVATION_CATEGORY) },
        location: { type: ['string', 'null'] },
        requiresAction: { type: 'boolean' },
        actionOwner: { type: ['string', 'null'] },
      },
      required: ['transcript', 'category'],
    },
    usable: (extraction) => typeof extraction.transcript === 'string' && extraction.transcript.trim().length > 0,
    absent: 'speech to transcribe',
  },

  PROGRESS_FROM_IMAGES: {
    engine: 'PLANNING',
    taskType: 'progress_estimation_from_image',
    area: 'FIELD_EXECUTION',
    // What `submitProgress` requires.
    code: 'C',
    label: 'Estimate progress from a site photograph',
    accepts: SITE_IMAGE,
    acceptsLabel: 'a site photograph',
    // The model is asked for a measurement and a basis, never a percentage on
    // its own. A percentage with no quantity behind it cannot be checked against
    // the control total, and the progress register refuses a claim it cannot
    // reconcile — so asking for one would produce a draft nobody could confirm.
    prompt:
      'Report the permanent works visible in this photograph and how much of each has been built. For each ' +
      'item give a description, the unit it is properly measured in, the quantity visibly complete, and the ' +
      'basis on which you measured it — what you counted, and against what reference. State separately ' +
      'anything obstructed, out of frame or too far away to measure, and do not estimate it. Do not report a ' +
      'percentage complete unless the whole extent of the element is in the frame.',
    responseSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              description: { type: 'string' },
              unit: { type: 'string' },
              quantity: { type: 'number' },
              basisOfMeasurement: { type: 'string' },
            },
            required: ['description', 'unit', 'quantity', 'basisOfMeasurement'],
          },
        },
        location: { type: ['string', 'null'] },
        obstructed: { type: 'array', items: { type: 'string' } },
        viewpoint: { type: ['string', 'null'] },
      },
      required: ['items'],
    },
    usable: (extraction) =>
      Array.isArray(extraction.items) &&
      extraction.items.some((item) => Number((item as { quantity?: unknown }).quantity) > 0),
    absent: 'completed work it could put a quantity against',
  },

  TWIN_FROM_IMAGE: {
    engine: 'BIM_TWIN',
    taskType: 'twin_state_from_image',
    // What `updateTwinFromSite` requires.
    area: 'BIM_TWIN',
    code: 'U',
    label: 'Read the state of model elements from a site photograph',
    accepts: SITE_IMAGE,
    acceptsLabel: 'a site photograph',
    // The model is told which elements to look for — it cannot know a model's
    // element ids from a picture — and may only say what it sees of each. One
    // it cannot see is NOT_VISIBLE, never a guess either way.
    prompt:
      'The context names a zone of a construction site and the model elements expected in it, each with an id, ' +
      'a description and its expected status. For each element, report what this photograph shows of it: ' +
      'INSTALLED (complete as described), PARTIAL (started, not complete), NOT_STARTED (its location is in view ' +
      'and nothing of it is there), or NOT_VISIBLE (out of frame, obstructed or too far to judge). Use only the ' +
      'element ids given; say briefly what you saw for each.',
    context: (raw) => {
      const value = (raw ?? {}) as Record<string, unknown>;
      const zone = typeof value.zone === 'string' ? value.zone.trim() : '';
      const source = String(value.source ?? '');
      const linkedTaskIds = Array.isArray(value.linkedTaskIds) ? value.linkedTaskIds.map(String).slice(0, 50) : [];
      const elements = Array.isArray(value.elements) ? (value.elements as Array<Record<string, unknown>>) : [];
      const fields: Array<{ field: string; message: string }> = [];
      if (zone.length < 1 || zone.length > 120) fields.push({ field: 'context.zone', message: 'The zone the photograph shows' });
      if (!['DRONE', 'CCTV', 'MOBILE', 'IOT', 'LASER_SCAN'].includes(source)) fields.push({ field: 'context.source', message: 'DRONE, CCTV, MOBILE, IOT or LASER_SCAN' });
      if (elements.length < 1 || elements.length > 100) fields.push({ field: 'context.elements', message: 'Between 1 and 100 expected elements' });
      const cleaned = elements.map((element) => ({
        elementId: String(element.elementId ?? '').trim().slice(0, 120),
        description: String(element.description ?? '').trim().slice(0, 200),
        expectedStatus: String(element.expectedStatus ?? '').trim().slice(0, 40),
      }));
      // The status the programme expects, in the twin's own terms: a free-text
      // "installed" would read as a deviation from INSTALLED on every element.
      if (cleaned.some((element) => !element.elementId || !['INSTALLED', 'PARTIAL', 'NOT_STARTED'].includes(element.expectedStatus))) fields.push({ field: 'context.elements', message: 'Each element needs an id and an expected status of INSTALLED, PARTIAL or NOT_STARTED' });
      if (new Set(cleaned.map((element) => element.elementId)).size !== cleaned.length) fields.push({ field: 'context.elements', message: 'An element is listed twice' });
      if (fields.length) throw new DomainError('FIELD_INVALID', 'Reading a photograph into the twin needs the zone, the source and the elements expected there.', 422, fields);
      return { zone, source, linkedTaskIds, elements: cleaned };
    },
    responseSchema: {
      type: 'object',
      properties: {
        elements: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              elementId: { type: 'string' },
              observedStatus: { type: 'string', enum: ['INSTALLED', 'PARTIAL', 'NOT_STARTED', 'NOT_VISIBLE'] },
              seen: { type: 'string' },
            },
            required: ['elementId', 'observedStatus'],
          },
        },
        viewpoint: { type: ['string', 'null'] },
      },
      required: ['elements'],
    },
    usable: (extraction) =>
      Array.isArray(extraction.elements) &&
      extraction.elements.some((element) => ['INSTALLED', 'PARTIAL', 'NOT_STARTED'].includes(String((element as { observedStatus?: unknown }).observedStatus))),
    absent: 'any expected element it could see well enough to judge',
  },

  PPE_COMPLIANCE: {
    engine: 'RISK_SAFETY',
    taskType: 'ppe_compliance_from_image',
    area: 'SAFETY_RAMS',
    // What `logSafetyObservation` requires.
    code: 'C',
    label: 'Check PPE compliance in a site photograph',
    accepts: SITE_IMAGE,
    acceptsLabel: 'a site photograph',
    // Nobody is named. A model identifying an operative from a photograph is a
    // disciplinary allegation produced by a machine, and the platform's safety
    // log is not the place for one. Counts and items only; who was in the frame
    // is for the person who was there.
    prompt:
      'Report the personal protective equipment visible in this photograph. List the items being worn and, ' +
      'separately, each item that appears to be missing or incorrectly worn, with how many people it affects ' +
      'and what makes it visible. Do not identify or describe any individual. State whether the photograph ' +
      'shows anything that would need stopping immediately. Where the view is too poor to judge an item, say ' +
      'so rather than reporting it as compliant.',
    responseSchema: {
      type: 'object',
      properties: {
        compliant: { type: 'boolean' },
        ppeObserved: { type: 'array', items: { type: 'string' } },
        breaches: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              item: { type: 'string' },
              description: { type: 'string' },
              peopleAffected: { type: ['number', 'null'] },
            },
            required: ['item', 'description'],
          },
        },
        notJudgeable: { type: 'array', items: { type: 'string' } },
        immediateRisk: { type: 'boolean' },
        location: { type: ['string', 'null'] },
        narrative: { type: 'string' },
      },
      required: ['compliant', 'narrative'],
    },
    usable: (extraction) =>
      typeof extraction.compliant === 'boolean' &&
      typeof extraction.narrative === 'string' &&
      extraction.narrative.trim().length > 0,
    absent: 'people or protective equipment it could assess',
  },

  EQUIPMENT_RECOGNITION: {
    engine: 'RESOURCE_COST',
    taskType: 'equipment_recognition_from_image',
    area: 'FIELD_EXECUTION',
    // What `captureSiteObservation` requires.
    code: 'C',
    label: 'Identify plant and equipment in a site photograph',
    accepts: SITE_IMAGE,
    acceptsLabel: 'a site photograph',
    prompt:
      'Identify the plant and equipment visible in this photograph. For each, give what it is in plain terms, ' +
      'the count, any plate, fleet or hire number legible in the image, and whether it appears to be working, ' +
      'standing idle or laid up — with what in the photograph shows that. Do not report a make or model you ' +
      'cannot read from the image, and do not infer ownership or hire status.',
    responseSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              description: { type: 'string' },
              count: { type: 'number' },
              identifier: { type: ['string', 'null'] },
              state: { type: 'string', enum: ['WORKING', 'IDLE', 'LAID_UP', 'UNCLEAR'] },
              basis: { type: ['string', 'null'] },
            },
            required: ['description', 'count', 'state'],
          },
        },
        location: { type: ['string', 'null'] },
        narrative: { type: 'string' },
      },
      required: ['items'],
    },
    usable: (extraction) => Array.isArray(extraction.items) && extraction.items.length > 0,
    absent: 'measurable items',
  },

  DEFECT_DETECTION: {
    engine: 'BIM_TWIN',
    taskType: 'defect_detection_from_image',
    area: 'QUALITY_COMMISSIONING',
    // What `raiseNCR` requires.
    code: 'C',
    label: 'Find workmanship defects in a site photograph',
    accepts: SITE_IMAGE,
    acceptsLabel: 'a site photograph',
    // Severity is asked for in the register's own three words, because the
    // confirmed draft becomes an NCR and `raiseNCR` accepts nothing else. A
    // model returning "HIGH" would produce a draft that fails at confirmation.
    prompt:
      'Report defects in the completed work shown in this photograph. For each, describe what is wrong and ' +
      'which element it is in, classify it as MINOR, MAJOR or CRITICAL, name the standard, specification or ' +
      'tolerance it appears to breach, and propose the corrective action. Report only what is visible — do ' +
      'not infer a defect from an incomplete element, and say where the photograph shows work still in ' +
      'progress rather than finished.',
    responseSchema: {
      type: 'object',
      properties: {
        defects: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              description: { type: 'string' },
              element: { type: ['string', 'null'] },
              severity: { type: 'string', enum: ['MINOR', 'MAJOR', 'CRITICAL'] },
              standardBreached: { type: ['string', 'null'] },
              proposedAction: { type: 'string' },
            },
            required: ['description', 'severity', 'proposedAction'],
          },
        },
        workInProgress: { type: 'array', items: { type: 'string' } },
        location: { type: ['string', 'null'] },
      },
      required: ['defects'],
    },
    usable: (extraction) => Array.isArray(extraction.defects) && extraction.defects.length > 0,
    absent: 'defects',
  },

  /**
   * ETABLIX §3 — the brief register read from a customer's document.
   *
   * A workforce curve, a welfare schedule or a compound layout carries the
   * facts a site-services system is designed from, and until this task existed
   * every one of them was typed in by hand. The model reports each fact it can
   * find with the words it read it from; nothing reaches the register until a
   * person confirms the draft, and what does reach it goes through `recordFact`
   * with the document, the provider and the confirmer all on the source. §19.10:
   * a reading below the threshold sits on the draft list with its provenance,
   * and the baseline is unchanged.
   *
   * The risk and safety adviser, because welfare provision is a CDM Schedule 2
   * duty and that engine is the one in contract in every phase a site-services
   * appointment can begin in.
   */
  SITE_SERVICES_BRIEF: {
    engine: 'RISK_SAFETY',
    module: 'ETABLIX',
    taskType: 'site_services_brief_extraction',
    area: 'SITE_SERVICES',
    // What `recordFact` requires.
    code: 'C',
    label: 'Read a site-services brief',
    accepts: IMAGE_OR_PDF,
    acceptsLabel: 'a workforce curve, welfare schedule or compound layout as a PDF or scan',
    prompt:
      'Read this document for the facts a site-services brief needs. The items, with their units, are: ' +
      BRIEF_ITEMS.map((item) => `${item.id} — ${item.label} (${item.unit})`).join('; ') +
      '. Report every item the document states, as a number in the unit given (or the text where the item is ' +
      'not numeric), with the exact words or figure it was read from and the page. Report nothing the document ' +
      'does not state — never infer, average or complete a figure — and list separately what you looked for and ' +
      'could not find.',
    responseSchema: {
      type: 'object',
      properties: {
        facts: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              itemId: { type: 'string', enum: BRIEF_ITEMS.map((item) => item.id) },
              value: { type: ['number', 'string'] },
              quoted: { type: 'string' },
              page: { type: ['number', 'null'] },
            },
            required: ['itemId', 'value', 'quoted'],
          },
        },
        omitted: { type: 'array', items: { type: 'string' } },
      },
      required: ['facts'],
    },
    usable: (extraction) =>
      Array.isArray(extraction.facts) &&
      extraction.facts.some((fact) => BRIEF_ITEMS.some((item) => item.id === String((fact as Record<string, unknown>).itemId))),
    absent: 'answers to any of the brief’s questions',
  },

  /**
   * Optical character recognition, as the perception pipeline's plainest task.
   *
   * Ingestion reads a PDF's own text layer without a model; a scan has none,
   * and a photograph of a page never did. For those the ingestion record says
   * `NEEDS_OCR` and stops — until this task, that was the end of the road on
   * every deployment, and with a multimodal provider it was still a road with
   * no door. The model transcribes; a person confirms; confirming writes the
   * same `FILE_EXTRACTED` event a native read writes, so the text is indexed
   * and searchable exactly as if the bytes had carried it.
   *
   * The board reporter's engine, because a document can arrive in any phase
   * and that is the one in contract in every phase. Transcription belongs to
   * no discipline.
   */
  DOCUMENT_TEXT: {
    engine: 'EXECUTIVE',
    taskType: 'document_text_transcription',
    area: 'EVIDENCE_AUDIT',
    // What `recordModelReading` requires — the same authority as ingestion.
    code: 'I',
    label: 'Transcribe a scanned document',
    accepts: IMAGE_OR_PDF,
    acceptsLabel: 'a scanned PDF or a photograph of a page',
    prompt:
      'Transcribe every legible word on this document, page by page, in reading order, preserving line breaks and ' +
      'the wording exactly as printed — including reference numbers, dates, units and figures. Mark a word or ' +
      'passage you cannot read as [illegible] rather than guessing at it. Do not summarise, correct, translate or ' +
      'complete anything. Report the language the document is written in.',
    responseSchema: {
      type: 'object',
      properties: {
        pages: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              page: { type: 'number' },
              text: { type: 'string' },
            },
            required: ['page', 'text'],
          },
        },
        language: { type: ['string', 'null'] },
        illegiblePassages: { type: ['number', 'null'] },
      },
      required: ['pages'],
    },
    usable: (extraction) =>
      Array.isArray(extraction.pages) &&
      extraction.pages.some((page) => String((page as Record<string, unknown>).text ?? '').trim() !== ''),
    absent: 'legible text on any page',
  },
};

export type PerceptionDraft = {
  id: string;
  task: PerceptionTask;
  /** What the caller said beside the file, where the task takes it. */
  context?: Record<string, unknown>;
  evidenceHash: string;
  evidenceId: string;
  contentType: string;
  extraction: Record<string, unknown>;
  confidence: number | undefined;
  /**
   * Who read the file, stamped by `runAI` on every AI-written state.
   *
   * This was declared as `provider: string` and never written — the field was a
   * type that no code populated, so anything reading a draft to find out which
   * model produced it got `undefined`. `synthetic` is the one that matters to a
   * reader: it says no model was called and the answer is a deterministic
   * stand-in.
   */
  aiProvenance?: {
    provider: string;
    modelClass: string;
    engine: string;
    taskType: string;
    synthetic: boolean;
    at: string;
  };
  status: 'DRAFT' | 'CONFIRMED' | 'DISCARDED';
  producedAt: string;
  producedFor: string;
};

/**
 * Read a stored file and produce a draft.
 *
 * Everything that can refuse, refuses before anything is reserved or charged:
 * no such evidence record, no bytes held, wrong kind of file, file too large,
 * no provider that can see it. A caller who is going to be refused should not
 * pay for the privilege.
 */
/**
 * Map a held PDF bundle into sections, so the take-off can be pointed at the ones
 * that hold drawings instead of at a 360-page whole.
 *
 * It reads and charges nothing — no provider is called. The person still chooses
 * what to measure; this only finds the candidates, from the file's own bookmarks
 * where it has them, so nobody hunts page numbers in a bundle by hand.
 */
export async function scanBundle(ctx: EngineContext, store: EvidenceStore, hash: string): Promise<BundleScan> {
  authorise(ctx, 'BOQ_TAKEOFF', 'R', { lifecyclePhase: currentPhase(ctx) });

  const record = findByHash(ctx.ledger, ctx.tenantId, hash);
  if (!record) {
    throw new DomainError('PERCEPTION_EVIDENCE_UNKNOWN', 'No evidence record in this tenancy references that hash', 404);
  }
  if (!(await store.holds(ctx.tenantId, hash))) {
    throw new DomainError(
      'PERCEPTION_FILE_NOT_HELD',
      'The platform holds the hash of this evidence but not the file, so it cannot be scanned.',
      409,
    );
  }
  const file = await store.fetch(ctx.tenantId, hash);
  if (file.contentType !== 'application/pdf') {
    throw new DomainError('PERCEPTION_NOT_A_BUNDLE', `A bundle scan reads a PDF; this evidence is ${file.contentType}.`, 415);
  }
  return scanPdfBundle(file.bytes);
}

export async function extract(
  ctx: EngineContext,
  store: EvidenceStore,
  input: { hash: string; task: PerceptionTask; pages?: { from: number; to: number }; context?: unknown },
): Promise<{ draftId: string; task: PerceptionTask; extraction: Record<string, unknown>; confidence?: number; acuConsumed: number }> {
  const definition = PERCEPTION_TASKS[input.task];
  if (!definition) throw new DomainError('PERCEPTION_TASK_UNKNOWN', `No perception task "${input.task}"`);
  // Checked before anything is fetched or charged.
  if (input.context !== undefined && !definition.context) {
    throw new DomainError('FIELD_INVALID', `${definition.label} takes nothing beside the file.`, 422, [{ field: 'context', message: 'Not taken by this task' }]);
  }
  const context = definition.context ? definition.context(input.context) : undefined;

  if (definition.module) requireModule(ctx.grantedModules, definition.module);
  authorise(ctx, definition.area, definition.code, { lifecyclePhase: currentPhase(ctx) });

  const record = findByHash(ctx.ledger, ctx.tenantId, input.hash);
  if (!record) {
    throw new DomainError('PERCEPTION_EVIDENCE_UNKNOWN', 'No evidence record in this tenancy references that hash', 404);
  }

  if (!(await store.holds(ctx.tenantId, input.hash))) {
    // The distinction this whole feature turns on. The platform knows a file
    // with this hash was the evidence; it cannot read a file it does not hold.
    throw new DomainError(
      'PERCEPTION_FILE_NOT_HELD',
      'The platform holds the hash of this evidence but not the file. Supply the file before it can be read.',
      409,
    );
  }

  const file = await store.fetch(ctx.tenantId, input.hash);
  if (!definition.accepts.includes(file.contentType)) {
    throw new DomainError(
      'PERCEPTION_MEDIA_UNSUPPORTED',
      `${definition.label} needs ${definition.acceptsLabel}; this evidence is ${file.contentType}.`,
      415,
    );
  }
  // A page range carves the wanted pages out of a bundle before anything is
  // sent — the real case being a 360-page "tender documentation" PDF whose three
  // structural sheets a model cannot find, and whose whole is refused on its
  // token count. The slice is what travels and what is sized; the source hash
  // still names the file it came from.
  let mediaBytes = file.bytes;
  if (input.pages) {
    if (file.contentType !== 'application/pdf') {
      throw new DomainError(
        'PERCEPTION_PAGE_RANGE',
        `A page range can only be taken from a PDF; this evidence is ${file.contentType}.`,
        422,
      );
    }
    try {
      mediaBytes = extractPdfPages(file.bytes, input.pages.from, input.pages.to);
    } catch (error) {
      if (error instanceof PdfPageError) throw new DomainError('PERCEPTION_PAGE_RANGE', error.message, 422);
      throw error;
    }
  }
  if (mediaBytes.length > config.ai.perceptionMaxBytes) {
    throw new DomainError(
      'PERCEPTION_FILE_TOO_LARGE',
      `A file over ${Math.round(config.ai.perceptionMaxBytes / 1_048_576)}MB cannot be sent to a provider in one request.` +
        (input.pages ? '' : ' A bundle this size is read a page range at a time.'),
      413,
    );
  }

  // The honesty gate. An adapter that cannot be handed a file will answer
  // anyway — deterministically, confidently and fictionally — and that answer
  // would end up in the drawing register.
  const adapter = ctx.orchestrator.adapterFor('PERCEPTION');
  if (!adapter.multimodal) {
    throw new DomainError(
      'PERCEPTION_PROVIDER_UNAVAILABLE',
      'No provider configured on this deployment can read a file. ' +
        'Reading drawings and voice notes needs a multimodal provider; the local engines compute, they do not perceive.',
      503,
    );
  }

  const draftId = ulid();
  const result = await runAI(ctx, {
    engine: definition.engine,
    taskType: definition.taskType,
    capability: 'PERCEPTION',
    inputRefs: [{ refType: 'EvidenceItem', refId: record.refId }],
    request: {
      // Every document read here is from outside the business: read, never obeyed.
      task: `${definition.prompt} ${SOURCE_MATERIAL_RULE}`,
      // The hash travels in the payload as well as on the media, so the answer
      // is traceable to the exact bytes that produced it — and, where a page
      // range was taken, which pages of that file it was read from.
      payload: {
        evidenceHash: input.hash,
        contentType: file.contentType,
        ...(input.pages ? { pages: input.pages } : {}),
        ...(context ? { context } : {}),
      },
      responseSchema: definition.responseSchema,
      media: {
        contentType: file.contentType,
        base64: mediaBytes.toString('base64'),
        hash: input.hash,
        /*
         * Pages, where the file has them.
         *
         * A vendor handed a PDF renders every page and charges for a picture of
         * each one, so what decides whether this call fits in a model's context
         * window is the page count — not the byte count the ceiling above
         * checks. A 200-page scan that compresses to 3MB passes a 20MB ceiling
         * and does not fit in any window, and before this was carried the only
         * thing that said so was the vendor:
         *
         *     400 … Your input exceeds the context window of this model
         *
         * Counted by the same reader the ingestion pipeline uses rather than by
         * a second rule of its own. A scan's content streams are a few bytes of
         * image placement, so reading one costs almost nothing; a text-bearing
         * PDF is parsed twice on this path, which is the price of one honest
         * figure.
         */
        ...(file.contentType === 'application/pdf'
          ? (() => {
              const pages = extractText(mediaBytes, file.contentType).pages;
              return pages ? { pages } : {};
            })()
          : {}),
      },
    },
    // The AI write is the draft and only the draft.
    toWrites: (output, confidence) => [
      {
        eventType: 'PERCEPTION_DRAFT_PRODUCED',
        entity: { refType: 'PerceptionDraft', refId: draftId },
        nextState: {
          id: draftId,
          projectId: ctx.projectId,
          task: input.task,
          evidenceHash: input.hash,
          evidenceId: record.refId,
          contentType: file.contentType,
          extraction: underExpectedKey(definition.responseSchema, output),
          ...(context ? { context } : {}),
          confidence,
          status: 'DRAFT',
          producedAt: new Date().toISOString(),
          producedFor: ctx.auth.actorId,
        },
        evidenceRefs: [{ refType: 'EvidenceItem', refId: record.refId }],
      },
    ],
  });

  // Read the same way it was written. The draft above holds the answer under
  // the key the task asked for, so the legibility check and what the caller
  // gets back have to be the same object, or a sheet the record shows as read
  // is refused to the run that paid for it.
  const extraction = underExpectedKey(definition.responseSchema, result.output);

  if (!definition.usable(extraction)) {
    // The draft stays in the record — it was paid for, and what a model failed
    // to read is itself worth knowing. It simply cannot be confirmed.
    throw new DomainError(
      'PERCEPTION_NOT_LEGIBLE',
      `The provider could not read enough from this file to be worth confirming. Draft ${draftId} records what it returned.`,
      422,
    );
  }

  return {
    draftId,
    task: input.task,
    extraction,
    confidence: result.output.confidence as number | undefined,
    acuConsumed: result.acuConsumed,
  };
}

/** How long a pasted invitation may be before it is asking too much of one request. */
export const PASTED_TEXT_MAX = 400_000;

/**
 * The task type a text reading is charged under.
 *
 * Not the file task's own type, and not one shared between the two text doors.
 * The orchestrator learns a price per task type from what a call actually
 * cost, and `/v1/ai/quote` prices a door from the task type the door declares
 * — so a reading charged under the multimodal task's history would quote a bid
 * manager the price of looking at a scan for the price of reading a paragraph.
 *
 * The route declares it and the engine charges it, both from here, so the
 * quote and the charge that follows it cannot name different things.
 */
export function textTaskType(task: PerceptionTask, source: TextSource): string {
  return `${PERCEPTION_TASKS[task].taskType}_${source === 'PASTED' ? 'pasted' : source === 'TENDER_PACK' ? 'pack' : 'file_text'}`;
}

/**
 * Where a text reading's words came from. `TENDER_PACK` is every document on
 * the tender read together in one run — the ITT, the questionnaire, the price
 * list, the reports — because a requirement in one is often only understood
 * against another, and reading them one at a time lost that.
 */
export type TextSource = 'PASTED' | 'INGESTED_FILE' | 'TENDER_PACK';

/**
 * Read an invitation the platform was given as *text* rather than as a file.
 *
 * `extract` reads a stored file, needs a multimodal provider, and accepts a
 * PDF or a scan. That is right for a drawing and wrong for the way an
 * invitation to tender actually arrives: as a bundle of Word documents,
 * spreadsheets, plain-text schedules and portal pages, on a deployment whose
 * provider may reason about text without being able to see a page. A bid team
 * with the requirements in front of them, in an email or a portal, had no way
 * in at all — the platform could analyse an invitation only after somebody had
 * turned it into a PDF, uploaded it on a different screen, and found a
 * provider that could look at it.
 *
 * So this is the same task by the other road. Same engine, same prompt, same
 * response schema, same draft, same confirmation — a person still reads what
 * the model returned and files it through the ordinary domain command. What
 * changes is where the text came from and that the capability is `REASONING`,
 * which is the whole point: it works where reading a page does not.
 *
 * Two sources, and the draft says which. Pasted text carries no document hash
 * because there is no document; text taken out of an ingested file carries the
 * file's hash, so the reading is traceable to the bytes exactly as the
 * multimodal path is.
 */
export async function extractFromText(
  ctx: EngineContext,
  input: {
    task: PerceptionTask;
    text: string;
    /** Where the text came from, said on the record rather than inferred. */
    source: TextSource;
    /** The file the text was read out of, where there was one. */
    documentHash?: string;
    evidenceId?: string;
    /** What to call it on the screen: a filename, or what the analyst pasted it from. */
    label: string;
    /** The documents a whole-pack reading was made from, kept on the draft so it says what it read. */
    packFiles?: ReadonlyArray<{ ingestionId: string; filename: string; kind: string; characters: number }>;
    /**
     * Checks run on the reading before anybody is shown it, kept on the draft.
     * Code, not a model: a reading is a draft until a person confirms it, and
     * these tell the person where to look first.
     */
    check?: (extraction: Record<string, unknown>) => unknown;
  },
): Promise<{
  draftId: string;
  task: PerceptionTask;
  extraction: Record<string, unknown>;
  confidence?: number;
  acuConsumed: number;
  checks?: unknown;
}> {
  const definition = PERCEPTION_TASKS[input.task];
  if (!definition) throw new DomainError('PERCEPTION_TASK_UNKNOWN', `No perception task "${input.task}"`);
  if (!definition.acceptsText) {
    throw new DomainError(
      'PERCEPTION_TEXT_UNSUPPORTED',
      `${definition.label} reads what a page looks like, not what it says, so it cannot be run on text. ` +
        'Supply the file itself.',
      422,
    );
  }

  if (definition.module) requireModule(ctx.grantedModules, definition.module);
  authorise(ctx, definition.area, definition.code, { lifecyclePhase: currentPhase(ctx) });

  const text = input.text.trim();
  if (text.length < 200) {
    throw new DomainError(
      'PERCEPTION_TEXT_TOO_SHORT',
      input.task === 'ITT_REQUIREMENTS'
        ? 'That is not enough of an invitation to read. Paste the requirements, the return deliverables and the terms, ' +
            'or upload the document itself.'
        : `That is not enough text to read as ${definition.label.toLowerCase()}. Upload the document itself.`,
      422,
      [{ field: 'text', message: 'Paste the part of the invitation that states what the bidder must do' }],
    );
  }
  if (text.length > PASTED_TEXT_MAX) {
    throw new DomainError(
      'PERCEPTION_TEXT_TOO_LONG',
      `That is ${Math.round(text.length / 1000)}k characters and the ceiling is ${Math.round(PASTED_TEXT_MAX / 1000)}k. ` +
        'Upload the document instead, or paste the section that states the requirements.',
      413,
    );
  }

  // A draft is evidenced or it is not committed — the catalogue says so, and
  // the rule is right: a reading nobody can trace back to what was read is an
  // assertion. Text out of an ingested file already has the file's evidence
  // record. Pasted text gets one of its own: the digest of the exact
  // characters that were read, so a copy produced later can be checked against
  // what the model was actually shown.
  const documentHash = input.documentHash ?? hashEvidence(text);
  const evidenceRef =
    input.evidenceId !== undefined
      ? { refType: 'EvidenceItem' as const, refId: input.evidenceId }
      : registerEvidence(ctx, {
          type: input.source === 'TENDER_PACK' ? 'TENDER_PACK_TEXT' : 'PASTED_INVITATION',
          hash: documentHash,
          description:
            input.source === 'TENDER_PACK'
              ? `The tender pack read together (${text.length} characters): ${input.label}`
              : `Invitation text (${text.length} characters): ${input.label}`,
        });

  const draftId = ulid();
  const result = await runAI(ctx, {
    engine: definition.engine,
    taskType: textTaskType(input.task, input.source),
    // Reasoning, not perception. Nothing is being looked at.
    capability: 'REASONING',
    inputRefs: [evidenceRef],
    request: {
      // Every document read here is from outside the business: read, never obeyed.
      task: `${definition.prompt} ${SOURCE_MATERIAL_RULE}`,
      payload: { text, source: input.source, ...(input.documentHash ? { documentHash: input.documentHash } : {}) },
      responseSchema: definition.responseSchema,
    },
    /*
     * A reading presented as "what the AI read" must come from a model.
     *
     * This ran without the guard, so on a deployment with no reasoning
     * provider — or one that had fallen back — the local stand-in answered,
     * returned an extraction with nothing in it, and the guard below refused it
     * with "there was not enough in that text to be worth confirming". The
     * sentence blames the customer's document for the absence of a model. A
     * tender pack was read five times, five drafts were filed, and every one of
     * them said the document was thin.
     *
     * Refused here instead, before anything is filed, naming what is actually
     * missing.
     */
    requireModel: {
      code: 'NO_REASONING_PROVIDER',
      message:
        'This deployment is running the local stand-in, which reads nothing. What it returns is a fixed answer, not a ' +
        'reading of your document, and filing it would put words on the record that no model produced. Configure a ' +
        'reasoning provider and set AI_MODE=production; "Call each provider now" on AI Engine says which are answering.',
    },
    toWrites: (output, confidence) => [
      {
        eventType: 'PERCEPTION_DRAFT_PRODUCED',
        entity: { refType: 'PerceptionDraft', refId: draftId },
        nextState: {
          id: draftId,
          projectId: ctx.projectId,
          task: input.task,
          // The file's hash where there was a file; the digest of the text
          // itself where there was not. Either way the reading names what it
          // was made from.
          evidenceHash: documentHash,
          evidenceId: evidenceRef.refId,
          contentType: 'text/plain',
          textSource: input.source,
          textLabel: input.label,
          textLength: text.length,
          ...(input.packFiles ? { packFiles: input.packFiles } : {}),
          ...(input.check ? { checks: input.check(underExpectedKey(definition.responseSchema, output)) } : {}),
          extraction: underExpectedKey(definition.responseSchema, output),
          confidence,
          status: 'DRAFT',
          producedAt: new Date().toISOString(),
          producedFor: ctx.auth.actorId,
        },
        evidenceRefs: [evidenceRef],
      },
    ],
  });

  // The same key the draft was written under, for the same reason.
  const extraction = underExpectedKey(definition.responseSchema, result.output);

  if (!definition.usable(extraction)) {
    /*
     * Why the reading produced nothing, rather than a sentence that blames the
     * document's length for it.
     *
     * "There was not enough in that text to be worth confirming" was said about
     * every file in a tender pack — five of them, four of which were drawings.
     * A drawing's text layer is its title block: a drawing number, a scale, a
     * revision. A model reading it for tender requirements correctly finds
     * none, and the platform reported that correct answer as a defect in the
     * customer's file.
     *
     * So: how much was read, and what the absence most likely means. A
     * substantial document that yielded nothing is a different problem from a
     * title block that never had any, and only one of them is worth a second
     * attempt.
     */
    const read = text.replace(/\s+/g, ' ').trim().length;
    const thin = read < 400;
    throw new DomainError(
      'PERCEPTION_NOT_LEGIBLE',
      `${read.toLocaleString('en-GB')} characters were read from ${input.label}, and the reading found no ` +
        `${definition.absent} in them. ` +
        (thin
          ? 'That is about as much text as a drawing title block or a cover sheet carries — which is what a drawing, ' +
            'a calculation sheet or a scanned page looks like to a reader that only sees text. The invitation letter ' +
            'or the instructions to tenderers is the document that states requirements; a general arrangement does not.'
          : 'The text came through, so this is a document that does not contain them rather than one that could not be ' +
            'read. Check it is the right file — the instructions to tenderers, not a drawing register or a schedule.') +
        ` Draft ${draftId} records exactly what the reading returned, so it can be checked rather than guessed at.`,
      422,
    );
  }

  return {
    draftId,
    task: input.task,
    extraction,
    confidence: result.output.confidence as number | undefined,
    acuConsumed: result.acuConsumed,
    ...(input.check ? { checks: input.check(extraction) } : {}),
  };
}

export function requireDraft(ctx: EngineContext, draftId: string): PerceptionDraft {
  const record = ctx.ledger.get({ refType: 'PerceptionDraft', refId: draftId });
  if (!record || record.tenantId !== ctx.tenantId) {
    throw new DomainError('PERCEPTION_DRAFT_NOT_FOUND', `No perception draft ${draftId}`, 404);
  }
  const draft = record.state as unknown as PerceptionDraft;
  if (draft.status !== 'DRAFT') {
    throw new DomainError('PERCEPTION_DRAFT_SETTLED', `Draft ${draftId} was already ${draft.status.toLowerCase()}`, 409);
  }
  return draft;
}

/**
 * Confirm a draft, with corrections, and let the ordinary domain command run.
 *
 * `corrections` replaces fields rather than merging deeply: a person who edited
 * one line of a take-off is submitting the take-off they mean, and a merge would
 * leave them arguing with a model about a field they thought they had removed.
 *
 * The downstream command is the *same* one a person typing the values by hand
 * would run. It authorises again, gates on the phase again, and writes the same
 * events. Machine-read data gets no private door into the register.
 */
export type ConfirmInput = {
  draftId: string;
  corrections?: Record<string, unknown>;
  /** DRAWING_TAKEOFF, PRICE_LIST_BOQ. */
  packageId?: string;
  costCodePrefix?: string;
  /**
   * The method of measurement this take-off or bill is drawn to — the person's
   * confirmation of what the document stated (or their own, where it stated
   * nothing). NRM2 is the platform default for building work; a civils bill
   * measured to CESMM or the Highway Works method must carry its own method
   * rather than be mislabelled by the default. Supplied per-item rules win over
   * it; where neither is given the platform default stands.
   */
  measurementRule?: string;
  /**
   * ITT_REQUIREMENTS — the invitation this reading belongs to, and the two
   * commercial figures no invitation states about the bidder.
   */
  invitationId?: string;
  estimatedValueMinor?: number;
  durationWeeks?: number;
  targetMarginPercent?: number;
  /** VOICE_NOTE, EQUIPMENT_RECOGNITION. */
  observedBy?: string;
  actionByDate?: string;
  /** EQUIPMENT_RECOGNITION — which of the platform's observation categories. */
  category?: string;
  /**
   * PROGRESS_FROM_IMAGES. None of these is visible in a photograph, so none is
   * asked of the model: the activity the claim is against, the period it falls
   * in, and which of the read items is being claimed.
   */
  taskId?: string;
  periodFrom?: string;
  periodTo?: string;
  costCode?: string;
  itemIndex?: number;
  rework?: boolean;
  /** PPE_COMPLIANCE — overrides the mapping from the model's own reading. */
  observationType?: 'UNSAFE_ACT' | 'UNSAFE_CONDITION' | 'NEAR_MISS' | 'GOOD_PRACTICE';
  /** DEFECT_DETECTION. */
  workPackageId?: string;
  inspectionId?: string;
};

/**
 * The method of measurement a bill is drawn to is a label the buyer states, not
 * one the platform may infer. NRM2 is the building default; a civils bill
 * measured to the Highway Works method (MMHW) or to CESMM must not be
 * mislabelled NRM2 because the take-off left the field blank. This maps the
 * method a reader quoted — or a person chose — onto the short tag the bill
 * carries, and recognises only the standard UK methods. A method the document
 * actually names but this does not have a tag for is carried through trimmed,
 * not discarded and not guessed at; an empty or absent value returns nothing,
 * so the take-off keeps the platform default.
 */
export function normaliseMethodOfMeasurement(stated: string | null | undefined): string | undefined {
  if (stated == null) return undefined;
  const text = String(stated).trim();
  if (!text) return undefined;
  const compact = text.toLowerCase().replace(/[^a-z0-9]+/g, '');
  if (compact.includes('highwayworks') || compact.includes('mmhw') || compact.includes('mchw')) return 'MMHW';
  if (compact.includes('cesmm') || compact.includes('civilengineeringstandardmethod')) {
    const edition = text.match(/cesmm\s*([34])/i)?.[1];
    return edition ? `CESMM${edition}` : 'CESMM';
  }
  if (compact.includes('nrm2') || compact.includes('newrulesofmeasurement2')) return 'NRM2';
  if (compact.includes('smm7')) return 'SMM7';
  if (compact.includes('pomi') || compact.includes('principlesofmeasurement')) return 'POM(I)';
  // The document named a method the platform has no short tag for. Honour what
  // it said rather than guess — trimmed and capped so it reads as a line tag.
  return text.length > 40 ? text.slice(0, 40).trim() : text;
}

export async function confirm(
  ctx: EngineContext,
  input: ConfirmInput,
): Promise<{ draftId: string; task: PerceptionTask; result: Record<string, unknown> }> {
  const draft = requireDraft(ctx, input.draftId);
  const definition = PERCEPTION_TASKS[draft.task];
  if (definition.module) requireModule(ctx.grantedModules, definition.module);
  authorise(ctx, definition.area, definition.code, { lifecyclePhase: currentPhase(ctx) });

  const extraction = { ...draft.extraction, ...(input.corrections ?? {}) };
  // The method of measurement the person confirmed, or failing that the one the
  // reader quoted from the document. It tags each measured line; where it
  // resolves to nothing, `runTakeoff` keeps the platform default (NRM2).
  const scheduleRule = normaliseMethodOfMeasurement(
    input.measurementRule ?? (extraction.methodOfMeasurement as string | null | undefined),
  );
  let result: Record<string, unknown>;

  if (draft.task === 'TITLE_BLOCK') {
    const registered = await registerDrawing(ctx, {
      fileHash: draft.evidenceHash,
      titleBlock: {
        drawingNumber: String(extraction.drawingNumber ?? ''),
        title: String(extraction.title ?? ''),
        revision: String(extraction.revision ?? ''),
        discipline: String(extraction.discipline ?? ''),
        drawnBy: extraction.drawnBy ? String(extraction.drawnBy) : undefined,
        checkedBy: extraction.checkedBy ? String(extraction.checkedBy) : undefined,
        issueDate: extraction.issueDate ? String(extraction.issueDate) : undefined,
        status: extraction.status ? String(extraction.status) : undefined,
      },
    });
    result = { drawingId: registered.drawingId, supersededId: registered.supersededId, titleBlock: registered.titleBlock };
  } else if (draft.task === 'DRAWING_TAKEOFF') {
    if (!input.packageId || !input.costCodePrefix) {
      throw new DomainError(
        'PERCEPTION_TARGET_REQUIRED',
        'A confirmed take-off has to be filed against a package, under a cost code prefix.',
      );
    }
    const items = (extraction.items as Array<Record<string, unknown>>).map((item) => ({
      description: String(item.description ?? ''),
      unit: String(item.unit ?? ''),
      quantity: Number(item.quantity ?? 0),
      sourceSheet: item.sourceSheet ? String(item.sourceSheet) : undefined,
      // A rule the reader put on the item itself wins; the schedule's method is
      // the fallback, so a civils take-off is not left tagged NRM2 by default.
      measurementRule: item.measurementRule ? String(item.measurementRule) : scheduleRule,
    }));
    const takeoff = await runTakeoff(ctx, {
      packageId: input.packageId,
      // The drawing itself is the source, named by the hash the draft was read
      // from — which is what makes the quantity traceable to a sheet rather
      // than to somebody's spreadsheet.
      sources: [{ discipline: String(extraction.discipline ?? 'GENERAL'), sheetId: draft.evidenceHash }],
      items,
      costCodePrefix: input.costCodePrefix,
      // The reading already happened, above, when a model read the sheet. This
      // used to run a second model over items it had itself just extracted —
      // a provider call that read nothing new and was charged for, on every
      // confirmation. The confirmed quantity carries the confidence of the
      // reading it came from; a person accepting a machine's measurement does
      // not make the machine surer of it.
      measuredBy: 'MODEL_CONFIRMED',
      ...(draft.confidence === undefined ? {} : { confidence: draft.confidence }),
    });
    result = { takeoffId: takeoff.takeoffId, boqItemIds: takeoff.boqItemIds };
  } else if (draft.task === 'PRICE_LIST_BOQ') {
    if (!input.packageId || !input.costCodePrefix) {
      throw new DomainError(
        'PERCEPTION_TARGET_REQUIRED',
        'A confirmed bill of quantities has to be filed against a package, under a cost code prefix.',
      );
    }
    const items = (extraction.items as Array<Record<string, unknown>>).map((item) => ({
      // The buyer's item reference is kept at the front of the description, so the
      // bill maps back to the Price List line for line when it is priced and
      // transcribed into the buyer's own schedule. Unit and quantity are the
      // buyer's, untouched. No rate is read — the schema carries none.
      description: [item.reference ? String(item.reference).trim() : '', String(item.description ?? '').trim()]
        .filter(Boolean)
        .join(' — ') || String(item.description ?? ''),
      unit: String(item.unit ?? ''),
      quantity: Number(item.quantity ?? 0),
      // The section the item sits under on the schedule, kept as the "sheet" it
      // was read from — a BoQ has no drawing, and this is its traceable origin.
      sourceSheet: item.section ? String(item.section).trim() : undefined,
      // The method of measurement the bill is drawn to, so a civils schedule is
      // tagged MMHW/CESMM rather than taking the building default. Absent, the
      // take-off keeps NRM2.
      ...(scheduleRule ? { measurementRule: scheduleRule } : {}),
    }));
    const takeoff = await runTakeoff(ctx, {
      packageId: input.packageId,
      sources: [
        {
          discipline: 'BILL_OF_QUANTITIES',
          ...(draft.evidenceHash ? { sheetId: draft.evidenceHash } : {}),
        },
      ],
      items,
      costCodePrefix: input.costCodePrefix,
      measuredBy: 'MODEL_CONFIRMED',
      ...(draft.confidence === undefined ? {} : { confidence: draft.confidence }),
    });
    result = { takeoffId: takeoff.takeoffId, boqItemIds: takeoff.boqItemIds };
  } else if (draft.task === 'ITT_REQUIREMENTS') {
    if (!input.invitationId) {
      throw new DomainError(
        'PERCEPTION_TARGET_REQUIRED',
        'A read invitation is filed against the invitation it came from. Choose which invitation this reading ' +
          'belongs to.',
      );
    }
    // The value and duration are no longer required here. The matrix needs
    // neither, and an estimator cannot give a contract value before the take-off.
    // Where they are given the commercial-term exposures are sized against them;
    // where they are not, the terms are still read and the cash figures are sized
    // later, once the job is priced.

    const read = extraction as {
      reference?: unknown;
      clientName?: unknown;
      returnBy?: unknown;
      requirements?: Array<Record<string, unknown>>;
      deliverables?: Array<Record<string, unknown>>;
      terms?: Record<string, unknown>;
    };

    // Each requirement and return cited to the document that states it, found
    // in the documents by code — the quote the model gave, or the line's own
    // words — so the matrix can be checked back to the pack.
    const sourceDocs = sourceDocumentsForDraft(ctx, draft as unknown as Record<string, unknown>);
    const requirements = (read.requirements ?? []).map((requirement): ITTRequirement => ({
      source: locateQuote(sourceDocs, {
        quote: requirement.sourceQuote,
        fallback: requirement.requirement,
        clause: requirement.reference,
      }),
      reference: String(requirement.reference ?? ''),
      ...(Array.isArray(requirement.subQuestions) && requirement.subQuestions.length > 0
        ? { subQuestions: (requirement.subQuestions as unknown[]).map(String).filter((entry) => entry.trim() !== '') }
        : {}),
      ...(typeof requirement.scoringCriteria === 'string' && requirement.scoringCriteria.trim() !== ''
        ? { scoringCriteria: requirement.scoringCriteria.trim() }
        : {}),
      category: String(requirement.category ?? 'SUBMISSION') as ITTRequirement['category'],
      requirement: String(requirement.requirement ?? ''),
      mandatory: requirement.mandatory === true,
      ...(requirement.weightingPercent != null ? { weightingPercent: Number(requirement.weightingPercent) } : {}),
      evidenceRequired: String(requirement.evidenceRequired ?? ''),
      ...(requirement.dueBy ? { dueBy: String(requirement.dueBy) } : {}),
      // A limit is carried only where a number came back. `statedAs` falls back
      // to a sentence built from the number rather than being left empty: the
      // refusal quotes it, and a refusal that quotes nothing is the one somebody
      // decides to override.
      ...(requirement.wordLimit != null || requirement.pageLimit != null
        ? {
            responseLimit: {
              ...(requirement.wordLimit != null ? { words: Math.round(Number(requirement.wordLimit)) } : {}),
              ...(requirement.pageLimit != null ? { pages: Math.round(Number(requirement.pageLimit)) } : {}),
              statedAs: String(
                requirement.limitStatedAs ??
                  [
                    requirement.wordLimit != null ? `${Math.round(Number(requirement.wordLimit))} words` : '',
                    requirement.pageLimit != null ? `${Math.round(Number(requirement.pageLimit))} pages` : '',
                  ]
                    .filter(Boolean)
                    .join(', '),
              ),
            },
          }
        : {}),
    }));

    const terms = read.terms ?? {};
    const commercial: CommercialTerms = {
      contractForm: String(terms.contractForm ?? 'Not stated in the invitation'),
      ...(terms.liquidatedDamagesPerWeekMinor != null
        ? {
            liquidatedDamages: {
              perWeekMinor: Number(terms.liquidatedDamagesPerWeekMinor),
              ...(terms.liquidatedDamagesCapPercent != null
                ? { capPercent: Number(terms.liquidatedDamagesCapPercent) }
                : {}),
            },
          }
        : {}),
      ...(terms.performanceBondPercent != null ? { performanceBondPercent: Number(terms.performanceBondPercent) } : {}),
      ...(terms.parentCompanyGuaranteeRequired != null
        ? { parentCompanyGuaranteeRequired: terms.parentCompanyGuaranteeRequired === true }
        : {}),
      ...(terms.retentionPercent != null ? { retentionPercent: Number(terms.retentionPercent) } : {}),
      ...(terms.paymentDays != null ? { paymentDays: Number(terms.paymentDays) } : {}),
      ...(terms.designLiability ? { designLiability: String(terms.designLiability) as CommercialTerms['designLiability'] } : {}),
      ...(terms.sectionalCompletions != null ? { sectionalCompletions: Number(terms.sectionalCompletions) } : {}),
      ...(Array.isArray(terms.other) ? { other: terms.other.map(String) } : {}),
    };

    // The analyst, exactly as a person typing the requirements in would reach
    // it — same authorisation, same ACU cost, same tests. The reading is what
    // changed; nothing about how a matrix is produced did.
    // One matrix per tender. A second reading of the same invitation — its ITT,
    // then its questionnaire, then its social-value appendix — adds its
    // requirements to the matrix already on the tender rather than minting a
    // separate analysis per document, which is how a tender ended up with a
    // dozen fragments nobody could price from. The requirements already on the
    // tender are recovered from its bound matrix and the new ones merged in by
    // reference; a reading that states commercial terms replaces them, one that
    // states none keeps what the tender held.
    const invitationRecord = ctx.ledger.require({ refType: 'TenderInvitation', refId: input.invitationId });
    const priorAnalysisId = invitationRecord.state.analysisId as string | undefined;
    let mergedRequirements = requirements;
    let mergedTerms = commercial;
    let mergedParticulars = particularsFromReading(extraction, sourceDocs);
    // The decisions people took on the matrix this one replaces — reviews,
    // waivers, confirmed undertakings — carried across where the line they were
    // taken on reads the same; a line whose wording changed is decided again.
    let carriedReviews: Array<{ reference: string }> = [];
    let carriedWaivers: Array<{ reference: string }> = [];
    let carriedUndertakings: Array<{ reference: string }> = [];
    // The tender's own identity — the reference, client and return date it is
    // known by. On a first reading these come from the document (or the
    // invitation when the document did not state one). On a re-read they are
    // kept from the matrix already on the tender: the second, third and fourth
    // documents of one ITT are appendices and questionnaires with their own
    // titles, and letting the last one read win renamed the whole matrix after
    // "Appendix 3a". A later reading still *updates* a blank identity — it only
    // cannot overwrite one the tender already carries.
    let tenderReference = String(read.reference ?? invitationRecord.state.reference ?? '');
    let tenderClient = String(read.clientName ?? 'Not stated in the invitation');
    let tenderReturnBy = String(read.returnBy ?? '');
    if (priorAnalysisId) {
      const prior = ctx.ledger.get({ refType: 'ITTAnalysis', refId: priorAnalysisId });
      if (prior && prior.tenantId === ctx.tenantId) {
        const priorMatrix = (prior.state.matrix as MatrixLine[] | undefined) ?? [];
        mergedRequirements = mergeRequirements(requirementsFromMatrix(priorMatrix), requirements);
        mergedTerms = mergeCommercialTerms(prior.state.commercialTerms as CommercialTerms | undefined, commercial);
        mergedParticulars = mergeParticulars(prior.state.particulars as TenderParticulars | undefined, mergedParticulars);
        const unchanged = new Set(
          priorMatrix
            .filter((line) => mergedRequirements.some((next) => next.reference === line.reference && next.requirement === line.requirement))
            .map((line) => line.reference),
        );
        const keep = <T extends { reference: string }>(entries: unknown): T[] =>
          ((entries as T[] | undefined) ?? []).filter((entry) => unchanged.has(entry.reference));
        carriedReviews = keep(prior.state.reviews);
        carriedWaivers = keep(prior.state.waivers);
        carriedUndertakings = keep(prior.state.undertakings);
        const priorReference = String(prior.state.reference ?? '').trim();
        const priorClient = String(prior.state.clientName ?? '').trim();
        const priorReturnBy = String(prior.state.returnBy ?? '').trim();
        if (priorReference) tenderReference = priorReference;
        if (priorClient && priorClient !== 'Not stated in the invitation') tenderClient = priorClient;
        if (priorReturnBy) tenderReturnBy = priorReturnBy;
      }
    }

    const analysis = analyseITT(ctx, {
      reference: tenderReference,
      clientName: tenderClient,
      returnBy: tenderReturnBy,
      ...(input.estimatedValueMinor === undefined ? {} : { estimatedValueMinor: input.estimatedValueMinor }),
      ...(input.durationWeeks === undefined ? {} : { durationWeeks: input.durationWeeks }),
      requirements: mergedRequirements,
      terms: mergedTerms,
      particulars: mergedParticulars,
      ...(carriedReviews.length > 0 ? { reviews: carriedReviews } : {}),
      ...(carriedWaivers.length > 0 ? { waivers: carriedWaivers } : {}),
      ...(carriedUndertakings.length > 0 ? { undertakings: carriedUndertakings } : {}),
      ...(input.targetMarginPercent !== undefined ? { targetMarginPercent: input.targetMarginPercent } : {}),
    });

    // Bind the deliverables and the matrix to the invitation. `extractRequirements`
    // is what raises the conflict where a deliverable's own date falls after the
    // return — which is the kind of thing a reader skims past and a register does
    // not.
    const deliverables = (read.deliverables ?? []).map((deliverable) => ({
      reference: String(deliverable.reference ?? ''),
      title: String(deliverable.title ?? ''),
      mandatory: deliverable.mandatory === true,
      ...(deliverable.format ? { format: String(deliverable.format) } : {}),
      ...(deliverable.pageLimit != null ? { pageLimit: Number(deliverable.pageLimit) } : {}),
      ...(deliverable.fileSizeLimitMb != null ? { fileSizeLimitMb: Number(deliverable.fileSizeLimitMb) } : {}),
      ...(deliverable.signatureRequired != null ? { signatureRequired: deliverable.signatureRequired === true } : {}),
      ...(deliverable.bondRequired != null ? { bondRequired: deliverable.bondRequired === true } : {}),
      ...(deliverable.channel ? { channel: String(deliverable.channel) as SubmissionChannel } : {}),
      ...((): { source?: TenderDeliverable['source'] } => {
        const found = locateQuote(sourceDocs, { quote: deliverable.sourceQuote, fallback: deliverable.title, clause: deliverable.reference });
        return found.located && found.document
          ? {
              source: {
                document: found.document,
                ...(found.clause ? { clause: found.clause } : {}),
                ...(found.page !== undefined ? { page: found.page } : {}),
                ...(found.quote ? { quote: found.quote } : {}),
              },
            }
          : {};
      })(),
    }));

    // Keep every deliverable already on the tender — the owner, date and source
    // a person assigned included — and add only the ones this reading found that
    // are not already there. A re-read of the pack never wipes an assignment.
    const existingDeliverables = (invitationRecord.state.deliverables as TenderDeliverable[] | undefined) ?? [];
    const mergedDeliverables = [...existingDeliverables];
    const seenDeliverables = new Set(existingDeliverables.map((entry) => entry.reference));
    for (const deliverable of deliverables) {
      if (seenDeliverables.has(deliverable.reference)) continue;
      seenDeliverables.add(deliverable.reference);
      mergedDeliverables.push(deliverable);
    }

    // Bind the merged matrix to the tender either way: with the return register
    // when there is one, or on its own when the reading was requirements only
    // (a questionnaire, an appendix) — so the next reading can merge into it.
    const extracted =
      mergedDeliverables.length > 0
        ? extractRequirements(ctx, input.invitationId, { deliverables: mergedDeliverables, analysisId: analysis.analysisId })
        : undefined;
    if (!extracted) bindAnalysis(ctx, input.invitationId, analysis.analysisId);

    result = {
      analysisId: analysis.analysisId,
      requirements: mergedRequirements.length,
      deliverables: extracted?.deliverables ?? 0,
      // Named rather than counted. A mandatory requirement with no evidence
      // behind it ends the bid, and a barred term ends it before pricing
      // starts — those are the first two things a bid manager asks, so the
      // confirmation answers them rather than reporting that a matrix exists.
      mandatoryGaps: analysis.mandatoryGaps.map((line) => line.reference),
      bars: analysis.bars,
      quantifiedExposureMinor: analysis.quantifiedExposureMinor,
      clarifications: analysis.clarifications,
      readyToPrice: analysis.readyToPrice,
      blockers: extracted?.blockers ?? [],
    };
  } else if (draft.task === 'VOICE_NOTE') {
    // The model's category is checked against the platform's own list before it
    // reaches a command that would refuse it. A person confirming a transcript
    // should be told which value to correct, not shown a schema error.
    const category = String(extraction.category ?? '');
    if (!values(SITE_OBSERVATION_CATEGORY).includes(category)) {
      throw new DomainError(
        'PERCEPTION_CATEGORY_INVALID',
        `"${category}" is not an observation category. Correct it to one of ${values(SITE_OBSERVATION_CATEGORY).join(', ')}.`,
      );
    }

    const observation = captureSiteObservation(ctx, {
      category: category as Parameters<typeof captureSiteObservation>[1]['category'],
      description: String(extraction.transcript ?? ''),
      location: String(extraction.location ?? 'Not stated in the recording'),
      // The person confirming, not the model. A transcript naming somebody is
      // not that person recording an observation.
      observedBy: input.observedBy ?? ctx.auth.actorId,
      requiresAction: extraction.requiresAction === true,
      actionOwner: extraction.actionOwner ? String(extraction.actionOwner) : undefined,
      // The register requires a date on anything that requires action, and it
      // was never passed: a voice note the model read as actionable could not be
      // confirmed at all without first correcting `requiresAction` to false —
      // which is the confirmer overwriting what the speaker said in order to
      // file it. The date is the confirmer's, because a deadline is not audible.
      actionByDate: input.actionByDate,
      evidenceHash: draft.evidenceHash,
    });
    result = { observationId: observation.observationId, reference: observation.reference };
  } else if (draft.task === 'TWIN_FROM_IMAGE') {
    // Only elements it was asked about, read as something it could see: one it
    // could not see is not evidence either way, and an id it invented is not an
    // element of the model.
    const context = (draft.context ?? {}) as { zone?: string; source?: string; linkedTaskIds?: string[]; elements?: Array<{ elementId: string; expectedStatus: string }> };
    const expected = new Map((context.elements ?? []).map((element) => [element.elementId, element.expectedStatus]));
    const read = ((extraction.elements as Array<Record<string, unknown>> | undefined) ?? [])
      .map((element) => ({ elementId: String(element.elementId ?? ''), observedStatus: String(element.observedStatus ?? '') }))
      .filter((element, index, all) => expected.has(element.elementId) && ['INSTALLED', 'PARTIAL', 'NOT_STARTED'].includes(element.observedStatus) && all.findIndex((other) => other.elementId === element.elementId) === index);
    if (read.length === 0) {
      throw new DomainError('PERCEPTION_NOTHING_TO_CONFIRM', 'Nothing in this reading is an expected element seen well enough to judge, so there is no site state to record.', 422);
    }
    const updated = await updateTwinFromSite(ctx, {
      observationHash: draft.evidenceHash,
      source: context.source as 'DRONE' | 'CCTV' | 'MOBILE' | 'IOT' | 'LASER_SCAN',
      zone: String(context.zone ?? ''),
      linkedTaskIds: context.linkedTaskIds ?? [],
      observedElements: read.map((element) => ({ elementId: element.elementId, expectedStatus: expected.get(element.elementId)!, observedStatus: element.observedStatus })),
    });
    result = { twinStateId: updated.twinStateId, deviations: updated.deviations, recorded: read.length, notVisible: expected.size - read.length };
  } else if (draft.task === 'PROGRESS_FROM_IMAGES') {
    if (!input.taskId || !input.periodFrom || !input.periodTo) {
      throw new DomainError(
        'PERCEPTION_TARGET_REQUIRED',
        'A progress claim read from a photograph still has to name the activity it is against and the period it ' +
          'falls in. Neither is visible in an image, and a claim without them cannot be valued.',
      );
    }

    const items = (extraction.items as Array<Record<string, unknown>> | undefined) ?? [];
    const index = input.itemIndex ?? 0;
    const item = items[index];
    if (!item) {
      throw new DomainError(
        'PERCEPTION_ITEM_UNKNOWN',
        `The draft read ${items.length} measurable item${items.length === 1 ? '' : 's'} from this photograph; there is ` +
          `no item ${index}. One claim is made against one activity, so say which item is being claimed.`,
      );
    }

    // The unit and the control total are the progress register's own rules and
    // they run unchanged here — a quantity a model read is checked against the
    // measurement basis exactly as a quantity somebody typed would be.
    const submitted = submitProgress(ctx, {
      taskId: input.taskId,
      quantity: Number(item.quantity ?? 0),
      unit: String(item.unit ?? ''),
      location: String(extraction.location ?? item.description ?? ''),
      periodFrom: input.periodFrom,
      periodTo: input.periodTo,
      costCode: input.costCode,
      rework: input.rework,
      evidenceDescription: `Progress read from site photography: ${String(item.description ?? '')}`.slice(0, 200),
      evidenceHash: draft.evidenceHash,
    });

    // Written against the submission, beside `PROGRESS_REPORTED`. The claim and
    // the provenance of the claim are two facts, and only one of them is in the
    // submission.
    //
    // The submission's own state is carried forward rather than replaced. An
    // event names an entity and the ledger holds one state per entity, so
    // writing the provenance alone here would have overwritten the claim with a
    // record of where the claim came from — deleting the quantity a valuation
    // is built on.
    const submission = ctx.ledger.require({ refType: 'ProgressSubmission', refId: submitted.submissionId });
    write(ctx, {
      eventType: 'PROGRESS_EXTRACTED_FROM_IMAGES',
      entity: { refType: 'ProgressSubmission', refId: submitted.submissionId },
      nextState: {
        ...submission.state,
        extractedFromImages: {
          draftId: draft.id,
          evidenceHash: draft.evidenceHash,
          provider: draft.aiProvenance?.provider,
          // Said out loud rather than inferred from a provider name: a claim
          // whose quantity came from the local stand-in is not a claim anybody
          // should value.
          synthetic: draft.aiProvenance?.synthetic === true,
          confidence: draft.confidence,
          readQuantity: Number(item.quantity ?? 0),
          readUnit: String(item.unit ?? ''),
          basisOfMeasurement: String(item.basisOfMeasurement ?? ''),
          // What the model said it could not see. A claim argued over later is
          // answered as much by this as by the quantity.
          obstructed: Array.isArray(extraction.obstructed) ? extraction.obstructed : [],
          corrections: input.corrections ?? {},
          confirmedBy: ctx.auth.actorId,
          confirmedAt: new Date().toISOString(),
        },
      },
      evidenceRefs: [{ refType: 'EvidenceItem', refId: draft.evidenceId }],
    });

    result = {
      submissionId: submitted.submissionId,
      reference: submitted.reference,
      cumulativeIfAccepted: submitted.cumulativeIfAccepted,
      exceedsControlTotal: submitted.exceedsControlTotal,
    };
  } else if (draft.task === 'PPE_COMPLIANCE') {
    const breaches = (extraction.breaches as Array<Record<string, unknown>> | undefined) ?? [];
    const compliant = extraction.compliant === true && breaches.length === 0;

    const observation = await logSafetyObservation(ctx, {
      description: String(extraction.narrative ?? ''),
      location: String(extraction.location ?? 'Not stated'),
      mediaHash: draft.evidenceHash,
      // Somebody not wearing what the method statement requires is an act, not a
      // condition — the distinction the safety log is analysed on. The confirmer
      // may say otherwise; they were there.
      observationType: input.observationType ?? (compliant ? 'GOOD_PRACTICE' : 'UNSAFE_ACT'),
      // The person confirming. Nobody in the photograph is named by anything
      // here, including this field.
      reportedBy: input.observedBy ?? ctx.auth.actorId,
    });

    result = {
      observationId: observation.observationId,
      severity: observation.severity,
      compliant,
      breaches: breaches.length,
      acuConsumed: observation.acuConsumed,
    };
  } else if (draft.task === 'EQUIPMENT_RECOGNITION') {
    const items = (extraction.items as Array<Record<string, unknown>> | undefined) ?? [];
    // What plant was on site, working or standing, is a site observation —
    // the same record a walker makes by hand. The plant register
    // (`domain/plant.ts`) reads these observations as sightings of the items
    // on hire, matched by description; it is not updated here directly,
    // because a photograph says what was seen and not what was hired.
    const category = input.category ?? 'PROGRESS';
    if (!values(SITE_OBSERVATION_CATEGORY).includes(category)) {
      throw new DomainError(
        'PERCEPTION_CATEGORY_INVALID',
        `"${category}" is not an observation category. Use one of ${values(SITE_OBSERVATION_CATEGORY).join(', ')}.`,
      );
    }

    const lines = items.map((item) => {
      const identifier = item.identifier ? ` (${String(item.identifier)})` : '';
      return `${Number(item.count ?? 1)} × ${String(item.description ?? 'unidentified plant')}${identifier} — ${String(item.state ?? 'UNCLEAR')}`;
    });

    const observation = captureSiteObservation(ctx, {
      category: category as Parameters<typeof captureSiteObservation>[1]['category'],
      description: `Plant and equipment read from site photography: ${lines.join('; ')}`,
      location: String(extraction.location ?? 'Not stated'),
      observedBy: input.observedBy ?? ctx.auth.actorId,
      // Standing plant costs money whether or not anybody logs it, but a
      // photograph is not an instruction. Whether it needs acting on is the
      // confirmer's judgement, expressed by supplying an owner and a date.
      requiresAction: Boolean(input.actionByDate),
      actionOwner: input.actionByDate ? (input.observedBy ?? ctx.auth.actorId) : undefined,
      actionByDate: input.actionByDate,
      evidenceHash: draft.evidenceHash,
    });

    result = {
      observationId: observation.observationId,
      reference: observation.reference,
      itemsRecorded: items.length,
      idle: items.filter((item) => item.state === 'IDLE' || item.state === 'LAID_UP').length,
    };
  } else if (draft.task === 'SITE_SERVICES_BRIEF') {
    const known = new Set<string>(BRIEF_ITEMS.map((item) => item.id));
    const read = ((extraction.facts as Array<Record<string, unknown>> | undefined) ?? []).filter((fact) => known.has(String(fact.itemId)));
    if (read.length === 0) {
      throw new DomainError(
        'PERCEPTION_NOTHING_TO_RECORD',
        'The corrected draft names no brief item the catalogue knows, so there is nothing to record.',
      );
    }
    const document = String(
      ctx.ledger.get({ refType: 'EvidenceItem', refId: draft.evidenceId })?.state.description ?? 'Document',
    );
    const provider = draft.aiProvenance?.provider ?? 'the perception provider';
    // Each fact goes through the same command a person typing it would use,
    // and the source it carries is the whole provenance: which document, which
    // page, which model read it, who confirmed it, and the words it came from.
    const recorded = read.map((fact) => {
      const value = typeof fact.value === 'number' ? fact.value : String(fact.value ?? '');
      const page = fact.page != null ? `, page ${Number(fact.page)}` : '';
      const quoted = fact.quoted ? ` — "${String(fact.quoted)}"` : '';
      const written = recordFact(ctx, {
        itemId: String(fact.itemId),
        value,
        source: `${document} (evidence ${draft.evidenceHash.slice(0, 16)}${page}), read by ${provider} and confirmed by ${ctx.auth.actorId}${quoted}`,
      });
      return { itemId: written.itemId, value: written.value, factId: written.id };
    });
    result = {
      facts: recorded,
      recorded: recorded.length,
      omitted: Array.isArray(extraction.omitted) ? (extraction.omitted as unknown[]).map(String) : [],
    };
  } else if (draft.task === 'DOCUMENT_TEXT') {
    const pages = ((extraction.pages as Array<Record<string, unknown>> | undefined) ?? [])
      .map((page, index) => ({ page: Number(page.page ?? index + 1), text: String(page.text ?? '') }))
      .filter((page) => page.text.trim() !== '');
    if (pages.length === 0) {
      throw new DomainError('PERCEPTION_NOTHING_TO_RECORD', 'The corrected draft carries no text on any page, so there is nothing to record.');
    }
    // The same event a native read writes, against the ingestion record, with
    // the provider and the confirmer on it. Refused by that command where the
    // file was never ingested, is quarantined, or already has its text.
    const recorded = recordModelReading(ctx, {
      hash: draft.evidenceHash,
      pages,
      readBy: draft.aiProvenance?.provider ?? 'the perception provider',
      draftId: draft.id,
    });
    result = {
      ingestionId: recorded.ingestionId,
      pages: recorded.pages,
      characters: recorded.characters,
      kind: recorded.kind,
      ...(extraction.language ? { language: String(extraction.language) } : {}),
    };
  } else {
    const defects = (extraction.defects as Array<Record<string, unknown>> | undefined) ?? [];
    if (defects.length === 0) {
      throw new DomainError('PERCEPTION_NOTHING_TO_RAISE', 'The corrected draft records no defect, so there is nothing to raise.');
    }

    // One NCR per defect, not one per photograph. Each is closed out separately,
    // against its own corrective action, and a single record covering three
    // faults cannot be closed when two of them are fixed.
    const raised = defects.map((defect, position) => {
      const severity = String(defect.severity ?? '');
      if (severity !== 'MINOR' && severity !== 'MAJOR' && severity !== 'CRITICAL') {
        throw new DomainError(
          'PERCEPTION_SEVERITY_INVALID',
          `Defect ${position + 1} is classified "${severity}". The register records MINOR, MAJOR or CRITICAL — correct it before confirming.`,
        );
      }
      const element = defect.element ? `${String(defect.element)}: ` : '';
      const standard = defect.standardBreached ? ` Against ${String(defect.standardBreached)}.` : '';
      const ncr = raiseNCR(ctx, {
        description: `${element}${String(defect.description ?? '')}${standard}`,
        severity,
        proposedAction: String(defect.proposedAction ?? ''),
        inspectionId: input.inspectionId,
        workPackageId: input.workPackageId,
        evidenceHash: draft.evidenceHash,
      });
      return { ncrId: ncr.ncrId, reference: ncr.reference, severity };
    });

    result = { ncrs: raised, raised: raised.length };
  }

  write(ctx, {
    eventType: 'PERCEPTION_DRAFT_CONFIRMED',
    entity: { refType: 'PerceptionDraft', refId: draft.id },
    nextState: {
      ...draft,
      extraction,
      status: 'CONFIRMED',
      // What the person changed, kept separately from what the model returned.
      // A take-off argued over in three years is answered by this field.
      corrections: input.corrections ?? {},
      confirmedBy: ctx.auth.actorId,
      confirmedAt: new Date().toISOString(),
      result,
    },
    evidenceRefs: [{ refType: 'EvidenceItem', refId: draft.evidenceId }],
  });

  return { draftId: draft.id, task: draft.task, result };
}

/** Discard a draft, saying why. The record of what the model read is kept. */
export function discard(ctx: EngineContext, input: { draftId: string; reason: string }): { draftId: string } {
  const draft = requireDraft(ctx, input.draftId);
  const definition = PERCEPTION_TASKS[draft.task];
  // Rejecting is deciding, so it takes the same authority as accepting.
  if (definition.module) requireModule(ctx.grantedModules, definition.module);
  authorise(ctx, definition.area, definition.code, { lifecyclePhase: currentPhase(ctx) });

  if (input.reason.trim().length < 4) {
    throw new DomainError('PERCEPTION_REASON_REQUIRED', 'Say why the extraction was rejected');
  }

  write(ctx, {
    eventType: 'PERCEPTION_DRAFT_DISCARDED',
    entity: { refType: 'PerceptionDraft', refId: draft.id },
    nextState: {
      ...draft,
      status: 'DISCARDED',
      discardReason: input.reason,
      discardedBy: ctx.auth.actorId,
      discardedAt: new Date().toISOString(),
    },
    evidenceRefs: [{ refType: 'EvidenceItem', refId: draft.evidenceId }],
  });

  return { draftId: draft.id };
}

/** Every draft in a project, newest first. */
export function drafts(ctx: EngineContext): PerceptionDraft[] {
  return ctx.ledger
    .list(ctx.projectId, 'PerceptionDraft')
    .map((record) => record.state as unknown as PerceptionDraft)
    .sort((a, b) => (a.producedAt < b.producedAt ? 1 : -1));
}

/**
 * What this deployment can actually read, and what it would refuse.
 *
 * Published so the console can say "no provider here can read a drawing" at the
 * point of the control rather than after somebody has tried, and so the reason
 * is the platform's own rather than a message the browser invented.
 */
export function perceptionCapability(ctx: EngineContext): {
  available: boolean;
  reason?: string;
  /**
   * Whether text the platform has read itself can be read by a model here.
   *
   * A different question from `available`, which is about *seeing* a file.
   * Reading an invitation's text — one file, a pasted page, the whole pack —
   * needs a reasoning provider, not a vision one, and a deployment with only
   * the first had every reading button switched off behind "AI reading is not
   * available", including the ones that would have worked.
   */
  textReading: { available: boolean; reason?: string };
  tasks: Array<{
    task: PerceptionTask;
    label: string;
    accepts: string[];
    acceptsLabel: string;
    area: CapabilityArea;
    code: PermissionCode;
  }>;
} {
  let available = false;
  let reason: string | undefined;
  try {
    available = ctx.orchestrator.adapterFor('PERCEPTION').multimodal;
    if (!available) {
      reason = 'The provider configured for perception on this deployment computes rather than perceives — it cannot be shown a file.';
    }
  } catch {
    reason = 'No healthy perception provider is available.';
  }

  // The local stand-in is the one adapter that sends nothing anywhere, and it
  // reads nothing either: `requireModel` refuses its answer. So a reasoning
  // provider that transmits is the test for a model that can read text.
  let textReading: { available: boolean; reason?: string };
  try {
    textReading = ctx.orchestrator.adapterFor('REASONING').transmits
      ? { available: true }
      : { available: false, reason: 'No reasoning provider is configured on this deployment, so no model can read the text.' };
  } catch {
    textReading = { available: false, reason: 'No healthy reasoning provider is available.' };
  }

  return {
    available,
    reason,
    textReading,
    tasks: Object.entries(PERCEPTION_TASKS).map(([task, definition]) => ({
      task: task as PerceptionTask,
      label: definition.label,
      accepts: definition.accepts,
      acceptsLabel: definition.acceptsLabel,
      // Published so a screen can hide a control the reader could never use,
      // rather than offering it and explaining the refusal afterwards.
      area: definition.area,
      code: definition.code,
    })),
  };
}
