import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

/**
 * The checks `tools/screenreader.mjs` applies to what a screen reader says on a
 * screen, in one place, so every tool that voices a screen judges it by the
 * same rules: `screenreader.mjs` on every screen of the demonstration,
 * `fccgroupa11y.mjs` on the Financial Control group view the demonstration
 * cannot reach. What each check stands for is listed at the top of
 * `screenreader.mjs`.
 */

/** The virtual screen reader's own self-contained browser build, or null when it is not installed. */
export function readerBundle() {
  try {
    const require = createRequire(import.meta.url);
    return readFileSync(require.resolve('@guidepup/virtual-screen-reader/browser.js'), 'utf8');
  } catch {
    return null;
  }
}

/** Serve the reader into every page of a browser context, at `${base}/__screenreader.js`. The context needs `serviceWorkers: 'block'`. */
export async function serveReader(context, base, bundle) {
  await context.route(`${base}/__screenreader.js`, (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: bundle }));
}

// The command catalogue is the longest screen there is: every command, its method and its body.
export const MAX_STEPS = 60000;

/** Read the whole document, top to bottom, as a screen reader in reading mode does. */
export const LISTEN = async (maxSteps) => {
  const { virtual } = await import('/__screenreader.js');
  await virtual.start({ container: document.body });
  let steps = 0;
  while ((await virtual.lastSpokenPhrase()) !== 'end of document' && steps < maxSteps) {
    await virtual.next();
    steps += 1;
  }
  const spoken = await virtual.spokenPhraseLog();
  await virtual.stop();
  return { spoken, finished: steps < maxSteps };
};

const CONTROLS = 'button|link|textbox|searchbox|combobox|checkbox|radio|switch|slider|spinbutton|tab|menuitem|option|listbox|img|image';
const STATES =
  '(not )?(checked|selected|expanded|pressed|disabled|required|invalid|busy|readonly)|current [a-z]+|has popup [a-z]+|position \\d+|set size \\d+|\\d+ items?|orientation [a-z]+|(max|min|current) value [\\d.]+';
const bareControl = new RegExp(`^(${CONTROLS})(, (${STATES}))*$`);
const SEPARATORS = new Set(['›', '»', '•', '·', '|', '/', '→']);

export function judge(spoken, where, finding) {
  if (spoken.length < 12) finding('silent', `only ${spoken.length} things said`, where);
  if (!spoken.includes('main')) finding('landmarks', 'no main region to jump to', where);
  if (!spoken.some((phrase) => phrase.startsWith('navigation'))) finding('landmarks', 'no navigation region to jump to', where);
  const h1 = spoken.filter((phrase) => /^heading, .*, level 1$/.test(phrase));
  if (h1.length !== 1) finding('heading', `${h1.length} level-one headings`, where);
  spoken.forEach((phrase, index) => {
    if (bareControl.test(phrase)) finding('unnamed', `“${phrase}” with no name`, where);
    else if (phrase === 'table') finding('table', 'a table voiced with no name', where);
    else if (phrase === 'figure') finding('figure', 'a figure voiced with no name', where);
    else if (phrase === 'columnheader' || phrase === 'rowheader') finding('header', `an empty ${phrase}`, where);
    else if (phrase.startsWith('end, ')) {
      // The virtual reader reports the name as it leaves the element. Whether a
      // person heard the words is whether they were also said as text inside it.
      const label = phrase.slice(5);
      const inside = spoken.slice(Math.max(0, index - 12), index);
      if (!inside.some((said) => said.includes(label))) finding('unspoken', `“${label.slice(0, 90)}” is a name on something with no role`, where);
    } else if (SEPARATORS.has(phrase.trim())) finding('glyph', `“${phrase}” spoken on its own`, where);
  });
}


/** Print each check's findings, the way `screenreader.mjs` always has. Returns how many distinct findings there were. */
export function printFindings(findings, log) {
  let total = 0;
  for (const [check, details] of Object.entries(findings)) {
    log(`${check} (${details.size})`);
    for (const [detail, where] of [...details].slice(0, 12)) log(`  ${detail}\n      ${[...where].slice(0, 3).join('; ')}${where.size > 3 ? ` and ${where.size - 3} more` : ''}`);
    total += details.size;
  }
  return total;
}

/** A toast the platform raises on the page is spoken to the listener, not merely shown. */
export async function announceCheck(page, finding, where) {
  const heard = await page.evaluate(async () => {
    const { virtual } = await import('/__screenreader.js');
    await virtual.start({ container: document.body });
    const { toast } = await import('/lib/ui.js');
    toast('Screen reader check', 'This message is spoken when it appears.');
    await new Promise((resolve) => setTimeout(resolve, 600));
    const spoken = await virtual.spokenPhraseLog();
    await virtual.stop();
    return spoken;
  });
  if (!heard.some((phrase) => phrase.includes('This message is spoken when it appears'))) {
    finding('announce', 'a toast was shown and never spoken', where);
  }
}
