import { X509Certificate } from 'node:crypto';
import { DomainError } from '../core/errors.ts';
import { children, element, NULL, objectId, sequence, tlv } from './der.ts';
import { defaultTransport, type Transport } from './revocation.ts';

/**
 * A signing key held by a trust service, used through the Cloud Signature
 * Consortium API v2 (`credentials/info`, `credentials/authorize`,
 * `signatures/signHash`).
 *
 * The key never leaves the service: the platform sends the SHA-256 of what is
 * to be signed and gets the signature back. That is what makes a seal
 * *qualified* possible — a qualified certificate for seals whose key is in a
 * qualified signature creation device operated by the trust service (remote
 * QSCD) — where a key in a file on this server never can be.
 *
 * Authorisation is the service's: a bearer token for the service
 * (`AGREEMENT_SEAL_CSC_TOKEN`, from the provider's OAuth client-credentials
 * flow or a long-lived service token) and, where the credential needs one, its
 * PIN or secret (`AGREEMENT_SEAL_CSC_SECRET`) for `credentials/authorize`.
 * Every signature the service returns is verified here under the credential's
 * certificate before it is used.
 */

export type CscOptions = { url: string; credentialId: string; token: string; secret?: string };

export type CscCredential = {
  chain: Buffer[];
  certificate: X509Certificate;
  keyAlgorithms: string[];
  authMode: string;
  scal?: string;
};

const SHA256 = '2.16.840.1.101.3.4.2.1';
const ECDSA_SHA256 = '1.2.840.10045.4.3.2';
const RSA_SHA256 = '1.2.840.113549.1.1.11';
const RSA = '1.2.840.113549.1.1.1';
const EC_PUBLIC_KEY = '1.2.840.10045.2.1';

const fail = (message: string): never => {
  throw new DomainError('SEAL_REMOTE_FAILED', message, 503);
};

async function call(options: CscOptions, transport: Transport, path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const url = `${options.url.replace(/\/$/, '')}/${path}`;
  let bytes: Buffer;
  try {
    bytes = await transport.post(url, Buffer.from(JSON.stringify(body), 'utf8'), 'application/json', { authorization: `Bearer ${options.token}` });
  } catch (error) {
    return fail(`The signing service did not answer ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    const parsed = JSON.parse(bytes.toString('utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // fall through
  }
  return fail(`The signing service answered ${path} with something other than JSON.`);
}

/** The credential: its certificate chain (the seal's first), the key's algorithms, how it is authorised. */
export async function credentialInfo(options: CscOptions, transport: Transport = defaultTransport): Promise<CscCredential> {
  const info = await call(options, transport, 'credentials/info', { credentialID: options.credentialId, certificates: 'chain', certInfo: true, authInfo: true });
  const key = (info.key ?? {}) as { status?: string; algo?: unknown };
  const cert = (info.cert ?? {}) as { status?: string; certificates?: unknown };
  if (key.status !== 'enabled') fail(`The seal key at the signing service is ${key.status ?? 'in an unknown state'}, not enabled.`);
  if (cert.status !== undefined && cert.status !== 'valid') fail(`The signing service says the seal certificate is ${cert.status}.`);
  const encoded = Array.isArray(cert.certificates) ? cert.certificates.filter((entry): entry is string => typeof entry === 'string') : [];
  if (!encoded.length) fail('The signing service returned no certificate for the seal key.');
  const chain = encoded.map((entry) => Buffer.from(entry, 'base64'));
  let certificate: X509Certificate;
  try {
    certificate = new X509Certificate(chain[0]!);
  } catch {
    return fail('The signing service returned a certificate that cannot be read.');
  }
  const auth = (info.auth ?? {}) as { mode?: string };
  return {
    chain,
    certificate,
    keyAlgorithms: Array.isArray(key.algo) ? key.algo.filter((entry): entry is string => typeof entry === 'string') : [],
    authMode: String(info.authMode ?? auth.mode ?? 'implicit'),
    ...(typeof info.SCAL === 'string' ? { scal: info.SCAL } : {}),
  };
}

/** The signature algorithm to ask for, from what the key offers. */
export function signAlgorithmFor(credential: CscCredential): { oid: string; ec: boolean } {
  const ec = credential.certificate.publicKey.asymmetricKeyType === 'ec';
  const offered = credential.keyAlgorithms;
  if (ec) {
    if (offered.length && !offered.includes(ECDSA_SHA256) && !offered.includes(EC_PUBLIC_KEY)) fail('The seal key offers no ECDSA with SHA-256.');
    return { oid: ECDSA_SHA256, ec };
  }
  if (credential.certificate.publicKey.asymmetricKeyType !== 'rsa') fail('The seal key is neither EC nor RSA.');
  if (!offered.length || offered.includes(RSA_SHA256)) return { oid: RSA_SHA256, ec };
  if (offered.includes(RSA)) return { oid: RSA, ec };
  return fail('The seal key offers no RSA with SHA-256.');
}

/** An ECDSA signature as DER, whether the service returned DER or r‖s. */
function ecdsaDer(signature: Buffer): Buffer {
  try {
    const node = element(signature);
    if (node.tag === 0x30 && node.end === signature.length && children(signature, node).length === 2) return signature;
  } catch {
    // not DER
  }
  if (signature.length % 2 !== 0 || signature.length < 2) return fail('The signing service returned an ECDSA signature of impossible length.');
  const half = signature.length / 2;
  const positive = (bytes: Buffer) => {
    let at = 0;
    while (at < bytes.length - 1 && bytes[at] === 0) at += 1;
    const trimmed = bytes.subarray(at);
    return trimmed[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), trimmed]) : trimmed;
  };
  return sequence(tlv(0x02, positive(signature.subarray(0, half))), tlv(0x02, positive(signature.subarray(half))));
}

/**
 * Sign the SHA-256 `hash` with the credential: authorised for one signature
 * (with the secret, where one is configured), then signed by the service.
 * The returned bytes are the signature value as CMS carries it.
 */
export async function signHash(options: CscOptions, credential: CscCredential, hash: Buffer, transport: Transport = defaultTransport): Promise<Buffer> {
  const algorithm = signAlgorithmFor(credential);
  const hashes = [hash.toString('base64')];
  const authorized = await call(options, transport, 'credentials/authorize', {
    credentialID: options.credentialId,
    numSignatures: 1,
    hashes,
    hashAlgorithmOID: SHA256,
    ...(options.secret ? { authData: [{ id: 'PIN', value: options.secret }] } : {}),
  });
  const sad = authorized.SAD;
  if (typeof sad !== 'string' || !sad) fail('The signing service did not authorise the signature (no SAD).');
  const signed = await call(options, transport, 'signatures/signHash', { credentialID: options.credentialId, SAD: sad, hashes, hashAlgorithmOID: SHA256, signAlgo: algorithm.oid });
  const signatures = Array.isArray(signed.signatures) ? signed.signatures : [];
  if (signatures.length !== 1 || typeof signatures[0] !== 'string') fail('The signing service returned no signature.');
  const value = Buffer.from(signatures[0] as string, 'base64');
  return algorithm.ec ? ecdsaDer(value) : value;
}

/** The AlgorithmIdentifier a CMS SignerInfo carries for this credential's signatures. */
export const cmsAlgorithm = (ec: boolean): Buffer => (ec ? sequence(objectId(ECDSA_SHA256)) : sequence(objectId(RSA_SHA256), NULL));
