import assert from 'node:assert/strict';
import { createPrivateKey, X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { QualifiedTrust, withSignatureTimestamp, checkSignature, parseDetached } from '../src/signing/cades.ts';
import { readTrustedList, startTrustedListSync, TrustedLists } from '../src/signing/trustedlist.ts';
import { readiness } from '../src/api/readiness.ts';
import { qualifiedTrustService, rejectsCode, throwsCode } from './helpers.ts';
import * as der from '../src/signing/der.ts';

/**
 * The trusted lists read by the platform itself (`signing/trustedlist.ts`).
 *
 * The lists in `tests/fixtures/trustedlist` are signed by signxml, an
 * independent XML-DSig/XAdES implementation (`make.ts` remakes them): a list
 * of lists with XAdES, exclusive canonicalisation and RSA-PSS; a UK list with
 * inclusive canonicalisation and ECDSA, and the same list with RSA. The UK
 * list's granted CA is the PAdES fixtures' CA, so a signature by a
 * certificate it issues is checked against an anchor the platform read.
 */

const dir = fileURLToPath(new URL('./fixtures/', import.meta.url));
const read = (name: string) => readFileSync(join(dir, name));
const cert = (name: string) => new X509Certificate(read(name));
const lotlSigner = cert('trustedlist/lotl-signer.pem');
const ukSigner = cert('trustedlist/uk-signer.pem');
const LOTL = 'http://lotl.fixture.example/eu-lotl.xml';
const UK = 'http://tl.fixture.example/uk.xml';
const document = Buffer.from('%PDF-1.7\nthe issued agreement\n%%EOF\n');

const served = (files: Record<string, Buffer | (() => Buffer)>) => {
  const asked: string[] = [];
  return {
    asked,
    transport: {
      get: async (url: string) => {
        asked.push(url);
        const file = files[url];
        if (!file) throw new Error(`${url} answered 404`);
        return typeof file === 'function' ? file() : file;
      },
      post: async (url: string, payload: Buffer) => {
        if (url === 'http://ocsp.pades-fixture.example/') return fixtureCa.ocsp(payload);
        throw new Error('connection refused');
      },
    },
  };
};
const fixtureCa = qualifiedTrustService({ ocspUrl: 'http://ocsp.pades-fixture.example/', root: { keyPem: read('pades/ca.key').toString(), certPem: read('pades/ca.pem').toString() } });

describe('a trusted list, read by the platform', () => {
  it('reads the list of lists and the UK list, each verified under the certificate allowed to sign it', () => {
    const lotl = readTrustedList(read('trustedlist/lotl.xml'), [lotlSigner]);
    assert.equal(lotl.kind, 'LIST_OF_LISTS');
    assert.equal(lotl.territory, 'EU');
    assert.equal(lotl.signer.fingerprint256, lotlSigner.fingerprint256);
    assert.deepEqual(lotl.pointers.map((pointer) => [pointer.territory, pointer.mimeType, pointer.location]), [
      ['UK', 'application/vnd.etsi.tsl+xml', UK],
      ['UK', 'application/pdf', 'http://tl.fixture.example/uk.pdf'],
      ['FR', 'application/vnd.etsi.tsl+xml', 'http://tl.fixture.example/fr.xml'],
    ]);
    assert.equal(lotl.pointers[0]!.signers[0]!.fingerprint256, ukSigner.fingerprint256);

    for (const [file, signer] of [['trustedlist/uk.xml', ukSigner], ['trustedlist/uk-rsa.xml', lotlSigner]] as const) {
      const uk = readTrustedList(read(file), [signer]);
      assert.equal(uk.kind, 'TRUSTED_LIST');
      assert.equal(uk.nextUpdate, '2036-06-01T00:00:00.000Z');
      // Granted only: the withdrawn CA is not there.
      assert.deepEqual(uk.services.map((service) => [service.type, service.service, service.forSignatures]), [
        ['CA_QC', 'Fixture Qualified CA', true],
        ['CA_QC', 'Fixture Seals CA', false],
        ['TSA_QTST', 'Fixture Qualified TSA', true],
      ]);
      assert.equal(uk.services[0]!.certificates[0]!.fingerprint256, cert('pades/ca.pem').fingerprint256);
      assert.equal(uk.services[0]!.provider, 'Fixture Trust Services Ltd');
    }
  });

  it('refuses a list signed by anybody else, changed after signing, out of date, or not a trusted list', () => {
    throwsCode(() => readTrustedList(read('trustedlist/uk.xml'), [lotlSigner]), 'TRUSTED_LIST_UNTRUSTED');
    throwsCode(() => readTrustedList(read('trustedlist/lotl.xml'), [ukSigner]), 'TRUSTED_LIST_UNTRUSTED');
    const changes: Array<[string, string, string]> = [
      ['a withdrawn service made granted', 'Svcstatus/withdrawn', 'Svcstatus/granted'],
      ['a pointer sent elsewhere', 'http://tl.fixture.example/uk.xml', 'http://tl.attacker.example/uk.xml'],
      ['the next update moved', '2036-06-01T00:00:00Z', '2046-06-01T00:00:00Z'],
    ];
    for (const [label, from, to] of changes) {
      for (const [file, signer] of [['trustedlist/uk.xml', ukSigner], ['trustedlist/lotl.xml', lotlSigner]] as const) {
        const text = read(file).toString();
        if (!text.includes(from)) continue;
        throwsCode(() => readTrustedList(Buffer.from(text.replace(from, to)), [signer]), 'TRUSTED_LIST_INVALID', `${label} in ${file}`);
      }
    }
    // The XAdES signed properties changed: one reference that does not hold is enough.
    const lotl = read('trustedlist/lotl.xml').toString();
    throwsCode(() => readTrustedList(Buffer.from(lotl.replace(/(<xades:SigningTime>)(\d{4})/, (_, open: string, year: string) => `${open}${Number(year) - 1}`)), [lotlSigner]), 'TRUSTED_LIST_INVALID');
    // A second element carrying the list's Id, the way a signature is wrapped round other content.
    throwsCode(() => readTrustedList(Buffer.from(lotl.replace('<SchemeInformation>', '<SchemeInformation><TSLVersionIdentifier Id="tsl">5</TSLVersionIdentifier>')), [lotlSigner]), 'TRUSTED_LIST_INVALID');
    // The signature removed.
    throwsCode(() => readTrustedList(Buffer.from(lotl.replace(/<ds:Signature[\s\S]*<\/ds:Signature>/, '')), [lotlSigner]), 'TRUSTED_LIST_INVALID');
    throwsCode(() => readTrustedList(read('trustedlist/uk.xml'), [ukSigner], new Date('2036-07-01T00:00:00Z')), 'TRUSTED_LIST_STALE');
    throwsCode(() => readTrustedList(Buffer.from('<html>not a list</html>'), [ukSigner]), 'TRUSTED_LIST_INVALID');
    throwsCode(() => readTrustedList(Buffer.from('<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "b">]><x/>'), [ukSigner]), 'TRUSTED_LIST_INVALID');
  });

  it('follows the list of lists to the UK list and makes its granted CA and time-stamping service the anchors', async () => {
    const network = served({ [LOTL]: read('trustedlist/lotl.xml'), [UK]: read('trustedlist/uk.xml') });
    const trust = new QualifiedTrust('', network.transport, {});
    assert.equal(trust.configured, false);
    const lists = new TrustedLists([LOTL], lotlSigner.toString(), ['UK'], network.transport);
    const status = await lists.refresh(trust);
    assert.deepEqual(network.asked, [LOTL, UK], 'the PDF copy and the French list are not fetched');
    assert.equal(status.signing, 1, 'the seals-only CA is not an anchor for signatures');
    assert.equal(status.timestamping, 1);
    assert.deepEqual(status.lists.map((list) => [list.territory, list.kind]), [['EU', 'LIST_OF_LISTS'], ['UK', 'TRUSTED_LIST']]);
    assert.equal(trust.configured, true);
    assert.match(trust.anchors()[0]!.source, /^Trusted list UK: Fixture Trust Services Ltd — Fixture Qualified CA$/);

    // A qualified signature by a certificate the listed CA issued, time-stamped by the listed TSA.
    const kim = fixtureCa.issue('Kim Lowe');
    const cms = fixtureCa.sign(document, kim);
    const tsaKey = createPrivateKey(read('trustedlist/tsa.key'));
    const tsaCert = cert('trustedlist/tsa.pem');
    const tsaName = Buffer.from(der.raw(tsaCert.raw, der.children(tsaCert.raw, der.children(tsaCert.raw, der.element(tsaCert.raw))[0]!)[5]!));
    const unitIssued = { der: Buffer.from(tsaCert.raw), certPem: tsaCert.toString(), keyPem: read('trustedlist/tsa.key').toString(), key: tsaKey, serial: Buffer.from(tsaCert.serialNumber, 'hex'), name: tsaName };
    const stamped = withSignatureTimestamp(cms, fixtureCa.timestamp(checkSignature(parseDetached(cms), document).signatureValue, { unitIssued }));
    const verified = await trust.verify(stamped, document);
    assert.equal(verified.anchor.source, 'Trusted list UK: Fixture Trust Services Ltd — Fixture Qualified CA');
    assert.equal(verified.proofOfTime, 'SIGNATURE_TIMESTAMP');
    assert.match(verified.timestamp!.tsa, /Fixture Qualified TSA/);
  });

  it('follows only the territories asked for, and keeps a list it cannot read again only until its own next update', async () => {
    const elsewhere = served({ [LOTL]: read('trustedlist/lotl.xml'), [UK]: read('trustedlist/uk.xml') });
    const trustFr = new QualifiedTrust('', elsewhere.transport, {});
    const frOnly = await new TrustedLists([LOTL], lotlSigner.toString(), ['FR'], elsewhere.transport).refresh(trustFr);
    assert.equal(frOnly.signing, 0);
    assert.equal(trustFr.configured, false);
    assert.match(frOnly.errors[0]!.error, /404/, 'the French list is asked for and its failure reported');

    let ukUp = true;
    const flaky = served({ [UK]: () => (ukUp ? read('trustedlist/uk.xml') : Buffer.from('<html>maintenance</html>')) });
    const trust = new QualifiedTrust('', flaky.transport, {});
    const lists = new TrustedLists([UK], ukSigner.toString(), [], flaky.transport);
    assert.equal((await lists.refresh(trust)).signing, 1);
    ukUp = false;
    const kept = await lists.refresh(trust, new Date('2030-01-01T00:00:00Z'));
    assert.equal(kept.signing, 1, 'the last good reading stands while it is current');
    assert.match(kept.errors[0]!.error, /not XML|not a trusted list/);
    const dropped = await lists.refresh(trust, new Date('2036-07-01T00:00:00Z'));
    assert.equal(dropped.signing, 0, 'past its next update it is dropped');
    assert.equal(trust.configured, false);
    await rejectsCode(() => trust.verify(fixtureCa.sign(document, fixtureCa.issue('Kim Lowe')), document), 'QUALIFIED_TRUST_UNCONFIGURED');
  });

  it('is reported by readiness: the lists read, and a list that fails', async () => {
    let ukUp = true;
    const network = served({ [LOTL]: read('trustedlist/lotl.xml'), [UK]: () => (ukUp ? read('trustedlist/uk.xml') : Buffer.from('gone')) });
    const trust = new QualifiedTrust('', network.transport, {});
    const lists = new TrustedLists([LOTL], lotlSigner.toString(), ['UK'], network.transport);
    const stop = startTrustedListSync(trust, lists);
    const entry = () => readiness().capabilities.find((capability) => capability.key === 'agreements.qualifiedTrust')!;
    try {
      await lists.refresh(trust);
      assert.equal(entry().state, 'CONFIGURED');
      assert.match(entry().detail, /1 qualified CA and 1 time-stamping service granted/);
      assert.match(entry().detail, /UK \(trusted list, signed by .*Fixture UK trusted list signer/);
      ukUp = false;
      await lists.refresh(trust, new Date('2036-07-01T00:00:00Z'));
      assert.equal(entry().state, 'DEGRADED', 'nothing granted can be read: said, not hidden');
    } finally {
      stop();
    }
  });

  it('is not configured without a list and a certificate to check it with', () => {
    assert.equal(new TrustedLists([], lotlSigner.toString(), []).configured, false);
    assert.equal(new TrustedLists([LOTL], '', []).configured, false);
    assert.equal(new TrustedLists(['file:///etc/passwd'], lotlSigner.toString(), []).configured, false);
  });
});
