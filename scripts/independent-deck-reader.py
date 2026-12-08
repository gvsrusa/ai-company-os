#!/usr/bin/env python3
"""Cowork 23d (ADR-0238 addendum): open, edit, save and reopen a delivered deck in an independent
reader, and print a JSON observation for an `edit_reopen` reader receipt.

The reader is Python's standard library (`zipfile` and `xml.etree.ElementTree`): a separately
versioned implementation that shares no code with the platform's producer or validator. It is NOT
Microsoft PowerPoint, Keynote or LibreOffice Impress. It cannot play a Morph transition or show a
3D model, so it never reports playback; a receipt from it says so in `reader.name`, and a Morph
or Office fidelity claim still needs a receipt from a reader that can.

Usage: independent-deck-reader.py <deck.pptx> <slide key> <object: title or a shape key> <new text>

Steps: (1) open the package, follow presentation.xml's slide list and report the slide keys in
order; (2) edit the named object's text in that slide's XML (its first run takes the new text,
other runs are emptied; every other part is kept byte for byte) and save a new file; (3) reopen
the saved file and report every slide's title and named-shape text and each slide's transition
(`morph` when a Morph transition is present, `fade` for the fallback alone, `none` otherwise).
"""
import json
import platform
import shutil
import sys
import tempfile
import zipfile
import xml.etree.ElementTree as ET
from pathlib import Path, PurePosixPath

NS = {
    "a": "http://schemas.openxmlformats.org/drawingml/2006/main",
    "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
    "p": "http://schemas.openxmlformats.org/presentationml/2006/main",
    "c": "http://schemas.openxmlformats.org/drawingml/2006/chart",
    "mc": "http://schemas.openxmlformats.org/markup-compatibility/2006",
    "p159": "http://schemas.microsoft.com/office/powerpoint/2015/09/main",
    "rel": "http://schemas.openxmlformats.org/package/2006/relationships",
}
for prefix, uri in NS.items():
    if prefix != "rel":
        ET.register_namespace(prefix, uri)


def rels_of(z, part):
    p = PurePosixPath(part)
    path = str(p.parent / "_rels" / (p.name + ".rels")) if str(p.parent) != "." else "_rels/.rels"
    out = {}
    if path not in z.namelist():
        return out
    for r in ET.fromstring(z.read(path)).findall("rel:Relationship", NS):
        target = r.get("Target")
        resolved = target.lstrip("/") if target.startswith("/") else str(PurePosixPath(p.parent, target))
        parts = []
        for seg in resolved.split("/"):
            if seg == "..":
                parts.pop()
            elif seg not in (".", ""):
                parts.append(seg)
        out[r.get("Id")] = "/".join(parts)
    return out


def slide_parts(z):
    root = rels_of(z, "")
    main = next(v for k, v in root.items() if v.endswith("presentation.xml"))
    pres = ET.fromstring(z.read(main))
    rels = rels_of(z, main)
    rid = "{%s}id" % NS["r"]
    return [rels[s.get(rid)] for s in pres.find("p:sldIdLst", NS).findall("p:sldId", NS)]


def shape_text(sp):
    return "\n".join("".join(t.text or "" for t in para.iter("{%s}t" % NS["a"])) for para in sp.iter("{%s}p" % NS["a"]))


def objects(slide):
    """(object key, shape element) for the title placeholder and every `!!`-named shape."""
    out = []
    for sp in slide.iter("{%s}sp" % NS["p"]):
        c = sp.find("p:nvSpPr/p:cNvPr", NS)
        ph = sp.find("p:nvSpPr/p:nvPr/p:ph", NS)
        if ph is not None and ph.get("type") == "title":
            out.append(("title", sp))
        elif c is not None and (c.get("name") or "").startswith("!!"):
            out.append((c.get("name")[2:], sp))
    return out


def transition(slide):
    morph = slide.find(".//p:transition/p159:morph", NS) is not None
    if morph:
        return "morph"
    return "fade" if slide.find(".//p:transition/p:fade", NS) is not None else "none"


def read(path):
    with zipfile.ZipFile(path) as z:
        order, texts, transitions = [], {}, {}
        for part in slide_parts(z):
            slide = ET.fromstring(z.read(part))
            key = slide.find("p:cSld", NS).get("name") or ""
            order.append(key)
            for obj, sp in objects(slide):
                texts[f"{key}/{obj}"] = shape_text(sp)
            transitions[key] = transition(slide)
        return order, texts, transitions


def edit(src, dst, slide_key, obj_key, text):
    with zipfile.ZipFile(src) as z:
        target = None
        for part in slide_parts(z):
            if ET.fromstring(z.read(part)).find("p:cSld", NS).get("name") == slide_key:
                target = part
        if target is None:
            raise SystemExit(f"no slide {slide_key}")
        slide = ET.fromstring(z.read(target))
        sp = dict(objects(slide)).get(obj_key)
        if sp is None:
            raise SystemExit(f"no object {obj_key} on slide {slide_key}")
        runs = list(sp.iter("{%s}t" % NS["a"]))
        runs[0].text = text
        for t in runs[1:]:
            t.text = ""
        new_xml = ET.tostring(slide, xml_declaration=True, encoding="UTF-8")
        with zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as out:
            for info in z.infolist():
                out.writestr(info, new_xml if info.filename == target else z.read(info.filename))


def main():
    deck, slide_key, obj_key, text = sys.argv[1:5]
    order, _, _ = read(deck)
    with tempfile.TemporaryDirectory() as d:
        saved = Path(d) / "edited.pptx"
        edit(deck, saved, slide_key, obj_key, text)
        reopened = Path(d) / "reopened.pptx"
        shutil.copyfile(saved, reopened)
        after_order, texts, transitions = read(reopened)
    print(
        json.dumps(
            {
                "reader": {
                    "name": "python-stdlib-ooxml (zipfile + xml.etree; not PowerPoint)",
                    "version": platform.python_version(),
                },
                "observation": {
                    "slideOrder": order,
                    "edit": {"slide": slide_key, "object": obj_key, "text": text},
                    "afterReopen": {"slideOrder": after_order, "texts": texts, "transitions": transitions},
                },
            }
        )
    )


if __name__ == "__main__":
    main()
