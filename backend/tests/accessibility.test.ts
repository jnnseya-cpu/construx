import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';

/**
 * The accessibility fixes `tools/a11y.mjs` found the need for, held in place
 * without a browser. The tool, run in CI's browser job, is what proves them on
 * the rendered console; this is what stops a quiet edit to a shared file
 * undoing one between runs.
 */

const FRONTEND = resolve(import.meta.dirname, '../../frontend');
const read = (path: string) => readFileSync(resolve(FRONTEND, path), 'utf8');
const ui = read('lib/ui.js');
const charts = read('lib/charts.js');
const app = read('app.js');
const css = read('app.css');

describe('every overlay is a modal dialog that keeps and returns the focus', () => {
  it('marks it a modal dialog, named by its heading', () => {
    assert.match(ui, /dialog\.setAttribute\('role', 'dialog'\)/);
    assert.match(ui, /dialog\.setAttribute\('aria-modal', 'true'\)/);
    assert.match(ui, /dialog\.setAttribute\('aria-labelledby', heading\.id\)/);
  });

  it('finds every overlay itself, so none of the places that open one can forget', () => {
    assert.match(ui, /new MutationObserver\(/);
    assert.match(ui, /node\.classList\.contains\('modal-host'\)\) held\.set\(node, holdFocus\(node\)\)/);
  });

  it('keeps Tab and Shift+Tab inside the open dialog', () => {
    assert.match(ui, /if \(event\.key !== 'Tab' \|\| openDialogs\.length === 0\) return;/);
    assert.match(ui, /event\.shiftKey && document\.activeElement === first/);
    assert.match(ui, /!event\.shiftKey && document\.activeElement === last/);
  });

  it('returns the focus to what opened it, remembered from before the dialog took it', () => {
    assert.match(ui, /if \(!event\.target\.closest\?\.\('\.modal-host'\)\) lastOutside = event\.target;/);
    assert.match(ui, /if \(lost && entry\.opener\?\.isConnected\) entry\.opener\.focus\(\);/);
  });
});

describe('a status message is announced', () => {
  it('shows toasts in a polite live region that exists before the first one', () => {
    assert.match(ui, /toastHost\.setAttribute\('role', 'status'\)/);
    assert.match(ui, /toastHost\.setAttribute\('aria-live', 'polite'\)/);
    assert.match(ui, /const start = \(\) => \{\n {4}ensureToastHost\(\);/);
  });

  it('interrupts for a refusal', () => {
    assert.match(ui, /if \(tone === 'err'\) el\.setAttribute\('role', 'alert'\);/);
  });
});

describe('the rest of what the audit found', () => {
  it('gives every screen its own title', () => {
    assert.match(app, /document\.title = `\$\{titled\?\.label \?\? humanise\(page\)\} — CONSTRUX`;/);
  });

  it('never jumps a heading level under the view’s h1 in a metric or KPI card', () => {
    assert.match(ui, /<div class="card\$\{raw\(attrs \? ' drillable' : ''\)\}"\$\{raw\(attrs\)\}>\n {4}<h2>\$\{label\}<\/h2>/);
    assert.match(charts, /<div class="card kpi">\n {4}<h2>\$\{label\}<\/h2>/);
    // And a card's h2 looks as its h3 did, so the outline changed and the page did not.
    assert.match(css, /\.card > h2, \.card > h3 \{/);
  });

  it('lets an event row shrink at 320px rather than push the page sideways', () => {
    assert.match(css, /\.ev \{ display: grid; grid-template-columns: 62px minmax\(0, 1fr\) auto;/);
  });

  it('keeps chart tools and a dialog’s close button at least 24px', () => {
    assert.match(css, /\.chart-tool \{[^}]*min-height: 24px;/);
    assert.match(css, /\.modal header button \{[^}]*flex: none;/);
  });

  it('stops every animation and transition for somebody who asked for reduced motion', () => {
    assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\n {2}\*, \*::before, \*::after \{\n {4}animation-duration: 0\.01ms !important;\n {4}animation-iteration-count: 1 !important;\n {4}transition-duration: 0\.01ms !important;/);
  });

  it('shows the focus on the calendar button inside a date field', () => {
    assert.match(css, /input::-webkit-calendar-picker-indicator:focus-visible \{ outline: 2px solid var\(--orange\)/);
  });
});
