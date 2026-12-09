import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { createGateway } from '../src/api/gateway.ts';
import { config } from '../src/config.ts';
import { suppressedAddresses } from '../src/messaging/audience.ts';
import { NotADeliveryReport, parseDeliveryReport } from '../src/messaging/dsn.ts';
import { deliveriesFor, issueNewsletter } from '../src/messaging/newsletter.ts';
import { Platform } from '../src/platform.ts';
import { seedDemoProject } from '../src/seed.ts';

/**
 * A bounce from the relay, end to end: the delivery status report a mail server
 * sends back (RFC 3464) posted raw and signed, read for its machine fields, and
 * recorded against the exact delivery its returned Message-ID names.
 */

const SECRET = 'bounce-relay-test-secret-0123456789abcdef';
const newsletterConfig = config.newsletter as { bounceSecret: string };
let platform: Platform;
let server: Server;
let base: string;
let campaignId = '';
let deliveries: Array<{ id: string; email: string; userId: string }> = [];

function report(input: { recipients: Array<{ email: string; action: string; status: string; diagnostic?: string }>; messageId?: string }): string {
  const boundary = 'dsn-boundary-42';
  const blocks = input.recipients
    .map((r) => [`Final-Recipient: rfc822; ${r.email}`, `Action: ${r.action}`, `Status: ${r.status}`, ...(r.diagnostic ? [`Diagnostic-Code: smtp; ${r.diagnostic}`] : [])].join('\r\n'))
    .join('\r\n\r\n');
  return [
    'From: MAILER-DAEMON@relay.example',
    'Subject: Undelivered Mail Returned to Sender',
    `Content-Type: multipart/report; report-type=delivery-status;\r\n\tboundary="${boundary}"`,
    'MIME-Version: 1.0',
    '',
    `--${boundary}`,
    'Content-Type: text/plain',
    '',
    'This is the mail system at host relay.example. I am sorry to have to inform you...',
    '',
    `--${boundary}`,
    'Content-Type: message/delivery-status',
    '',
    'Reporting-MTA: dns; relay.example',
    'Arrival-Date: Tue, 8 Dec 2026 09:00:01 +0000',
    '',
    blocks,
    '',
    `--${boundary}`,
    'Content-Type: text/rfc822-headers',
    '',
    ...(input.messageId ? [`Message-ID: <${input.messageId}@construxvg.com>`] : []),
    'Subject: This week on CONSTRUX',
    '',
    `--${boundary}--`,
    '',
  ].join('\r\n');
}

function sign(body: string, at = Math.floor(Date.now() / 1000), secret = SECRET) {
  return `t=${at},v1=${createHmac('sha256', secret).update(`${at}.${body}`).digest('hex')}`;
}

async function post(body: string, signature?: string) {
  const response = await fetch(`${base}/v1/newsletter/bounces/inbound`, {
    method: 'POST',
    headers: { 'Content-Type': 'message/rfc822', ...(signature ? { 'x-construx-bounce-signature': signature } : {}) },
    body,
  });
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

before(async () => {
  newsletterConfig.bounceSecret = SECRET;
  platform = new Platform();
  const seed = await seedDemoProject(platform);
  const accepting = { send: async () => ({ accepted: true as const, response: '250 2.0.0 Ok: queued' }) };
  const issued = await issueNewsletter(platform, { issuedBy: seed.users.admin!.id, week: '2031-W30', transport: accepting });
  campaignId = issued.campaign.id;
  deliveries = issued.deliveries.map((delivery) => ({ id: delivery.id, email: delivery.email, userId: delivery.userId }));
  assert.ok(deliveries.length >= 3);
  server = createGateway(platform);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(() => {
  newsletterConfig.bounceSecret = '';
  server.close();
});

describe('reading a delivery status report', () => {
  it('reads each recipient’s action, status and diagnostic, and the original Message-ID', () => {
    const parsed = parseDeliveryReport(report({
      messageId: '01JABCDEF',
      recipients: [
        { email: 'Gone@Example.com', action: 'failed', status: '5.1.1', diagnostic: '550 5.1.1 User unknown' },
        { email: 'full@example.com', action: 'failed', status: '4.2.2', diagnostic: '452 4.2.2 Mailbox full' },
        { email: 'slow@example.com', action: 'delayed', status: '4.4.7' },
      ],
    }));
    assert.equal(parsed.messageId, '01JABCDEF');
    assert.deepEqual(parsed.failed.map((r) => [r.email, r.kind, r.status, r.diagnostic]), [
      ['gone@example.com', 'PERMANENT', '5.1.1', '550 5.1.1 User unknown'],
      ['full@example.com', 'TRANSIENT', '4.2.2', '452 4.2.2 Mailbox full'],
    ]);
    assert.deepEqual(parsed.notFailed, [{ email: 'slow@example.com', action: 'delayed' }], 'a delay is not a bounce');
  });

  it('refuses what is not a delivery status report — an out-of-office is not a bounce', () => {
    assert.throws(() => parseDeliveryReport('From: someone@example.com\r\nSubject: Out of office\r\nContent-Type: text/plain\r\n\r\nI am away; your message was undeliverable to my attention.'), NotADeliveryReport);
  });
});

describe('the relay’s bounce intake', () => {
  it('refuses an unsigned, a wrongly signed and a stale report, and records nothing', async () => {
    const body = report({ messageId: deliveries[0]!.id, recipients: [{ email: deliveries[0]!.email, action: 'failed', status: '5.1.1', diagnostic: '550 5.1.1 User unknown' }] });
    assert.equal((await post(body)).status, 401);
    assert.equal((await post(body, sign(body, undefined, 'not-the-secret'))).status, 401);
    assert.equal((await post(body, sign(body, Math.floor(Date.now() / 1000) - 3600))).status, 401, 'a captured report cannot be replayed an hour later');
    assert.equal((await post(body.replace('User unknown', 'User known'), sign(body))).status, 401, 'the body is what is signed');
    assert.ok(deliveriesFor(platform, campaignId).every((delivery) => delivery.status === 'SENT'));
  });

  it('records a permanent bounce against the delivery the Message-ID names, and suppresses the address', async () => {
    const target = deliveries[0]!;
    const body = report({ messageId: target.id, recipients: [{ email: target.email.toUpperCase(), action: 'failed', status: '5.1.1', diagnostic: '550 5.1.1 Recipient address rejected: User unknown' }] });
    const answer = await post(body, sign(body));
    assert.equal(answer.status, 201);
    assert.equal(answer.body.messageId, target.id);
    assert.deepEqual(answer.body.outcomes.map((o: any) => [o.outcome, o.kind, o.suppressed]), [['RECORDED', 'PERMANENT', true]]);
    const onRecord = deliveriesFor(platform, campaignId).find((delivery) => delivery.id === target.id)!;
    assert.equal(onRecord.status, 'FAILED');
    assert.equal(onRecord.bounce?.reportedBy, 'the mail relay');
    assert.match(onRecord.bounce!.diagnostic, /^5\.1\.1 550 5\.1\.1 Recipient address rejected/);
    assert.equal(suppressedAddresses(platform).get(target.email.toLowerCase())?.status, 'ACTIVE');
    const event = platform.ledger.events().find((entry) => entry.eventType === 'NEWSLETTER_DELIVERY_BOUNCED' && entry.entity.refId === target.id)!;
    assert.deepEqual(event.actor, { refType: 'System', refId: 'system:bounce-relay' }, 'the relay’s act, not a person’s');

    // The relay retrying the same report is answered, not failed.
    const again = await post(body, sign(body));
    assert.equal(again.status, 201);
    assert.equal(again.body.outcomes[0].outcome, 'ALREADY_RECORDED');
  });

  it('records a transient failure without suppressing, ignores a delay, and answers an address it never mailed', async () => {
    const target = deliveries[1]!;
    const body = report({
      recipients: [
        { email: target.email, action: 'failed', status: '4.2.2', diagnostic: '452 4.2.2 Mailbox full' },
        { email: deliveries[2]!.email, action: 'delayed', status: '4.4.7' },
        { email: 'stranger@nowhere.example', action: 'failed', status: '5.1.1' },
      ],
    });
    const answer = await post(body, sign(body));
    assert.equal(answer.status, 201);
    assert.deepEqual(answer.body.outcomes.map((o: any) => [o.email, o.outcome]), [[target.email.toLowerCase(), 'RECORDED'], ['stranger@nowhere.example', 'NOT_OURS']]);
    assert.deepEqual(answer.body.ignored, [{ email: deliveries[2]!.email.toLowerCase(), action: 'delayed' }]);
    assert.equal(suppressedAddresses(platform).has(target.email.toLowerCase()), false, 'a full mailbox is tried again next issue');
    assert.equal(deliveriesFor(platform, campaignId).find((delivery) => delivery.id === deliveries[2]!.id)!.status, 'SENT', 'a delayed message is still being tried');
  });

  it('refuses a signed message that is not a delivery report, and refuses everything with no secret set', async () => {
    const reply = 'From: person@example.com\r\nContent-Type: text/plain\r\n\r\nThanks for the newsletter!';
    assert.equal((await post(reply, sign(reply))).status, 422);
    newsletterConfig.bounceSecret = '';
    try {
      const body = report({ recipients: [{ email: deliveries[2]!.email, action: 'failed', status: '5.1.1' }] });
      assert.equal((await post(body, sign(body))).status, 503);
    } finally {
      newsletterConfig.bounceSecret = SECRET;
    }
  });
});
