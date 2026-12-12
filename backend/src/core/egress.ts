import { lookup, type LookupAddress } from 'node:dns';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';

/**
 * Requests to addresses a customer chose — a webhook endpoint, an identity
 * provider's discovery document and token endpoint.
 *
 * Each of those is a server-side request forgery primitive unless the address
 * actually connected to is checked, and the earlier checks were on the
 * hostname string: `https://[::1]` passed because the parsed hostname keeps its
 * brackets, as did `0.0.0.0`, the IPv6 private and link-local ranges, carrier
 * NAT, cloud metadata over IPv6, and any DNS name pointing at a private
 * address. `fetch` also followed redirects, so an outside endpoint answering
 * 307 had the platform POST to an internal one.
 *
 * Here the address is checked at connect time, through the socket's own
 * lookup, so the name is resolved once and the address checked is the address
 * used — a name that changes its answer between a check and a connection gets
 * nowhere. No redirect is followed: a 3xx is an answer, not an instruction.
 */

const PRIVATE = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  PRIVATE.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::', 128],
  ['::1', 128],
  // IPv4-mapped addresses are checked against the IPv4 list above by the
  // block list itself; NAT64 forms carry an IPv4 address it does not see.
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const) {
  PRIVATE.addSubnet(network, prefix, 'ipv6');
}

/** Whether an IP address is on the public internet: not loopback, private, link-local, reserved or multicast. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  return !PRIVATE.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

export class EgressError extends Error {
  readonly code = 'EGRESS_REFUSED';
}

export type EgressResponse = { status: number; headers: IncomingHttpHeaders; body: Buffer };

export type EgressOptions = {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  timeoutMs?: number;
  /** The most of the response body kept; past it the request is abandoned. */
  maxBytes?: number;
  /**
   * Allow this machine's own loopback, and plain http to it — a provider under
   * test outside production. Never a private network, never in production.
   */
  allowLoopback?: boolean;
};

const LOOPBACK = (address: string) => address === '::1' || /^127\./.test(address);

/**
 * One request to a public address. https only, unless `allowLoopback` and the
 * target is this machine. Resolves with the status, headers and a bounded body;
 * rejects with `EgressError` for an address it will not reach.
 */
export function egressRequest(raw: string, options: EgressOptions = {}): Promise<EgressResponse> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return Promise.reject(new EgressError('That is not a URL.'));
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const permitted = (address: string) => isPublicAddress(address) || (options.allowLoopback === true && LOOPBACK(address));
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && options.allowLoopback === true)) {
    return Promise.reject(new EgressError(`${url.protocol} is not an address this platform sends to; use https.`));
  }
  if (url.username || url.password) return Promise.reject(new EgressError('Credentials in a URL are not sent.'));
  if (isIP(host) && !permitted(host)) return Promise.reject(new EgressError(`${host} is not a public address.`));

  const checkedLookup = (hostname: string, lookupOptions: object, callback: (...args: unknown[]) => void) => {
    lookup(hostname, { ...lookupOptions, all: true }, (error, addresses) => {
      if (error) return callback(error);
      const list = addresses as LookupAddress[];
      if (list.length === 0 || list.some((entry) => !permitted(entry.address))) {
        return callback(new EgressError(`${hostname} resolves to an address that is not public.`));
      }
      if ((lookupOptions as { all?: boolean }).all) return callback(null, list);
      return callback(null, list[0]!.address, list[0]!.family);
    });
  };
  if (url.protocol === 'http:' && !LOOPBACK(host) && host !== 'localhost') {
    return Promise.reject(new EgressError('Plain http is only sent to this machine, outside production.'));
  }

  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const maxBytes = options.maxBytes ?? 1024 * 1024;
  return new Promise<EgressResponse>((resolve, reject) => {
    const request = send(
      url,
      { method: options.method ?? 'GET', headers: options.headers, lookup: checkedLookup as never },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) {
            request.destroy(new EgressError(`The answer from ${url.hostname} is larger than ${maxBytes} bytes.`));
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks) }));
        response.on('error', reject);
      },
    );
    request.setTimeout(options.timeoutMs ?? 10_000, () => request.destroy(new Error(`${url.hostname} did not answer in time`)));
    request.on('error', reject);
    if (options.body !== undefined) request.write(options.body);
    request.end();
  });
}
