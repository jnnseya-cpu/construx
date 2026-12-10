"""Sign a trusted list with signxml, an independent XML-DSig/XAdES implementation.

usage: sign.py <in.xml> <out.xml> <key.pem> <cert.pem> <xades|plain> <exclusive|inclusive> <rsa|rsa-pss|ecdsa>
"""
import sys
from lxml import etree
from signxml import XMLSigner, methods, SignatureMethod, DigestAlgorithm, CanonicalizationMethod
from signxml.xades import XAdESSigner

src, dst, key, cert, kind, c14n, algorithm = sys.argv[1:8]
c14n_method = CanonicalizationMethod.EXCLUSIVE_XML_CANONICALIZATION_1_0 if c14n == 'exclusive' else CanonicalizationMethod.CANONICAL_XML_1_0
method = {'rsa': SignatureMethod.RSA_SHA256, 'rsa-pss': SignatureMethod.SHA256_RSA_MGF1, 'ecdsa': SignatureMethod.ECDSA_SHA256}[algorithm]
root = etree.parse(src).getroot()
options = dict(signature_algorithm=method, digest_algorithm=DigestAlgorithm.SHA256, c14n_algorithm=c14n_method)
signer = XAdESSigner(**options) if kind == 'xades' else XMLSigner(method=methods.enveloped, **options)
signed = signer.sign(root, key=open(key, 'rb').read(), cert=open(cert).read())
with open(dst, 'wb') as out:
    out.write(etree.tostring(signed, xml_declaration=True, encoding='UTF-8'))
