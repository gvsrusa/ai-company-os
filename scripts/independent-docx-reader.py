"""Cowork 23c (ADR-0238 addendum): an independent DOCX reader for reader receipts.

It shares no code with the platform's producer or validator: it uses only the Python standard
library (zipfile and xml.etree.ElementTree). It opens the delivered document, reports its headings,
content-control ids and tables, edits one paragraph and one table cell, fills content controls by
tag, saves a new package, reopens that package from its bytes and reports what it then holds.

This is not an Office application. A receipt from it qualifies the package structure and the
editability of its parts and controls for a standards-based reader; Word or LibreOffice
qualification is separate and is not claimed by this script.

Usage: python3 -I scripts/independent-docx-reader.py <in.docx> <plan.json> <out.docx>
plan.json: {"operation": "edit_reopen"|"fill_form",
            "paragraph": {"sectionId", "index", "text"},
            "tableCell": {"sectionId", "row", "column", "text"} | null,
            "fill": {fieldId: value}}
Prints the receipt body (without outputSha256) as JSON.
"""
import io
import json
import platform
import sys
import xml.etree.ElementTree as ET
import zipfile

W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
W14 = 'http://schemas.microsoft.com/office/word/2010/wordml'
NAMESPACES = {
    'w': W,
    'w14': W14,
    'r': 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
    'mc': 'http://schemas.openxmlformats.org/markup-compatibility/2006',
}
for prefix, uri in NAMESPACES.items():
    ET.register_namespace(prefix, uri)


def q(tag, ns=W):
    return '{%s}%s' % (ns, tag)


def texts(el):
    return ''.join(t.text or '' for t in el.iter(q('t')))


def model(root):
    """Sections in body order: heading, bookmarks, paragraphs, tables, controls."""
    body = root.find(q('body'))
    sections = []
    for child in list(body):
        if child.tag == q('p'):
            style = child.find('%s/%s' % (q('pPr'), q('pStyle')))
            style = style.get(q('val')) if style is not None else ''
            if style.startswith('Heading'):
                sections.append({
                    'heading': texts(child),
                    'bookmarks': [b.get(q('name')) for b in child.iter(q('bookmarkStart'))],
                    'paragraphs': [], 'tables': [], 'controls': [],
                })
                continue
            if not sections:
                continue
            sdts = list(child.iter(q('sdt')))
            if sdts:
                sections[-1]['controls'].extend(sdts)
            elif texts(child):
                sections[-1]['paragraphs'].append(child)
        elif child.tag == q('tbl') and sections:
            sections[-1]['tables'].append(child)
    return sections


def section(sections, sid):
    for s in sections:
        if 'sec_' + sid in s['bookmarks']:
            return s
    raise SystemExit('no section ' + sid)


def tag_of(sdt):
    t = sdt.find('%s/%s' % (q('sdtPr'), q('tag')))
    return t.get(q('val')) if t is not None else None


def value_of(sdt):
    pr = sdt.find(q('sdtPr'))
    box = pr.find(q('checkbox', W14))
    if box is not None:
        checked = box.find(q('checked', W14))
        return 'true' if checked is not None and checked.get(q('val', W14)) in ('1', 'true') else 'false'
    return texts(sdt.find(q('sdtContent')))


def set_text(container, text):
    """Replace the text of a paragraph (or a control's content) with one run."""
    ts = list(container.iter(q('t')))
    if not ts:
        p = container if container.tag == q('p') else container.find('.//' + q('p'))
        target = p if p is not None else container
        r = ET.SubElement(target, q('r'))
        ts = [ET.SubElement(r, q('t'))]
    ts[0].text = text
    ts[0].set('{http://www.w3.org/XML/1998/namespace}space', 'preserve')
    for t in ts[1:]:
        t.text = ''


def fill(sdt, value):
    pr = sdt.find(q('sdtPr'))
    box = pr.find(q('checkbox', W14))
    if box is not None:
        box.find(q('checked', W14)).set(q('val', W14), '1' if value == 'true' else '0')
        set_text(sdt.find(q('sdtContent')), '☒' if value == 'true' else '☐')
        return
    date = pr.find(q('date'))
    if date is not None and value:
        date.set(q('fullDate'), value + 'T00:00:00Z')
    set_text(sdt.find(q('sdtContent')), value)


def cell(table, row, column):
    rows = table.findall(q('tr'))
    return rows[row + 1].findall(q('tc'))[column]


def observe(root):
    sections = model(root)
    return {
        'headings': [s['heading'] for s in sections],
        'fieldIds': [tag_of(c) for s in sections for c in s['controls']],
        'tables': sum(len(s['tables']) for s in sections),
    }


def main():
    src, plan_path, out = sys.argv[1], sys.argv[2], sys.argv[3]
    plan = json.load(open(plan_path, encoding='utf-8'))
    with zipfile.ZipFile(src) as z:
        parts = {n: z.read(n) for n in z.namelist()}
    if b'<!DOCTYPE' in parts['word/document.xml'] or b'<!ENTITY' in parts['word/document.xml']:
        raise SystemExit('document type declarations are refused')
    root = ET.fromstring(parts['word/document.xml'])
    opened = observe(root)
    sections = model(root)
    p = plan['paragraph']
    set_text(section(sections, p['sectionId'])['paragraphs'][p['index']], p['text'])
    c = plan.get('tableCell')
    if c:
        set_text(cell(section(sections, c['sectionId'])['tables'][0], c['row'], c['column']), c['text'])
    controls = {tag_of(x): x for s in sections for x in s['controls']}
    for k, v in plan.get('fill', {}).items():
        fill(controls[k], v)
    xml = ET.tostring(root, xml_declaration=True, encoding='UTF-8')
    # ElementTree drops declarations of prefixes used only inside attribute values.
    head, rest = xml.split(b'<w:document', 1)
    for prefix in ('w14', 'mc'):
        if ('xmlns:%s=' % prefix).encode() not in rest.split(b'>', 1)[0]:
            rest = (' xmlns:%s="%s"' % (prefix, NAMESPACES[prefix])).encode() + rest
    parts['word/document.xml'] = head + b'<w:document' + rest
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w', zipfile.ZIP_DEFLATED) as z:
        for n, b in parts.items():
            z.writestr(n, b)
    saved = buf.getvalue()
    open(out, 'wb').write(saved)
    # Reopen from the saved bytes.
    with zipfile.ZipFile(io.BytesIO(saved)) as z:
        again = ET.fromstring(z.read('word/document.xml'))
    after = observe(again)
    s2 = model(again)
    after['paragraph'] = texts(section(s2, p['sectionId'])['paragraphs'][p['index']])
    after['tableCell'] = texts(cell(section(s2, c['sectionId'])['tables'][0], c['row'], c['column'])) if c else None
    reopened = {tag_of(x): x for s in s2 for x in s['controls']}
    after['fields'] = {k: value_of(reopened[k]) for k in plan.get('fill', {}) if k in reopened}
    print(json.dumps({
        'reader': {'name': 'python-zipfile-elementtree', 'version': platform.python_version()},
        'operation': plan['operation'],
        'observation': {
            'opened': opened,
            'edit': {'paragraph': p, 'tableCell': c},
            'fill': plan.get('fill', {}),
            'afterReopen': after,
        },
        'losses': [],
    }))


if __name__ == '__main__':
    main()
