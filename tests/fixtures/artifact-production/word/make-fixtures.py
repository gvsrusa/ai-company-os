"""Cowork 23c fixtures: DOCX templates (safe, macro-bearing, externally linked, over-expanding)
and a Markdown source. Run `python3 -I make-fixtures.py` in this directory; the output is
deterministic (fixed timestamps)."""
import zipfile

W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
STAMP = (2026, 12, 1, 0, 0, 0)

TYPES = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
         '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
         '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
         '<Default Extension="xml" ContentType="application/xml"/>'
         '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
         '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
         '<Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>'
         '</Types>')
ROOT = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
        '</Relationships>')
DOC_RELS = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
            '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>'
            '{extra}</Relationships>')
STYLE = ('<w:style w:type="paragraph" w:styleId="{id}"><w:name w:val="{name}"/><w:basedOn w:val="Normal"/>'
         '<w:rPr><w:rFonts w:ascii="Georgia" w:hAnsi="Georgia"/><w:color w:val="1F3864"/><w:sz w:val="{sz}"/></w:rPr></w:style>')
STYLES = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
          f'<w:styles xmlns:w="{W}">'
          '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/>'
          '<w:rPr><w:rFonts w:ascii="Georgia" w:hAnsi="Georgia"/><w:sz w:val="21"/></w:rPr></w:style>'
          + STYLE.format(id='Title', name='Title', sz=52)
          + STYLE.format(id='Heading1', name='heading 1', sz=34)
          + STYLE.format(id='Heading2', name='heading 2', sz=28)
          + STYLE.format(id='Heading3', name='heading 3', sz=24)
          + '</w:styles>')
DOC = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
       f'<w:document xmlns:w="{W}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
       '<w:body><w:p><w:r><w:t>Template body (replaced by the producer).</w:t></w:r></w:p>'
       '<w:sectPr><w:headerReference w:type="default" r:id="rId2"/><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:body></w:document>')
HEADER = f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:hdr xmlns:w="{W}"><w:p><w:r><w:t>Acme</w:t></w:r></w:p></w:hdr>'


def write(name, parts):
    with zipfile.ZipFile(name, 'w', zipfile.ZIP_DEFLATED) as z:
        for part, data in parts:
            info = zipfile.ZipInfo(part, STAMP)
            info.compress_type = zipfile.ZIP_DEFLATED
            z.writestr(info, data)


BASE = [('[Content_Types].xml', TYPES),
        ('_rels/.rels', ROOT),
        ('word/document.xml', DOC),
        ('word/_rels/document.xml.rels', DOC_RELS.format(extra='')),
        ('word/styles.xml', STYLES),
        ('word/header1.xml', HEADER)]
write('template.docx', BASE)
MACRO_TYPES = TYPES.replace('document.main+xml', 'document.macroEnabled.main+xml')
write('macro-template.docx',
      [(n, MACRO_TYPES if n == '[Content_Types].xml' else d) for n, d in BASE]
      + [('word/vbaProject.bin', b'\xd0\xcf\x11\xe0 not a real macro project')])
EXTERNAL = ('<Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/attachedTemplate"'
            ' Target="https://templates.invalid/brand.dotx" TargetMode="External"/>')
write('external-template.docx',
      [(n, DOC_RELS.format(extra=EXTERNAL) if n == 'word/_rels/document.xml.rels' else d) for n, d in BASE])
write('oversized-template.docx', BASE + [('word/media/filler.xml', b'\0' * (24 * 1024 * 1024))])

with open('source.txt', 'w', encoding='utf-8', newline='') as f:
    f.write('Notes before the first heading are not addressable.\r\n\r\n'
            '# Background\r\n'
            'Northwind supplies   office furniture\r\n'
            '  to three regional sites.\r\n\r\n'
            'Deliveries are monthly; invoices are due in 30 days.\r\n\r\n'
            '## Risks #\r\n'
            'Single supplier for chairs.\r\n')
