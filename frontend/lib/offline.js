import * as outbox from './outbox.js';

/**
 * Saying the device is offline, and what that means for the person holding it.
 *
 * The outbox and the sync protocol were already built: a record captured with
 * no signal is queued with the device's own timestamp and reconciled when the
 * handset comes back. What was missing is the half the operative can see.
 *
 * With no signal, the console failed to fetch and showed whatever error the
 * screen's own `catch` produced — usually an empty panel. Nothing said the
 * device was offline, nothing said capture still worked, and nothing said that
 * the three records already made were safe. A supervisor in a basement
 * therefore had every reason to believe the platform had lost them, and the
 * rational response to that belief is to write the day on paper.
 *
 * So: a bar that says the state, a count of what is waiting, and a sentence
 * about what still works. It is small on purpose. The mechanism underneath it
 * is real and finished; this is the part that tells somebody so.
 *
 * ---
 *
 * ## What it keeps, and what it never does
 *
 * `frontend/sw.js` states the rule that still holds: the service worker never
 * touches `/v1/`, because a response cached there is one identity's project
 * data outside the access control, on a device routinely handed to the next
 * operative.
 *
 * Reading without signal is built on the other side of that line. The
 * platform marks a read keepable (`x-device-keep`) only from what was
 * authorised to produce it — site areas only, nothing commercial or legal, no
 * money (`backend/src/identity/disclosure.ts`) — and the shell keeps it in the
 * outbox's store, for the person who read it, for the hours the platform gave,
 * and forgets it whenever the session ends. A screen drawn from it says so,
 * with the time it was read. **Capture and site screens work offline;
 * commercial screens and every change do not.**
 *
 * ## Mounted once, outside the redraw
 *
 * `draw()` replaces the shell's contents on every navigation. A bar rendered
 * inside it would disappear and reappear on each page change, which on a
 * flapping connection is a flashing element rather than a status. It is
 * appended to `document.body` once and updated in place.
 */

const BAR_ID = 'offline-bar';

/**
 * Whether this session has actually been out of signal.
 *
 * So "back in signal" is said only to somebody who lost it. A handset that
 * queued a record while online never went offline, and greeting them with a
 * recovery they did not have is the kind of small untruth that makes the next
 * sentence less believed.
 */
let wasOffline = false;

/** How many operations and files this device is still holding. */
async function waiting() {
  const [operations, files, commands] = await Promise.all([
    outbox.pending().catch(() => []),
    outbox.pendingFiles().catch(() => []),
    outbox.pendingCommands().catch(() => []),
  ]);
  return { operations: operations.length + commands.filter((command) => command.status === 'WAITING').length, files: files.length };
}

/** The sentence, given the connection state and what is queued. */
function sentence(online, held) {
  const parts = [];
  if (held.operations > 0) {
    parts.push(`${held.operations} record${held.operations === 1 ? '' : 's'} waiting on this device`);
  }
  if (held.files > 0) {
    parts.push(`${held.files} file${held.files === 1 ? '' : 's'} waiting to upload`);
  }

  if (!online) {
    const held_ = parts.length > 0 ? `${parts.join(' · ')}. ` : '';
    return (
      `${held_}You can still record work, observations and progress — each one is kept with the time you pressed ` +
      'the button and filed when this device is back in signal. Screens opened here in the last few hours show what ' +
      'was last read; commercial screens, and every change, need a connection.'
    );
  }

  // Online with a queue is the interesting case: the flush is either running or
  // has failed, and either way the operative should not be told "synced".
  return parts.length > 0
    ? `${parts.join(' · ')}. Filing now — nothing is lost if this device goes offline again before it finishes.`
    : '';
}

/** Draw the bar, or hide it when there is nothing to say. */
async function paint() {
  const bar = document.getElementById(BAR_ID);
  if (!bar) return;

  const online = navigator.onLine;
  const held = await waiting();
  const text = sentence(online, held);

  // Online and nothing queued is the ordinary state and gets no bar. A
  // permanent "you are online" strip is a strip that stops being read, and then
  // the one that matters is not read either.
  if (online && text === '') {
    bar.hidden = true;
    bar.textContent = '';
    return;
  }

  bar.hidden = false;
  bar.className = `offline-bar ${online ? 'is-sending' : 'is-offline'}`;
  bar.textContent = '';

  const strong = document.createElement('b');
  // "Back in signal" only when it was out of it. A handset that queued a record
  // while online never lost signal, and telling somebody it came back is the
  // kind of small untruth that makes the next sentence less believed.
  strong.textContent = online ? (wasOffline ? 'Back in signal.' : 'Not yet filed.') : 'This device is offline.';
  wasOffline = !online;
  bar.append(strong, ` ${text}`);
}

/**
 * Put the bar up and keep it current.
 *
 * Idempotent: called from the shell, which may run more than once in a session.
 *
 * `construx:outbox` is dispatched by `outbox.js` itself, at the five places the
 * store changes, so the count moves when the queue does rather than on a timer
 * and no caller can forget to say so. There is no polling here on purpose — a
 * timer that wakes a handset every few seconds to count an IndexedDB store is a
 * battery cost on exactly the device that can least afford one.
 */
export function mountOfflineBar() {
  if (document.getElementById(BAR_ID)) {
    void paint();
    return;
  }

  const bar = document.createElement('div');
  bar.id = BAR_ID;
  bar.className = 'offline-bar';
  bar.hidden = true;
  // Announced when it changes rather than read on every repaint: `polite` so it
  // waits for a pause, because a screen-reader user mid-sentence does not need
  // to be interrupted to be told the signal dropped.
  bar.setAttribute('role', 'status');
  bar.setAttribute('aria-live', 'polite');
  document.body.prepend(bar);

  window.addEventListener('online', () => void paint());
  window.addEventListener('offline', () => void paint());
  document.addEventListener('construx:outbox', () => void paint());

  void paint();
}
