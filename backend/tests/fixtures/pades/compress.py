"""Rewrite a PDF with a cross-reference stream (pyHanko's own writer), so the
reader is tested against a file shaped like another tool's output rather than
this platform's; pyHanko then signs it with a cross-reference stream too.
usage: compress.py <in> <out>"""
import sys
from pyhanko.pdf_utils.reader import PdfFileReader
from pyhanko.pdf_utils.writer import copy_into_new_writer

with open(sys.argv[1], 'rb') as inf:
    writer = copy_into_new_writer(PdfFileReader(inf), writer_kwargs={'stream_xrefs': True})
    with open(sys.argv[2], 'wb') as outf:
        writer.write(outf)
