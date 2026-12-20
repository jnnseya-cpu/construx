/**
 * The checks `tools/a11y.mjs` applies to a screen, in one place, so every tool
 * that audits a screen applies the same rules: `a11y.mjs` on every screen of
 * the demonstration, `fccgroupa11y.mjs` on the Financial Control group view
 * the demonstration cannot reach. What each check stands for is listed at the
 * top of `a11y.mjs`.
 */

/** findings[check] = Map(detail -> Set(where)). */
export function collector() {
  const findings = {};
  const finding = (check, detail, where) => {
    findings[check] ??= new Map();
    if (!findings[check].has(detail)) findings[check].set(detail, new Set());
    findings[check].get(detail).add(where);
  };
  return { findings, finding };
}

/** Print each check's findings, the way `a11y.mjs` always has. Returns how many distinct findings there were. */
export function printFindings(findings, log) {
  let total = 0;
  for (const [check, details] of Object.entries(findings)) {
    log(`${check}: ${details.size}`);
    for (const [detail, where] of [...details].slice(0, 12)) log(`  ${detail}\n      ${[...where].slice(0, 3).join('; ')}${where.size > 3 ? ` and ${where.size - 3} more` : ''}`);
    total += details.size;
  }
  return total;
}

export const PAGE_CHECKS = () => {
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

export const REFLOW_CHECK = () => {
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

export const MOTION_CHECK = () =>
  document
    .getAnimations()
    .filter((animation) => animation.playState === 'running' && Number(animation.effect?.getTiming?.().duration ?? 0) > 50)
    .slice(0, 3)
    .map((animation) => {
      const target = animation.effect?.target;
      return `${animation.animationName ?? animation.constructor.name} on ${target?.tagName?.toLowerCase() ?? '?'}${target?.className && typeof target.className === 'string' ? '.' + target.className.trim().split(/\s+/)[0] : ''}`;
    });

export const SPACING_CHECK = () => {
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
export async function keyboard(page, where, finding) {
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
/** The controls that open a command, wherever the platform draws them through `lib/command.js`'s bar. */
export const COMMAND_OPENERS = 'button[data-command], button[data-assist]';

export async function dialog(page, where, finding, checked, openers = COMMAND_OPENERS) {
  const opener = await page.$(openers.split(',').map((selector) => `${selector.trim()}:not([disabled])`).join(', '));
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
  const after = await page.evaluate((selectors) => ({ open: !!document.querySelector('[role="dialog"]'), back: document.activeElement?.matches(selectors) ?? false }), openers);
  if (after.open) finding('dialog', 'Escape does not close the dialog', where);
  else if (!after.back) finding('dialog', 'closing the dialog does not return focus to the control that opened it', where);
  return true;
}


/**
 * Every check on the screen the page is showing, in the order `a11y.mjs` runs
 * them: the page checks, the title (unique among `titles`, when given), text
 * spacing, the keyboard, one command dialog (when `tryDialog`, opened from the
 * first enabled control matching `openers`), reduced motion,
 * and reflow at 320 CSS px — which leaves the viewport at 320 wide. Returns
 * whether a dialog was checked.
 */
export async function auditView(page, where, finding, { checked, titles = null, id = where, tryDialog = false, openers = COMMAND_OPENERS } = {}) {
  checked.screens += 1;
  const { out, title } = await page.evaluate(PAGE_CHECKS);
  for (const [check, detail] of out) finding(check, detail, where);
  if (titles) {
    if (titles.has(title)) finding('title', `“${title}” is also the title of ${titles.get(title)}`, where);
    else titles.set(title, id);
  }
  for (const detail of await page.evaluate(SPACING_CHECK)) finding('spacing', `clipped under text spacing: ${detail}`, where);
  await keyboard(page, where, finding);
  const dialogDone = tryDialog ? await dialog(page, where, finding, checked, openers) : false;
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.waitForTimeout(200);
  for (const detail of await page.evaluate(MOTION_CHECK)) finding('motion', `animates under reduced motion: ${detail}`, where);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.setViewportSize({ width: 320, height: 640 });
  await page.waitForTimeout(400);
  for (const detail of await page.evaluate(REFLOW_CHECK)) finding('reflow', detail, where);
  return dialogDone;
}
