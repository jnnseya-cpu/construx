"""Sign a PDF with pyHanko as a PAdES signature: the independent signer the
platform's embedded-signature reader is tested against.

usage: sign.py <in.pdf> <out.pdf> <key.pem> <cert.pem> <ca.pem> <field> <page> <x1> <y1> <x2> <y2>
A zero-size box makes an invisible signature.
"""
import sys
from pyhanko.sign import signers, fields
from pyhanko.pdf_utils.incremental_writer import IncrementalPdfFileWriter

src, dst, key, cert, ca, field, page, x1, y1, x2, y2 = sys.argv[1:12]
signer = signers.SimpleSigner.load(key, cert, ca_chain_files=(ca,))
box = tuple(float(v) for v in (x1, y1, x2, y2))
with open(src, 'rb') as inf:
    writer = IncrementalPdfFileWriter(inf)
    spec = fields.SigFieldSpec(sig_field_name=field, on_page=int(page), box=None if box[2] == box[0] else box)
    fields.append_signature_field(writer, spec)
    meta = signers.PdfSignatureMetadata(field_name=field, subfilter=fields.SigSeedSubFilter.PADES, md_algorithm='sha256')
    with open(dst, 'wb') as outf:
        signers.PdfSigner(meta, signer=signer).sign_pdf(writer, output=outf)
