#!/usr/bin/env python3
"""Cowork 23a (ADR-0238): open, recalculate, edit and reopen a delivered workbook in an
independent reader, and print a JSON receipt.

The reader is the `formulas` recalculation engine (with openpyxl underneath), a separately
versioned implementation that shares no code with the producer or the platform's validator. It is
NOT Microsoft Excel or LibreOffice: a receipt from it says so in `reader.name`, and an Office
fidelity claim still needs a receipt from an Office reader.

Usage: independent-workbook-reader.py <workbook.xlsx> <data sheet> <edit cell, e.g. E2> <new value>

Steps: (1) recalculate every formula from the stored inputs and report the summary sheet's values;
(2) edit one source cell by rewriting only that cell's stored value in the archive (every other
part, the chart included, is kept byte for byte) and save it as a new file; (3) reopen the saved
file, recalculate, and report the summary values again; (4) report the chart's source ranges as
stored in the reopened file.
"""
import json
import re
import shutil
import sys
import tempfile
import zipfile
from importlib.metadata import version
from pathlib import Path

import formulas
import openpyxl


def recalc(path):
    model = formulas.ExcelModel().loads(str(path)).finish()
    sol = model.calculate()
    out = {}
    for key, val in sol.items():
        m = re.match(r"^'\[[^\]]+\]([^']+)'!([A-Z]+\d+)$", key)
        if not m:
            continue
        sheet, cell = m.group(1), m.group(2)
        if sheet.upper() != "SUMMARY":
            continue
        v = val.value[0][0] if hasattr(val, "value") else val
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            out[f"Summary!{cell}"] = repr(float(v)) if isinstance(v, float) else str(v)
    return dict(sorted(out.items()))


def sheet_part(path, name):
    with zipfile.ZipFile(path) as z:
        wb = z.read("xl/workbook.xml").decode()
        rels = z.read("xl/_rels/workbook.xml.rels").decode()
    rid = re.search(r'<sheet [^>]*name="%s"[^>]*r:id="([^"]+)"' % re.escape(name), wb).group(1)
    target = re.search(r'Id="%s"[^>]*Target="([^"]+)"' % re.escape(rid), rels)
    if not target:
        target = re.search(r'Target="([^"]+)"[^>]*Id="%s"' % re.escape(rid), rels)
    return "xl/" + target.group(1).lstrip("/").removeprefix("xl/")


def edit(src, dst, sheet, cell, value):
    part = sheet_part(src, sheet)
    with zipfile.ZipFile(src) as zin, zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as zout:
        for item in zin.infolist():
            data = zin.read(item.filename)
            if item.filename == part:
                xml = data.decode()
                pat = re.compile(r'(<c r="%s"[^>]*>)<v>[^<]*</v>(</c>)' % re.escape(cell))
                xml, n = pat.subn(lambda m: f"{m.group(1)}<v>{value}</v>{m.group(2)}", xml)
                if n != 1:
                    raise SystemExit(f"cell {cell} is not a stored number in {part}")
                data = xml.encode()
            zout.writestr(item, data)


def chart_ranges(path):
    with zipfile.ZipFile(path) as z:
        refs = []
        for n in sorted(z.namelist()):
            if n.startswith("xl/charts/chart") and n.endswith(".xml"):
                refs += re.findall(r"<c:f>([^<]+)</c:f>", z.read(n).decode())
    return [r for r in refs if ":" in r]


def main():
    path, sheet, cell, value = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
    before = recalc(path)
    wb = openpyxl.load_workbook(path, data_only=False)
    tmp = Path(tempfile.mkdtemp())
    saved = tmp / "edited.xlsx"
    edit(path, saved, sheet, cell, value)
    after = recalc(saved)
    print(json.dumps({
        "reader": {"name": "formulas (Python recalculation engine)",
                   "version": f"formulas {version('formulas')}; openpyxl {version('openpyxl')}"},
        "sheets": wb.sheetnames,
        "recalculated": before,
        "edit": {"cell": f"{sheet}!{cell}", "value": value},
        "afterReopen": after,
        "chartRanges": chart_ranges(saved),
    }, indent=2))
    shutil.rmtree(tmp)


if __name__ == "__main__":
    main()
