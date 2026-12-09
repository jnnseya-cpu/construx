/**
 * The half of WCAG 2.2 AA an automated contrast check cannot see, checked in a
 * real browser on every screen every identity can open.
 *
 *   PORT=8123 DEMO_TENANCY_ENABLED=true AI_MODE=local npm start &
 *   npm install --no-save playwright-core
 *   node tools/a11y.mjs                 # ONLY=pm,qs to walk some identities
 *
 * What each check is, and the success criterion it stands for:
 *
 *   reflow       1.4.10  at 320 CSS px the page does not scroll sideways (a
 *                        table or a diagram may, inside its own scroller)
 *   names        4.1.2   every control has an accessible name
 *   focus        2.4.7   the keyboard focus is visible wherever it lands
 *   obscured     2.4.11  the focused control is not hidden behind something
 *   trap         2.1.2   Tab moves on; it never sticks
 *   order        2.4.3   Tab never jumps backwards up the page by more than a screen
 *   targets      2.5.8   controls are at least 24 by 24 CSS px
 *   status       4.1.3   a message the platform shows (a toast) is announced
 *   title        2.4.2   every screen has its own title
 *   headings     1.3.1   one h1, and no level skipped
 *   motion       2.3.3*  nothing animates when the person asked for reduced motion
 *   spacing      1.4.12  text survives the user's own line and letter spacing
 *   dialog       4.1.2 / 2.4.3 / 2.1.2  a command opens as a modal dialog, named,
 *                        with focus inside it, kept inside it, and returned to
 *                        the control that opened it when it closes
 *   sign-in      1.3.5 / 3.3.8  credential fields say what they are, and paste works
 *
 * (*2.3.3 is AAA; it is here because the platform already claims to honour the
 * setting, and a claim nobody checks drifts.)
 *
 * What it cannot check, said so it is not mistaken for coverage: how a screen
 * reader actually voices the page, and the judgement criteria — whether a label
 * is clear, whether an error suggestion helps. Those need a person with the
 * assistive technology.
 *
 * Exits non-zero on any finding.
 */
let chromium;
try {
  ({ chromium } = await import('playwright-core'));
} catch {
  process.stderr.write('This tool needs a browser driver, which is not a project dependency.\n  npm install --no-save playwright-core\n');
  process.exit(1);
}
import { existsSync, readFileSync } from 'node:fs';
import { log, signIn } from './walklib.mjs';

const BASE = process.env.WALK_BASE ?? 'http://localhost:8123';
const SETTLE_MS = Number(process.env.SETTLE_MS ?? 1800);
const preinstalled = process.env.CHROMIUM_PATH ?? '/opt/pw-browsers/chromium';
const browser = await chromium.launch({ ...(existsSync(preinstalled) ? { executablePath: preinstalled } : {}), args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });

/** Identities: from the demonstration picker, or a file of sessions (`SESSIONS=path`, {name: session}). */
const only = process.env.ONLY ? process.env.ONLY.split(',') : null;
let identities;
if (process.env.SESSIONS) {
  const sessions = JSON.parse(readFileSync(process.env.SESSIONS, 'utf8'));
  identities = Object.entries(sessions).map(([name, session]) => ({ name, session }));
} else {
  const picker = await browser.newPage();
  await picker.goto(`${BASE}/app`, { waitUntil: 'domcontentloaded' });
  await picker.waitForSelector('.identity', { timeout: 40000 });
  identities = (await picker.$$eval('.identity[data-email]', (rows) => [...new Set(rows.map((row) => row.dataset.email))])).map((email) => ({ name: email }));
  await picker.close();
}
identities = identities.filter((entry) => !only || only.some((part) => entry.name.includes(part)));

/** findings[check] = Map(detail -> Set(where)) */
const findings = {};
const finding = (check, detail, where) => {
  findings[check] ??= new Map();
  if (!findings[check].has(detail)) findings[check].set(detail, new Set());
  findings[check].get(detail).add(where);
};
const checked = { screens: 0, dialogs: 0 };

// ---------------------------------------------------------------- the checks, run in the page
const PAGE_CHECKS = () => {
  const out = [];
  const visible = (el) => {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none' && !el.closest('[hidden],[aria-hidden="true"]');
  };
  const describe = (el) => {
    const text = (el.getAttribute('aria-label') || el.textContent || el.getAttribute('title') || el.getAttribute('name') || '').replace(/\s+/g, ' ').trim().slice(0, 40);
    return `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}${el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.') : ''}${text ? ` “${text}”` : ''}`;
  };
  const nameOf = (el) => {
    if (el.getAttribute('aria-label')?.trim()) return true;
    const by = el.getAttribute('aria-labelledby');
    if (by && by.split(/\s+/).some((id) => document.getElementById(id)?.textContent.trim())) return true;
    if (el.getAttribute('title')?.trim()) return true;
    if (['INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName)) {
      if (el.type === 'hidden') return true;
      if (['submit', 'button', 'reset'].includes(el.type) && el.value) return true;
      if (el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"]`)?.textContent.trim()) return true;
      if (el.closest('label')?.textContent.trim()) return true;
      if (el.getAttribute('placeholder')?.trim()) return true;
      return false;
    }
    if (el.textContent.trim()) return true;
    return [...el.querySelectorAll('img[alt],svg title,[aria-label]')].some((child) => (child.getAttribute('alt') || child.getAttribute('aria-label') || child.textContent).trim());
  };
  const controls = [...document.querySelectorAll('button, a[href], input, select, textarea, [role="button"], [role="link"], [tabindex]:not([tabindex="-1"])')].filter(visible);
  for (const el of controls) {
    if (!nameOf(el)) out.push(['names', `no accessible name: ${describe(el)}`]);
    const rect = el.getBoundingClientRect();
    const inline = el.tagName === 'A' && getComputedStyle(el).display === 'inline';
    const isBox = ['checkbox', 'radio'].includes(el.type);
    if (!inline && !isBox && (rect.width < 24 || rect.height < 24)) out.push(['targets', `${Math.round(rect.width)}×${Math.round(rect.height)}: ${describe(el)}`]);
  }
  // Status messages: where toasts are shown must be a live region (or each toast a status/alert).
  const host = document.querySelector('.toast-host');
  if (!host) out.push(['status', 'no toast host on the page']);
  else if (!host.getAttribute('aria-live') && !['status', 'alert', 'log'].includes(host.getAttribute('role') ?? '')) out.push(['status', `the toast host ${describe(host)} is not a live region — a success or a refusal is shown and never announced`]);
  // Headings.
  const headings = [...document.querySelectorAll('h1,h2,h3,h4,h5,h6')].filter(visible);
  const levels = headings.map((h) => Number(h.tagName[1]));
  const ones = levels.filter((level) => level === 1).length;
  if (ones !== 1) out.push(['headings', `${ones} visible h1`]);
  for (let i = 1; i < levels.length; i += 1) if (levels[i] > levels[i - 1] + 1) { out.push(['headings', `h${levels[i - 1]} followed by h${levels[i]} “${headings[i].textContent.trim().slice(0, 40)}”`]); break; }
  if (!document.documentElement.lang) out.push(['headings', 'no lang on the document']);
  return { out, title: document.title };
};

const REFLOW_CHECK = () => {
  const width = document.documentElement.clientWidth;
  if (document.documentElement.scrollWidth <= width + 1) return [];
  // The widest things not inside their own horizontal scroller.
  const scroller = (el) => {
    for (let node = el.parentElement; node && node !== document.body; node = node.parentElement) {
      const overflow = getComputedStyle(node).overflowX;
      if ((overflow === 'auto' || overflow === 'scroll') && node.clientWidth <= width) return true;
    }
    return false;
  };
  const culprits = [...document.body.querySelectorAll('*')]
    .filter((el) => el.getBoundingClientRect().right > width + 1 && !scroller(el) && el.children.length === 0)
    .slice(0, 3)
    .map((el) => `${el.tagName.toLowerCase()}${el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/)[0] : ''} reaches ${Math.round(el.getBoundingClientRect().right)}px`);
  return [`the page is ${document.documentElement.scrollWidth}px wide at ${width}px${culprits.length ? ` — ${culprits.join('; ')}` : ''}`];
};

const MOTION_CHECK = () =>
  document
    .getAnimations()
    .filter((animation) => animation.playState === 'running' && Number(animation.effect?.getTiming?.().duration ?? 0) > 50)
    .slice(0, 3)
    .map((animation) => {
      const target = animation.effect?.target;
      return `${animation.animationName ?? animation.constructor.name} on ${target?.tagName?.toLowerCase() ?? '?'}${target?.className && typeof target.className === 'string' ? '.' + target.className.trim().split(/\s+/)[0] : ''}`;
    });

const SPACING_CHECK = () => {
  const style = document.createElement('style');
  style.textContent = '* { line-height: 1.5 !important; letter-spacing: 0.12em !important; word-spacing: 0.16em !important; } p { margin-bottom: 2em !important; }';
  document.head.append(style);
  const clipped = [...document.querySelectorAll('main *')]
    .filter((el) => {
      const s = getComputedStyle(el);
      if (!(s.overflow === 'hidden' || s.overflowX === 'hidden' || s.overflowY === 'hidden') || !el.textContent.trim()) return false;
      if (s.textOverflow === 'ellipsis' && el.title) return false;
      // Text for assistive technology only is clipped by design; nobody reads it on screen.
      if (el.closest('.sr-only')) return false;
      return el.scrollHeight > el.clientHeight + 2 || el.scrollWidth > el.clientWidth + 2;
    })
    .filter((el) => el.children.length === 0 || [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()))
    .slice(0, 3)
    .map((el) => `${el.tagName.toLowerCase()}.${(el.className || '').toString().trim().split(/\s+/)[0]} “${el.textContent.trim().slice(0, 30)}”`);
  style.remove();
  return clipped;
};

/** Tab through the page: visibility, obscured, trap, order. */
async function keyboard(page, where) {
  await page.evaluate(() => { document.activeElement?.blur(); window.scrollTo(0, 0); });
  let previous = null;
  let repeats = 0;
  let lastY = null;
  for (let i = 0; i < 40; i += 1) {
    await page.keyboard.press('Tab');
    const state = await page.evaluate(() => {
      const el = document.activeElement;
      if (!el || el === document.body) return null;
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      const segments = ['date', 'time', 'datetime-local', 'month', 'week'].includes(el.type);
      let ring = (style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0) || (style.boxShadow && style.boxShadow !== 'none');
      if (!ring) {
        // A field whose border changes colour on focus is showing it: compare
        // its border with the same kind of field at rest. (Not by blurring it:
        // that resets a date field's place among its parts.)
        const shown = (other) => other !== el && other.getClientRects().length > 0;
        const peer = [...document.querySelectorAll(el.tagName)].find((other) => shown(other) && other.type === el.type) ?? [...document.querySelectorAll('input, select, textarea')].find(shown);
        if (peer) ring = style.borderColor !== getComputedStyle(peer).borderColor;
        else if (!segments) {
          const focused = style.borderColor;
          el.blur();
          const resting = getComputedStyle(el).borderColor;
          el.focus({ focusVisible: true });
          ring = focused !== resting;
        }
        // The calendar button inside a date field draws its own ring, which
        // computed style on the field cannot see; read the rule instead.
        if (!ring && segments) ring = [...document.styleSheets].some((sheet) => { try { return [...sheet.cssRules].some((rule) => /calendar-picker-indicator:focus-visible/.test(rule.selectorText ?? '') && /outline/.test(rule.cssText)); } catch { return false; } });
      }
      const x = Math.min(Math.max(rect.left + rect.width / 2, 0), innerWidth - 1);
      const y = Math.min(Math.max(rect.top + rect.height / 2, 0), innerHeight - 1);
      const top = document.elementFromPoint(x, y);
      const covered = top && top !== el && !el.contains(top) && !top.contains(el);
      // Identity, not description: a list of buttons all reading "Open" is not
      // one button holding the focus.
      el.dataset.a11ySeq ||= String(++window.__a11ySeq || (window.__a11ySeq = 1));
      const id = `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}${el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/)[0] : ''} “${(el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 30)}”`;
      // A control in a region pinned to the viewport (the sidebar, the top bar)
      // has no position in the page's flow, so it is left out of the order check.
      let pinned = false;
      for (let node = el; node && node !== document.body; node = node.parentElement) {
        const position = getComputedStyle(node).position;
        if (position === 'fixed' || position === 'sticky') { pinned = true; break; }
      }
      return { id, seq: el.dataset.a11ySeq, segments, ring, covered: covered ? `${top.tagName.toLowerCase()}.${(top.className || '').toString().trim().split(/\s+/)[0]}` : null, docY: rect.top + scrollY, pinned, inDialog: !!el.closest('[role="dialog"]') };
    });
    // Focus on the body: Tab ran off the end of the page and will start again
    // from the top, which is the order and not a jump.
    if (!state) { lastY = null; continue; }
    if (!state.ring) finding('focus', `no visible focus indicator: ${state.id}`, where);
    if (state.covered) finding('obscured', `${state.id} is under ${state.covered} when focused`, where);
    // A date or time field takes a Tab per part (day, month, year) before it
    // lets go; that is the field, not a trap.
    if (state.seq === previous) {
      repeats += 1;
      if (repeats >= (state.segments ? 5 : 3)) { finding('trap', `focus stays on ${state.id}`, where); break; }
    } else repeats = 0;
    if (lastY !== null && !state.pinned && state.docY < lastY - 900 && !state.inDialog) finding('order', `Tab jumps up the page to ${state.id}`, where);
    previous = state.seq;
    lastY = state.pinned ? lastY : state.docY;
  }
}

/** One command dialog per identity: modal, named, focus in, kept in, returned. */
async function dialog(page, where) {
  const opener = await page.$('button[data-command]:not([disabled]), button[data-assist]:not([disabled])');
  if (!opener) return false;
  await opener.focus();
  await page.keyboard.press('Enter');
  const opened = await page.waitForSelector('[role="dialog"]', { timeout: 3000 }).catch(() => null);
  if (!opened) return false;
  checked.dialogs += 1;
  const shape = await page.evaluate(() => {
    const d = document.querySelector('[role="dialog"]');
    const by = d.getAttribute('aria-labelledby');
    return { modal: d.getAttribute('aria-modal') === 'true', named: !!(d.getAttribute('aria-label') || (by && document.getElementById(by)?.textContent.trim())), focusIn: d.contains(document.activeElement) };
  });
  if (!shape.modal) finding('dialog', 'the dialog does not say it is modal (aria-modal) — a screen reader can wander behind it', where);
  if (!shape.named) finding('dialog', 'the dialog has no accessible name', where);
  if (!shape.focusIn) finding('dialog', 'focus does not move into the dialog when it opens', where);
  for (let i = 0; i < 25; i += 1) {
    await page.keyboard.press('Tab');
    const inside = await page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]'));
    if (!inside) { finding('dialog', 'Tab leaves the open dialog for the page behind it', where); break; }
  }
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  const after = await page.evaluate(() => ({ open: !!document.querySelector('[role="dialog"]'), back: document.activeElement?.matches('button[data-command], button[data-assist]') ?? false }));
  if (after.open) finding('dialog', 'Escape does not close the dialog', where);
  else if (!after.back) finding('dialog', 'closing the dialog does not return focus to the control that opened it', where);
  return true;
}

// ---------------------------------------------------------------- the sign-in page, once
{
  const page = await browser.newPage();
  await page.goto(`${BASE}/app`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1500);
  const fields = await page.evaluate(() =>
    [...document.querySelectorAll('input[type="email"], input[type="password"], input[name*="code" i], input[autocomplete="one-time-code"], input[name="email"]')].map((input) => ({
      kind: input.type === 'password' ? 'password' : /code/i.test(input.name) || input.autocomplete === 'one-time-code' ? 'code' : 'email',
      autocomplete: input.getAttribute('autocomplete') ?? '',
      name: input.name || input.id,
    })),
  );
  const wanted = { email: /^(username|email)$/, password: /^(current-password|new-password)$/, code: /^one-time-code$/ };
  for (const field of fields) if (!wanted[field.kind].test(field.autocomplete)) finding('sign-in', `the ${field.kind} field “${field.name}” has autocomplete="${field.autocomplete}"`, 'sign-in');
  const pasteBlocked = await page.evaluate(() => [...document.querySelectorAll('input')].some((input) => input.onpaste || input.getAttribute('onpaste')));
  if (pasteBlocked) finding('sign-in', 'a field refuses paste, which defeats a password manager', 'sign-in');
  await page.close();
}

// ---------------------------------------------------------------- every identity, every screen
for (const identity of identities) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  if (identity.session) {
    await context.addInitScript((session) => {
      if (window.top !== window) return;
      localStorage.setItem('construx.session', JSON.stringify(session));
      sessionStorage.setItem('construx.activation.dismissed', '1');
    }, identity.session);
  }
  const page = await context.newPage();
  try {
    if (identity.session) {
      await page.goto(`${BASE}/app`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.sidebar', { timeout: 40000 });
      await page.waitForTimeout(1500);
    } else {
      await signIn(page, BASE, identity.name);
    }
    const screens = await page.$$eval('.sidebar button.nav-item[data-nav]', (buttons) => buttons.map((button) => button.dataset.nav));
    const titles = new Map();
    let dialogDone = false;
    for (const id of screens) {
      const where = `${identity.name} on ${id}`;
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.evaluate((navId) => document.querySelector(`[data-nav="${navId}"]`)?.click(), id);
      await page.waitForTimeout(SETTLE_MS);
      // Sent somewhere else (an account held to enrolment is shown Security
      // whatever it opens): that screen is checked where it is reached.
      if (!(await page.evaluate((navId) => location.pathname.endsWith(`/${navId}`), id))) { checked.redirected = (checked.redirected ?? 0) + 1; continue; }
      checked.screens += 1;
      const { out, title } = await page.evaluate(PAGE_CHECKS);
      for (const [check, detail] of out) finding(check, detail, where);
      if (titles.has(title)) finding('title', `“${title}” is also the title of ${titles.get(title)}`, where);
      else titles.set(title, id);
      for (const detail of await page.evaluate(SPACING_CHECK)) finding('spacing', `clipped under text spacing: ${detail}`, where);
      await keyboard(page, where);
      if (!dialogDone) dialogDone = await dialog(page, where);
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.waitForTimeout(200);
      for (const detail of await page.evaluate(MOTION_CHECK)) finding('motion', `animates under reduced motion: ${detail}`, where);
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await page.setViewportSize({ width: 320, height: 640 });
      await page.waitForTimeout(400);
      for (const detail of await page.evaluate(REFLOW_CHECK)) finding('reflow', detail, where);
    }
    log(`  ${identity.name}: ${screens.length} screens`);
  } catch (error) {
    finding('walk', `could not walk: ${String(error.message).split('\n')[0]}`, identity.name);
  }
  await context.close();
}
await browser.close();

log(`\n${checked.screens} screens, ${checked.dialogs} dialogs checked${checked.redirected ? ` (${checked.redirected} not reached: the identity was sent elsewhere)` : ''}\n`);
let total = 0;
for (const [check, details] of Object.entries(findings)) {
  log(`${check}: ${details.size}`);
  for (const [detail, where] of [...details].slice(0, 12)) log(`  ${detail}\n      ${[...where].slice(0, 3).join('; ')}${where.size > 3 ? ` and ${where.size - 3} more` : ''}`);
  total += details.size;
}
if (total === 0) {
  log('Nothing found. What this cannot judge — how a screen reader voices the page, and whether wording is clear — still needs a person.\n');
  process.exit(0);
}
log(`\n${total} distinct finding(s).\n`);
process.exit(1);
