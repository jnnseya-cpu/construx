/**
 * Make the trusted-list fixtures (ETSI TS 119 612): an EU-style list of lists
 * pointing at a UK list, and that UK list naming a granted qualified CA (the
 * PAdES fixtures' CA), a withdrawn one, one granted for seals only, and a
 * qualified time-stamping service. Each is signed by signxml — an independent
 * XML-DSig/XAdES implementation — the list of lists with XAdES, exclusive
 * canonicalisation and RSA-PSS, the UK list plainly with inclusive
 * canonicalisation and ECDSA. With signxml installed:
 *
 *   SIGNXML_PYTHON=/path/to/python node tests/fixtures/trustedlist/make.ts
 *
 * The lists' signing keys are made in a temporary directory and thrown away:
 * only their certificates are kept, which is all a reader needs.
 */
import { spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { qualifiedTrustService, sealIdentity } from '../../helpers.ts';

const dir = fileURLToPath(new URL('./', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'construx-tl-'));
const python = process.env.SIGNXML_PYTHON ?? 'python3';
const b64 = (pem: string) => new X509Certificate(pem).raw.toString('base64');
const ca = readFileSync(join(dir, '../pades/ca.pem'), 'utf8');
const pades = qualifiedTrustService({ root: { keyPem: readFileSync(join(dir, '../pades/ca.key'), 'utf8'), certPem: ca }, validDays: 7300 });
const tsa = pades.unit('Fixture Qualified TSA', '1.3.6.1.5.5.7.3.8');
writeFileSync(join(dir, 'tsa.pem'), tsa.certPem);
writeFileSync(join(dir, 'tsa.key'), tsa.keyPem);

const lotlSigner = sealIdentity({ keyType: 'rsa', commonName: 'Fixture list of lists signer', validTo: new Date('2045-01-01T00:00:00Z') });
const ukSigner = sealIdentity({ keyType: 'ec', commonName: 'Fixture UK trusted list signer', validTo: new Date('2045-01-01T00:00:00Z') });
writeFileSync(join(dir, 'lotl-signer.pem'), lotlSigner.certPem);
writeFileSync(join(dir, 'uk-signer.pem'), ukSigner.certPem);

const scheme = (type: string, territory: string, sequence: number, inner: string) => `
  <SchemeInformation>
    <TSLVersionIdentifier>5</TSLVersionIdentifier>
    <TSLSequenceNumber>${sequence}</TSLSequenceNumber>
    <TSLType>http://uri.etsi.org/TrstSvc/TrustedList/TSLType/${type}</TSLType>
    <SchemeOperatorName><Name xml:lang="en">Fixture scheme operator ${territory}</Name></SchemeOperatorName>
    <SchemeTerritory>${territory}</SchemeTerritory>${inner}
    <ListIssueDateTime>2026-12-01T00:00:00Z</ListIssueDateTime>
    <NextUpdate><dateTime>2036-06-01T00:00:00Z</dateTime></NextUpdate>
  </SchemeInformation>`;
const pointer = (location: string, territory: string, mime: string, signerPem: string) => `
      <OtherTSLPointer>
        <ServiceDigitalIdentities><ServiceDigitalIdentity><DigitalId><X509Certificate>${b64(signerPem)}</X509Certificate></DigitalId></ServiceDigitalIdentity></ServiceDigitalIdentities>
        <TSLLocation>${location}</TSLLocation>
        <AdditionalInformation>
          <OtherInformation><TSLType>http://uri.etsi.org/TrstSvc/TrustedList/TSLType/EUgeneric</TSLType></OtherInformation>
          <OtherInformation><SchemeTerritory>${territory}</SchemeTerritory></OtherInformation>
          <OtherInformation><ns3:MimeType>${mime}</ns3:MimeType></OtherInformation>
        </AdditionalInformation>
      </OtherTSLPointer>`;
const ROOT = '<TrustServiceStatusList xmlns="http://uri.etsi.org/02231/v2#" xmlns:ns3="http://uri.etsi.org/02231/v2/additionaltypes#" Id="tsl" TSLTag="http://uri.etsi.org/19612/TSLTag">';

const lotl = `<?xml version="1.0" encoding="UTF-8"?>
${ROOT}${scheme('EUlistofthelists', 'EU', 301, `
    <PointersToOtherTSL>${pointer('http://tl.fixture.example/uk.xml', 'UK', 'application/vnd.etsi.tsl+xml', ukSigner.certPem)}${pointer('http://tl.fixture.example/uk.pdf', 'UK', 'application/pdf', ukSigner.certPem)}${pointer('http://tl.fixture.example/fr.xml', 'FR', 'application/vnd.etsi.tsl+xml', ukSigner.certPem)}
    </PointersToOtherTSL>`)}
</TrustServiceStatusList>
`;

const service = (type: string, name: string, certPem: string, status: string, uses: string[]) => `
        <TSPService>
          <ServiceInformation>
            <ServiceTypeIdentifier>http://uri.etsi.org/TrstSvc/Svctype/${type}</ServiceTypeIdentifier>
            <ServiceName><Name xml:lang="en">${name}</Name></ServiceName>
            <ServiceDigitalIdentity><DigitalId><X509Certificate>${b64(certPem)}</X509Certificate></DigitalId></ServiceDigitalIdentity>
            <ServiceStatus>http://uri.etsi.org/TrstSvc/TrustedList/Svcstatus/${status}</ServiceStatus>
            <StatusStartingTime>2026-01-01T00:00:00Z</StatusStartingTime>${uses.length ? `
            <ServiceInformationExtensions>${uses.map((use) => `
              <Extension Critical="false"><AdditionalServiceInformation><URI xml:lang="en">http://uri.etsi.org/TrstSvc/TrustedList/SvcInfoExt/${use}</URI></AdditionalServiceInformation></Extension>`).join('')}
            </ServiceInformationExtensions>` : ''}
          </ServiceInformation>
        </TSPService>`;
const uk = `<?xml version="1.0" encoding="UTF-8"?>
${ROOT}${scheme('EUgeneric', 'UK', 42, '')}
  <TrustServiceProviderList>
    <TrustServiceProvider>
      <TSPInformation><TSPName><Name xml:lang="en">Fixture Trust Services Ltd</Name></TSPName></TSPInformation>
      <TSPServices>${service('CA/QC', 'Fixture Qualified CA', ca, 'granted', ['ForeSignatures'])}${service('CA/QC', 'Fixture Withdrawn CA', qualifiedTrustService({ commonName: 'Fixture Withdrawn CA', validDays: 7300 }).anchorPem, 'withdrawn', ['ForeSignatures'])}${service('CA/QC', 'Fixture Seals CA', qualifiedTrustService({ commonName: 'Fixture Seals CA', validDays: 7300 }).anchorPem, 'granted', ['ForeSeals'])}${service('TSA/QTST', 'Fixture Qualified TSA', tsa.certPem, 'granted', [])}
      </TSPServices>
    </TrustServiceProvider>
  </TrustServiceProviderList>
</TrustServiceStatusList>
`;

const sign = (name: string, xml: string, signer: { keyPem: string; certPem: string }, kind: string, c14n: string, algorithm: string) => {
  writeFileSync(join(scratch, `${name}.xml`), xml);
  writeFileSync(join(scratch, `${name}.key`), signer.keyPem);
  writeFileSync(join(scratch, `${name}.pem`), signer.certPem);
  const run = spawnSync(python, [join(dir, 'sign.py'), join(scratch, `${name}.xml`), join(dir, `${name}.xml`), join(scratch, `${name}.key`), join(scratch, `${name}.pem`), kind, c14n, algorithm]);
  if (run.status !== 0) throw new Error(run.stderr.toString());
};
sign('lotl', lotl, lotlSigner, 'xades', 'exclusive', 'rsa-pss');
sign('uk', uk, ukSigner, 'plain', 'inclusive', 'ecdsa');
sign('uk-rsa', uk, lotlSigner, 'plain', 'exclusive', 'rsa');
console.log('fixtures written');
