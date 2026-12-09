/**
 * Reading a bounce: the delivery status notification a mail server sends back
 * when a message it accepted could not be delivered (RFC 3464, carried as
 * `multipart/report; report-type=delivery-status`, RFC 6522).
 *
 * The relay's `250` is only the relay taking the message; the bounce is what a
 * later server says about it. A relay or a mailbox pipe posts the raw bounce
 * here, and this reads three things from it, all machine-readable fields the
 * standard fixes rather than prose a server chose to write:
 *
 * - per recipient, the `Final-Recipient`, the `Action` and the `Status` code —
 *   `failed` with a 5.x.x status is permanent, with a 4.x.x status transient;
 *   `delayed`, `delivered`, `relayed` and `expanded` are not bounces and are
 *   ignored, because a delay warning is the message still being tried;
 * - the `Diagnostic-Code`, kept verbatim as the reason;
 * - the original message's `Message-ID`, from the returned headers, which is
 *   the delivery's own id — so the bounce lands on the exact message, not on
 *   whatever was last sent to the address.
 *
 * A message that is not a delivery status report — an auto-reply, an
 * out-of-office, a person writing back — is refused rather than guessed at.
 * Reading free-text bounces is how a sender suppresses a live address because
 * somebody's holiday reply said "undeliverable" in passing.
 */

export type BounceRecipient = {
  email: string;
  action: string;
  status: string;
  kind: 'PERMANENT' | 'TRANSIENT';
  diagnostic: string;
};

export type ParsedBounce = {
  /** The original message's id, without angle brackets or domain, where it came back. */
  messageId?: string;
  /** Recipients the report says failed. Empty when it reports only delays or successes. */
  failed: BounceRecipient[];
  /** Recipients the report names that did not fail, by action — for the answer, not the record. */
  notFailed: Array<{ email: string; action: string }>;
};

export class NotADeliveryReport extends Error {}

type Part = { headers: Map<string, string>; body: string };

/** Headers, unfolded and keyed by lower-case name, and the body after the blank line. */
function splitPart(text: string): Part {
  const normalised = text.replace(/\r\n/g, '\n');
  const at = normalised.indexOf('\n\n');
  const head = at === -1 ? normalised : normalised.slice(0, at);
  const body = at === -1 ? '' : normalised.slice(at + 2);
  return { headers: fields(head), body };
}

/** A block of `Name: value` fields, continuation lines folded in (RFC 5322 §2.2.3). */
function fields(block: string): Map<string, string> {
  const result = new Map<string, string>();
  let last: string | undefined;
  for (const line of block.split('\n')) {
    if (/^[ \t]/.test(line) && last) {
      result.set(last, `${result.get(last)} ${line.trim()}`);
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    last = line.slice(0, colon).trim().toLowerCase();
    // The first occurrence wins: a header repeated by a hostile body further
    // down a part must not overwrite the one the server wrote.
    if (!result.has(last)) result.set(last, line.slice(colon + 1).trim());
  }
  return result;
}

function parameter(value: string | undefined, name: string): string | undefined {
  if (!value) return undefined;
  const match = new RegExp(`(?:^|;)\\s*${name}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, 'i').exec(value);
  return match ? (match[1] ?? match[2]) : undefined;
}

function decoded(part: Part): string {
  const encoding = (part.headers.get('content-transfer-encoding') ?? '').toLowerCase();
  if (encoding === 'base64') return Buffer.from(part.body.replace(/\s+/g, ''), 'base64').toString('utf8');
  if (encoding === 'quoted-printable') {
    return part.body.replace(/=\n/g, '').replace(/=([0-9A-F]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  }
  return part.body;
}

function parts(part: Part): Part[] {
  const boundary = parameter(part.headers.get('content-type'), 'boundary');
  if (!boundary) return [];
  const marker = `--${boundary}`;
  const body = part.body.replace(/\r\n/g, '\n');
  const pieces = body.split(marker).slice(1);
  const result: Part[] = [];
  for (const piece of pieces) {
    if (piece.startsWith('--')) break;
    result.push(splitPart(piece.replace(/^\n/, '')));
  }
  return result;
}

/** The address in a `Final-Recipient` (or `Original-Recipient`) field: `rfc822; someone@example.com`. */
function address(value: string | undefined): string {
  if (!value) return '';
  const after = value.includes(';') ? value.slice(value.indexOf(';') + 1) : value;
  return after.trim().replace(/^<|>$/g, '').toLowerCase();
}

export function parseDeliveryReport(raw: string): ParsedBounce {
  const top = splitPart(raw);
  const type = (top.headers.get('content-type') ?? '').toLowerCase();
  if (!type.startsWith('multipart/report') || (parameter(type, 'report-type') ?? '').toLowerCase() !== 'delivery-status') {
    throw new NotADeliveryReport('This is not a delivery status report (multipart/report; report-type=delivery-status), so it is not read as a bounce.');
  }
  const children = parts(top);
  const status = children.find((child) => (child.headers.get('content-type') ?? '').toLowerCase().startsWith('message/delivery-status'));
  if (!status) throw new NotADeliveryReport('The report carries no message/delivery-status part.');

  // Per-message fields, then one block per recipient, separated by blank lines.
  const blocks = decoded(status)
    .replace(/\r\n/g, '\n')
    .split(/\n\s*\n/)
    .map((block) => fields(block))
    .filter((block) => block.size > 0);
  const failed: BounceRecipient[] = [];
  const notFailed: Array<{ email: string; action: string }> = [];
  for (const block of blocks) {
    const email = address(block.get('final-recipient') ?? block.get('original-recipient'));
    const action = (block.get('action') ?? '').toLowerCase();
    if (!email || !action) continue;
    const code = (block.get('status') ?? '').trim();
    if (action !== 'failed') {
      notFailed.push({ email, action });
      continue;
    }
    // Class 5 is a permanent failure and class 4 a persistent transient one
    // (RFC 3463 §3.1). A failed action with neither is read as transient: the
    // address is not suppressed on a report that does not say it is gone.
    const kind = code.startsWith('5.') ? 'PERMANENT' : 'TRANSIENT';
    const diagnostic = (block.get('diagnostic-code') ?? '').replace(/^smtp;\s*/i, '').trim() || `Status ${code || 'not given'}`;
    failed.push({ email, action, status: code, kind, diagnostic });
  }

  // The original message's headers, returned as text/rfc822-headers or a whole
  // message/rfc822; its Message-ID is the delivery's id.
  const original = children.find((child) => /^(text\/rfc822-headers|message\/rfc822)/i.test(child.headers.get('content-type') ?? ''));
  const idHeader = original ? fields(decoded(original).replace(/\r\n/g, '\n').split(/\n\s*\n/)[0] ?? '').get('message-id') : undefined;
  const messageId = idHeader?.replace(/^<|>$/g, '').split('@')[0]?.trim() || undefined;

  return { ...(messageId ? { messageId } : {}), failed, notFailed };
}
