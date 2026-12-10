import { createHash, randomBytes, type X509Certificate } from 'node:crypto';
import { DomainError } from '../core/errors.ts';
import { body, children, element, integer, objectId, octets, raw, readObjectId, sequence, tlv, type Element } from './der.ts';
import { certificateParts, chainTo, commonNameOf, extendedKeyUsage, HASHES, OID, readTime, refuse, unsigned, validAt, verifySignature, type CertificateParts } from './x509.ts';

/**
 * RFC 3161 time-stamps: proof from a time-stamping authority that some bytes
 * existed at a time it states — not the signer's clock and not this
 * platform's.
 *
 * A signature time-stamp is a token over the signature value, carried as an
 * unsigned attribute of the signer (CAdES-T, PAdES B-T). With one, a signature
 * is validated *as at* the token's time: the certificate must have been valid
 * then, and a revocation dated after it does not undo a signature made before
 * it. That is what lets an agreement signed today be checked in ten years,
 * when the signer's certificate has long expired.
 *
 * A token is accepted only when its message imprint is the hash of exactly
 * the bytes it is said to cover, its content is a TSTInfo, its signer is a
 * time-stamping unit (extended key usage timeStamping) chaining to a trusted
 * anchor and valid at the time it states, and its signature verifies.
 */

export type TimestampCheck = { genTime: string; tsa: string; tsaFingerprint256: string; serialNumber: string; policy: string; hash: string };

/** Read and check a TimeStampToken over `covered`; throws a refusal naming what failed. */
export function checkTimestampToken(token: Buffer, covered: Buffer, anchors: X509Certificate[], code = 'TIMESTAMP_INVALID'): TimestampCheck {
  let signed: Element[];
  try {
    const [type, wrapped] = children(token, element(token));
    if (readObjectId(token, type!) !== OID.signedData) throw new Error('not SignedData');
    signed = children(token, children(token, wrapped!)[0]!);
  } catch {
    return refuse(code, 'The time-stamp is not a time-stamp token.');
  }
  const encapsulated = children(token, signed[2]!);
  if (readObjectId(token, encapsulated[0]!) !== OID.tstInfo || !encapsulated[1]) refuse(code, 'The time-stamp carries no TSTInfo.');
  const tstDer = body(token, children(token, encapsulated[1]!)[0]!);
  const tst = children(tstDer, element(tstDer));
  const policy = readObjectId(tstDer, tst[1]!);
  const imprint = children(tstDer, tst[2]!);
  const imprintHash = HASHES[readObjectId(tstDer, children(tstDer, imprint[0]!)[0]!)];
  if (!imprintHash || imprintHash === 'sha1') refuse(code, 'The time-stamp uses a digest this platform does not accept.');
  if (!createHash(imprintHash!).update(covered).digest().equals(body(tstDer, imprint[1]!))) refuse(code, 'The time-stamp is not over this signature.');
  const serialNumber = unsigned(body(tstDer, tst[3]!));
  const genTime = readTime(tstDer, tst[4]!);

  // The TSA's own signature over the TSTInfo.
  const certificateNodes = signed.find((node) => node.tag === 0xa0);
  const pool = certificateNodes ? children(token, certificateNodes).filter((node) => node.tag === 0x30).map((node) => certificateParts(Buffer.from(raw(token, node)))) : [];
  const signerInfos = children(token, signed.at(-1)!);
  if (signerInfos.length !== 1) refuse(code, 'The time-stamp has more than one signer.');
  const info = children(token, signerInfos[0]!);
  const sid = info[1]!;
  const tsa = findSigner(token, sid, pool) ?? refuse(code, 'The time-stamp does not carry its authority’s certificate.');
  const digestHash = HASHES[readObjectId(token, children(token, info[2]!)[0]!)];
  const attributesNode = info.find((node) => node.tag === 0xa0) ?? refuse(code, 'The time-stamp has no signed attributes.');
  let contentType: string | undefined;
  let messageDigest: Buffer | undefined;
  for (const attribute of children(token, attributesNode)) {
    const [id, values] = children(token, attribute);
    const value = children(token, values!)[0]!;
    const oid = readObjectId(token, id!);
    if (oid === OID.contentType) contentType = readObjectId(token, value);
    if (oid === OID.messageDigest) messageDigest = body(token, value);
  }
  if (contentType !== OID.tstInfo || !digestHash || !messageDigest || !createHash(digestHash).update(tstDer).digest().equals(messageDigest)) refuse(code, 'The time-stamp’s signed attributes do not match its content.');
  const attributes = Buffer.concat([Buffer.from([0x31]), raw(token, attributesNode).subarray(1)]);
  const algorithm = Buffer.from(raw(token, info[info.indexOf(attributesNode) + 1]!));
  if (!verifySignature(algorithm, digestHash!, tsa.x509.publicKey, attributes, body(token, info[info.indexOf(attributesNode) + 2]!))) refuse(code, 'The time-stamp’s signature does not verify.');
  if (!extendedKeyUsage(tsa).includes(OID.ekuTimeStamping)) refuse(code, 'The time-stamp is signed by a certificate that is not for time-stamping.');
  if (!validAt(tsa.x509, genTime)) refuse(code, 'The time-stamping certificate was not valid at the time it states.');
  // A trusted list names a qualified time-stamping unit by its own certificate, or its CA's.
  if (!anchors.some((anchor) => anchor.fingerprint256 === tsa.x509.fingerprint256) && !chainTo(tsa, pool, anchors)) refuse(code, `The time-stamp is from ${commonNameOf(tsa.x509)}, a time-stamping authority this deployment does not trust.`);
  return { genTime: genTime.toISOString(), tsa: tsa.x509.subject.replace(/\n/g, ', '), tsaFingerprint256: tsa.x509.fingerprint256, serialNumber, policy, hash: imprintHash! };
}

function findSigner(cms: Buffer, sid: Element, pool: CertificateParts[]): CertificateParts | undefined {
  return pool.find((candidate) => {
    if (sid.tag === 0x30) {
      const [issuer, serial] = children(cms, sid);
      return raw(cms, issuer!).equals(candidate.issuerRaw) && unsigned(body(cms, serial!)) === unsigned(candidate.serialRaw);
    }
    const ski = candidate.extensions.get(OID.subjectKeyIdentifier);
    return Boolean(ski && body(ski, element(ski)).equals(body(cms, sid)));
  });
}

// --- Asking a time-stamping authority ---------------------------------------------------

export type TimestampAuthority = { url: string; authorization?: string; anchors: X509Certificate[] };

/**
 * Ask the configured authority for a token over `covered` (its SHA-256),
 * with a nonce, and check what comes back before it is kept.
 */
export async function requestTimestamp(authority: TimestampAuthority, covered: Buffer, post: (url: string, payload: Buffer, contentType: string, headers?: Record<string, string>) => Promise<Buffer>): Promise<{ token: Buffer; check: TimestampCheck }> {
  const nonce = randomBytes(12);
  nonce[0] = nonce[0]! & 0x7f;
  const request = sequence(
    integer(1),
    sequence(sequence(objectId(OID.sha256)), octets(createHash('sha256').update(covered).digest())),
    tlv(0x02, nonce),
    tlv(0x01, Buffer.from([0xff])),
  );
  const response = await post(authority.url, request, 'application/timestamp-query', authority.authorization ? { authorization: authority.authorization } : {});
  const parts = children(response, element(response));
  const status = children(response, parts[0]!);
  const granted = body(response, status[0]!).readUIntBE(0, body(response, status[0]!).length);
  if ((granted !== 0 && granted !== 1) || !parts[1]) throw new DomainError('TIMESTAMP_REFUSED', `The time-stamping authority refused (status ${granted}).`, 503);
  const token = Buffer.from(raw(response, parts[1]));
  const check = checkTimestampToken(token, covered, authority.anchors);
  // The nonce comes back in the TSTInfo, so this token answers this request.
  const [, wrapped] = children(token, element(token));
  const signed = children(token, children(token, wrapped!)[0]!);
  const tstDer = body(token, children(token, children(token, signed[2]!)[1]!)[0]!);
  const echoed = children(tstDer, element(tstDer)).find((node, index) => index > 4 && node.tag === 0x02);
  if (!echoed || unsigned(body(tstDer, echoed)) !== unsigned(nonce)) throw new DomainError('TIMESTAMP_REFUSED', 'The time-stamp does not answer this request (nonce).', 503);
  return { token, check };
}
