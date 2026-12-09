import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { timingSafeEqual } from 'node:crypto';
import { config } from '../config.ts';
import type { Platform } from '../platform.ts';

/**
 * Two servers taking writes: a follower forwards every command to the primary.
 *
 * The record is a hash chain, and a hash chain has one head: two processes
 * extending it at once fork it, which is what the database's chain trigger
 * exists to refuse. So "two servers writing" is not two writers of the chain —
 * it is two servers either of which a person can send a command to. A follower
 * already answered every read from its replica of the database and refused
 * every command (503 `LEDGER_FOLLOWER`); with `LEDGER_PRIMARY_URL` and
 * `LEDGER_FORWARD_SECRET` set it hands the command to the primary instead, as
 * it arrived — method, path, headers, the body streamed unread — and hands the
 * primary's answer back.
 *
 * **Read your own writes.** The primary, seeing a forwarded command (the
 * shared secret, compared in constant time), puts what it wrote into the
 * database before answering and says how long its record now is
 * (`x-ledger-position`). The follower polls the database at once and does not
 * answer until its own replica is that long, so the next read through the same
 * server sees the write. Bounded (`LEDGER_FORWARD_CATCHUP_MS`): past it the
 * answer goes back anyway, marked `x-ledger-caught-up: false`, rather than
 * holding a person's command hostage to replication lag.
 *
 * The caller's address travels as `x-forwarded-for`, appended; the primary
 * believes it only where the follower's address is in its
 * `TRUSTED_PROXY_CIDRS`, as it believes the edge proxy.
 */

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'te', 'trailer', 'upgrade', 'host']);
const FORWARDED = 'x-construx-forwarded';

/** Whether this process forwards commands rather than refusing them. */
export function forwardsCommands(): boolean {
  return config.ledger.primaryUrl !== '' && config.ledger.forwardSecret !== '';
}

/** Whether a request arrived from a follower that holds the shared secret. */
export function forwardedByFollower(req: IncomingMessage): boolean {
  const presented = req.headers[FORWARDED];
  const secret = config.ledger.forwardSecret;
  if (typeof presented !== 'string' || secret === '') return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * On the primary, after a forwarded command: the record shipped to the
 * database, and its length said, so the follower knows what to wait for.
 */
export async function settleForwarded(platform: Platform, res: ServerResponse): Promise<void> {
  const store = platform.ledgerStore;
  if (store && store.mode === 'primary') await store.flush(config.ledger.forwardCatchUpMs);
  res.setHeader('x-ledger-position', String(platform.ledger.size));
}

/** Wait until this follower's replica is at least `position` events long, polling the database as it goes. */
async function catchUp(platform: Platform, position: number): Promise<boolean> {
  const deadline = Date.now() + config.ledger.forwardCatchUpMs;
  while (platform.ledger.size < position) {
    if (Date.now() >= deadline) return false;
    await platform.followerPoll?.();
    if (platform.ledger.size >= position) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return true;
}

/** Hand a command to the primary and its answer back. Resolves when the answer has been sent. */
export function forwardToPrimary(platform: Platform, req: IncomingMessage, res: ServerResponse, correlationId: string): Promise<void> {
  const target = new URL(req.url ?? '/', config.ledger.primaryUrl);
  const headers: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || HOP_BY_HOP.has(name) || name === FORWARDED) continue;
    headers[name] = value;
  }
  const client = req.socket.remoteAddress ?? '';
  const prior = typeof req.headers['x-forwarded-for'] === 'string' ? req.headers['x-forwarded-for'] : '';
  headers['x-forwarded-for'] = prior ? `${prior}, ${client}` : client;
  if (req.headers.host) headers['x-forwarded-host'] = req.headers.host;
  headers['x-correlation-id'] = correlationId;
  headers[FORWARDED] = config.ledger.forwardSecret;
  // The body is streamed through unread, so its framing is the original's.
  if (req.headers['content-length'] !== undefined) headers['content-length'] = req.headers['content-length'];
  else if (req.headers['transfer-encoding'] !== undefined) headers['transfer-encoding'] = req.headers['transfer-encoding'];

  return new Promise((resolve) => {
    const send = target.protocol === 'https:' ? httpsRequest : httpRequest;
    const upstream = send(target, { method: req.method, headers, timeout: config.ledger.forwardTimeoutMs });
    const refuse = (status: number, title: string, detail: string) => {
      if (!res.headersSent) {
        res.writeHead(status, { 'Content-Type': 'application/problem+json', 'x-correlation-id': correlationId });
        res.end(JSON.stringify({ type: 'about:blank', title, status, detail, correlationId }));
      } else {
        res.destroy();
      }
      resolve();
    };
    upstream.on('timeout', () => upstream.destroy(new Error('the primary did not answer in time')));
    upstream.on('error', (error) =>
      refuse(
        502,
        'LEDGER_PRIMARY_UNREACHABLE',
        `This server forwards commands to the primary, and the primary could not be reached (${error.message}). ` +
          'Nothing was recorded by this server; whether the primary recorded it is unknown, so retry under the same Idempotency-Key.',
      ),
    );
    upstream.on('response', (answer) => {
      void (async () => {
        const position = Number(answer.headers['x-ledger-position']);
        const caughtUp = Number.isSafeInteger(position) && position > 0 ? await catchUp(platform, position) : true;
        const out: Record<string, string | string[]> = {};
        for (const [name, value] of Object.entries(answer.headers)) {
          if (value === undefined || HOP_BY_HOP.has(name) || name === 'x-ledger-position') continue;
          out[name] = value;
        }
        out['x-ledger-forwarded'] = 'primary';
        out['x-ledger-caught-up'] = caughtUp ? 'true' : 'false';
        res.writeHead(answer.statusCode ?? 502, out);
        answer.pipe(res);
        answer.on('end', () => resolve());
        answer.on('error', () => {
          res.destroy();
          resolve();
        });
      })();
    });
    req.pipe(upstream);
  });
}
