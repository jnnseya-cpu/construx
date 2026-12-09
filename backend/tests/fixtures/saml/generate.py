"""
Generates the signed SAML responses in this folder with an independent XML
signature implementation (signxml, on lxml/libxml2), so the platform's own
canonicalisation and verification are checked against somebody else's.

Not run by the test suite and not a dependency of the platform. To regenerate:

    python3 -m venv .venv && .venv/bin/pip install signxml
    openssl req -x509 -newkey rsa:2048 -nodes -keyout idp.key -out idp.crt -days 3650 -subj "/CN=Test IdP"
    .venv/bin/python generate.py idp.key idp.crt

The private key is never committed (the security gate refuses one); only the
certificate and the signed responses are.
"""
import sys
from lxml import etree
from signxml import XMLSigner, methods

KEY = open(sys.argv[1], "rb").read()
CERT = open(sys.argv[2], "rb").read()

SP = "https://construx.example/v1/auth/saml/metadata"
ACS = "https://construx.example/v1/auth/saml/acs"
IDP = "https://idp.example/saml"
REQUEST = "_req0123456789abcdef"
ISSUED = "2026-12-09T10:00:00Z"
BEFORE = "2026-12-09T09:59:00Z"
AFTER = "2026-12-09T10:05:00Z"


def assertion(assertion_id, name_id, extra_attr="", placeholder=True, name_format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress"):
    return f"""<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ID="{assertion_id}" IssueInstant="{ISSUED}" Version="2.0">
  <saml:Issuer>{IDP}</saml:Issuer>{'<ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#" Id="placeholder"></ds:Signature>' if placeholder else ''}
  <saml:Subject>
    <saml:NameID Format="{name_format}">{name_id}</saml:NameID>
    <saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">
      <saml:SubjectConfirmationData InResponseTo="{REQUEST}" NotOnOrAfter="{AFTER}" Recipient="{ACS}"/>
    </saml:SubjectConfirmation>
  </saml:Subject>
  <saml:Conditions NotBefore="{BEFORE}" NotOnOrAfter="{AFTER}">
    <saml:AudienceRestriction><saml:Audience>{SP}</saml:Audience></saml:AudienceRestriction>
  </saml:Conditions>
  <saml:AuthnStatement AuthnInstant="{ISSUED}" SessionIndex="_s1">
    <saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef></saml:AuthnContext>
  </saml:AuthnStatement>
  <saml:AttributeStatement>
    <saml:Attribute Name="displayName"><saml:AttributeValue xsi:type="xs:string">Priya &amp; "Ops" &lt;Shah&gt;	tab</saml:AttributeValue></saml:Attribute>{extra_attr}
  </saml:AttributeStatement>
</saml:Assertion>"""


def response(response_id, inner, placeholder=False):
    return f"""<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" Destination="{ACS}" ID="{response_id}" InResponseTo="{REQUEST}" IssueInstant="{ISSUED}" Version="2.0">
  <saml:Issuer>{IDP}</saml:Issuer>{'<ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#" Id="placeholder"></ds:Signature>' if placeholder else ''}
  <samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>
  {inner}
</samlp:Response>"""


def signer(algorithm="rsa-sha256", digest="sha256"):
    return XMLSigner(method=methods.enveloped, signature_algorithm=algorithm, digest_algorithm=digest, c14n_algorithm="http://www.w3.org/2001/10/xml-exc-c14n#")


def sign(xml, reference, algorithm="rsa-sha256", digest="sha256", prefixes=None):
    root = etree.fromstring(xml.encode())
    kwargs = {"inclusive_ns_prefixes": prefixes} if prefixes else {}
    signed = signer(algorithm, digest).sign(root, key=KEY, cert=CERT, reference_uri=reference, **kwargs)
    return signed


def write(name, element):
    open(name, "wb").write(etree.tostring(element))


# 1. The assertion signed, inside an unsigned response.
signed_assertion = sign(assertion("_a1", "priya.shah@meridian.example"), "_a1")
outer = etree.fromstring(response("_r1", "<x/>").encode())
outer.replace(outer.find("x"), signed_assertion)
write("assertion-signed.xml", outer)

# 2. The response signed, its assertion not. (signxml applies an inclusive prefix
# list to the reference digest while declaring it only on SignedInfo, which a
# conforming verifier rightly refuses; prefix lists are checked by the vectors below.)
write("response-signed.xml", sign(response("_r2", assertion("_a2", "priya.shah@meridian.example", placeholder=False), placeholder=True), "_r2"))

# 3. Both signed, with SHA-512, and an e-mail carried as an attribute rather than the name.
inner = sign(assertion("_a3", "user-00042", name_format="urn:oasis:names:tc:SAML:2.0:nameid-format:persistent", extra_attr='<saml:Attribute Name="email"><saml:AttributeValue>priya.shah@meridian.example</saml:AttributeValue></saml:Attribute>'), "_a3", "rsa-sha512", "sha512")
outer = etree.fromstring(response("_r3", "<x/>", placeholder=True).encode())
outer.replace(outer.find("x"), inner)
write("both-signed-sha512.xml", signer("rsa-sha512", "sha512").sign(outer, key=KEY, cert=CERT, reference_uri="_r3"))

# 4. Canonicalisation vectors: lxml's exclusive canonical form of awkward subtrees,
# with and without inclusive prefix lists, for the platform's to match exactly.
import json
DOC = """<root xmlns="urn:default" xmlns:a="urn:a" xmlns:b="urn:b" xmlns:unused="urn:unused">
  <a:one b:z="1" a:y="2" plain="3 &amp; &lt; &quot; &#9; &#10; &#13;">text &amp; &lt; &gt; &#13; <![CDATA[<cdata>]]><!-- gone --></a:one>
  <child xmlns="">no default <inner xmlns="urn:again"><deep/></inner></child>
  <b:two xmlns:a="urn:a-redeclared"><a:three/></b:two>
  <empty/>
</root>"""
open("c14n-input.xml", "w").write(DOC)
tree = etree.fromstring(DOC.encode())
vectors = []
for path, prefixes in [(".", []), (".", ["unused"]), (".", ["#default", "b"]), ("{urn:a}one", []), ("child", []), ("{urn:b}two", []), ("{urn:b}two", ["a", "unused"])]:
    node = tree if path == "." else tree.find(path) if path != "child" else tree.find("{}child")
    vectors.append({"path": path, "prefixes": prefixes, "expected": etree.tostring(node, method="c14n", exclusive=True, with_comments=False, inclusive_ns_prefixes=[p for p in prefixes if p != "#default"] + (["#default"] if "#default" in prefixes else [])).decode()})
json.dump(vectors, open("c14n-vectors.json", "w"), indent=1)
