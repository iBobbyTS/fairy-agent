"""Bounded Office/PDF operations. Run in the document container only."""
import base64
import io
import json
import os
import re
import resource
import subprocess
import sys
import zipfile
from datetime import date, time
from itertools import islice

from pathlib import Path

MAX_FILE = 32 * 1024 * 1024
MAX_PDF = 64 * 1024 * 1024
MAX_TEXT = 12000
MAX_INDEX_PAGE = 60000
INDEX_PDF_PAGES = 12
INDEX_EXCEL_ROWS = 5000
INDEX_EXCEL_COLUMNS = 80
INDEX_EXCEL_SHEETS = 64

def result(items, count, at):
    return {"items": items, "next": at if at < count else None}

def page(path, number, scale=1400):
    png = path.parent / "page.png"
    subprocess.run(["pdftoppm", "-f", str(number), "-l", str(number), "-scale-to", str(scale),
                    "-singlefile", "-png", str(path), str(png.with_suffix(""))],
                   check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=7)
    return png

def page_ocr(path, number):
    return subprocess.check_output(
        ["tesseract", str(page(path, number, 2000)), "stdout", "-l", "eng+chi_sim"],
        stderr=subprocess.DEVNULL, timeout=9,
    ).decode()

def index_cursor(options, maximum=None):
    cursor = options.get("cursor", 0)
    if type(cursor) is not int or cursor < 0 or (maximum is not None and cursor > maximum):
        raise ValueError("Invalid document index cursor.")
    return cursor

def index_pdf(path, doc, options):
    count = len(doc.pages)
    cursor = index_cursor(options, count)
    chunks = []
    pages = []
    partial = False
    for current in doc.pages[cursor:cursor + INDEX_PDF_PAGES]:
        number = current.page_number
        try:
            text = current.extract_text() or ""
            attempt_ocr = not text.strip() and bool(current.images)
        finally:
            current.close()
        status = "text" if text.strip() else "empty"
        if attempt_ocr:
            try:
                text = page_ocr(path, number)
                status = "ocr" if text.strip() else "ocr_failed"
            except (OSError, UnicodeError, subprocess.SubprocessError):
                status = "ocr_failed"
        if len(text) > MAX_INDEX_PAGE:
            text = text[:MAX_INDEX_PAGE]
            status = "truncated"
        partial |= status in ("ocr_failed", "truncated")
        pages.append({"page": number, "status": status})
        if text.strip():
            chunks.append({"location": f"Page {number}", "text": text})
        if attempt_ocr:
            # Checkpoint after one OCR attempt to bound latency and preserve later scanned pages.
            break
    return {"kind": "pdf", "pageCount": count, "pages": pages,
            **result(chunks, count, cursor + len(pages)), "partial": partial}

def pdf(path, options):
    import pdfplumber
    from pypdf import PdfReader
    from PIL import Image
    Image.MAX_IMAGE_PIXELS = 16_000_000

    number = options.get("page", 1)
    action = options["action"]
    with pdfplumber.open(path) as doc:
        count = len(doc.pages)
        if not 1 <= count <= 1000 or not 1 <= number <= count:
            raise ValueError("Invalid PDF page count or page number.")
        if action == "index":
            return index_pdf(path, doc, options)
        current = doc.pages[number - 1]
        if action == "image":
            at = options["image"] - 1
            item = current.images[at]
            bbox = [item["x0"], item["top"], item["x1"], item["bottom"]]
            image_ref = item["stream"].objid
            image = None
            if image_ref is not None:
                candidates = PdfReader(path).pages[number - 1].images
                for key in candidates.keys()[:150]:
                    candidate = candidates[key]
                    if candidate.indirect_reference and candidate.indirect_reference.idnum == image_ref:
                        image = candidate.image.copy()
                        break
            if image is None:
                image = Image.open(page(path, number))
                x, y = image.width / current.width, image.height / current.height
                image = image.crop((max(0, bbox[0]*x), max(0, bbox[1]*y),
                                    min(image.width, bbox[2]*x), min(image.height, bbox[3]*y)))
            image.thumbnail((1400, 1400))
            out = io.BytesIO()
            image.convert("RGBA").save(out, format="PNG")
            if out.tell() > 7 * 1024 * 1024:
                raise ValueError("Image is too large.")
            return {"page": number, "bbox": bbox, "position": "PDF page points, top-left origin",
                    "image": base64.b64encode(out.getvalue()).decode()}
        if action == "region":
            image = Image.open(page(path, number))
            box = options["bbox"]
            x, y = image.width / current.width, image.height / current.height
            if not (len(box) == 4 and 0 <= box[0] < box[2] <= current.width and 0 <= box[1] < box[3] <= current.height):
                raise ValueError("Invalid PDF region.")
            out = io.BytesIO()
            image.crop((box[0]*x, box[1]*y, box[2]*x, box[3]*y)).save(out, "PNG")
            return {"page": number, "bbox": box, "position": "PDF page points, top-left origin",
                    "image": base64.b64encode(out.getvalue()).decode()}
        text = current.extract_text() or ""
        ocr = False
        if options.get("ocr") and not text.strip():
            text = page_ocr(path, number)
            ocr = True
        offset = options.get("offset", 0)
        images = [{"image": i + 1, "xref": item["stream"].objid, "bbox": [
            item["x0"], item["top"], item["x1"], item["bottom"]]}
                  for i, item in enumerate(current.images[:100])]
        return {"kind": "pdf", "page": number, "pageCount": count, "width": current.width, "height": current.height,
                "text": text[offset:offset + MAX_TEXT], "ocr": ocr, "images": images,
                "position": "PDF page points, top-left origin",
                "nextOffset": offset + MAX_TEXT if offset + MAX_TEXT < len(text) else None}

def word(path, options):
    from docx import Document
    from docx.table import Table
    from docx.text.paragraph import Paragraph

    doc = Document(path)
    index_mode = options["action"] == "index"
    start = index_cursor(options) if index_mode else options.get("offset", 0)
    take = 32 if index_mode else 12
    items = []
    heading = []
    count = 0
    partial = False
    for index, element in enumerate(doc.iter_inner_content()):
        count = index + 1
        if index >= start + take:
            break
        if isinstance(element, Paragraph):
            name = element.style.name
            if name.startswith("Heading ") and name[8:].isdigit() and element.text.strip():
                level = int(name[8:])
                heading = heading[:level - 1] + [element.text[:120]]
            text = element.text
        elif isinstance(element, Table):
            if index < start:
                continue
            if index_mode:
                partial |= len(element.rows) > 30 or len(element.columns) > 25
            text = "\n".join(" | ".join(cell.text for cell in row.cells[:25]) for row in element.rows[:30])
        else:
            continue
        if index >= start:
            location = (" / ".join(heading) + " · " if heading else "") + f"Block {index + 1}"
            limit = MAX_TEXT if index_mode else 4000
            partial |= index_mode and len(text) > limit
            items.append({"location": location, "text": text[:limit]})
    return {"kind": "docx", **result(items, count, start + take), **({"partial": partial} if index_mode else {})}

def spreadsheet_value(value):
    if isinstance(value, (date, time)):
        return value.isoformat()
    return value[:500] if isinstance(value, str) else value

def merged_ranges(path, sheet_path, bounds):
    from lxml.etree import iterparse
    from openpyxl.utils.cell import range_boundaries

    c1, r1, c2, r2 = bounds
    found = []
    with zipfile.ZipFile(path) as archive, archive.open(sheet_path) as stream:
        for _, node in iterparse(stream, events=("end",), resolve_entities=False, no_network=True, load_dtd=False):
            if node.tag.rsplit("}", 1)[-1] == "mergeCell" and "ref" in node.attrib:
                address = node.attrib["ref"]
                left, top, right, bottom = range_boundaries(address)
                if left <= c2 and right >= c1 and top <= r2 and bottom >= r1:
                    found.append(address)
                    if len(found) >= 100:
                        break
            node.clear()
    return found

def index_excel(book, options, column_letter):
    cursor = index_cursor(options, INDEX_EXCEL_SHEETS * INDEX_EXCEL_ROWS)
    sheet_number, offset = divmod(cursor, INDEX_EXCEL_ROWS)
    sheets = book.worksheets[:INDEX_EXCEL_SHEETS]
    items = []
    partial = len(book.worksheets) > len(sheets)
    if sheet_number >= len(sheets):
        return {"kind": "xlsx", "items": items, "next": None, "partial": partial}
    sheet = sheets[sheet_number]
    partial |= ((sheet.max_row or 0) > INDEX_EXCEL_ROWS or (sheet.max_column or 0) > INDEX_EXCEL_COLUMNS)
    columns = min(sheet.max_column or INDEX_EXCEL_COLUMNS, INDEX_EXCEL_COLUMNS)
    take = min(40, INDEX_EXCEL_ROWS - offset)
    rows = list(islice(sheet.iter_rows(min_row=offset + 1, max_col=columns, values_only=True), take + 1))
    for row, cells in enumerate(rows[:take], offset + 1):
        for at in range(0, len(cells), 25):
            values = [str(value) for value in cells[at:at + 25] if value is not None]
            if values:
                partial |= any(len(value) > 250 for value in values)
                address = f"{column_letter(at + 1)}{row}:{column_letter(min(at + 25, len(cells)))}{row}"
                items.append({"location": f"{sheet.title}!{address}", "text": " | ".join(value[:250] for value in values)})
    if len(rows) > take and offset + take < INDEX_EXCEL_ROWS:
        next_cursor = cursor + take
    else:
        partial |= len(rows) > take
        next_cursor = (sheet_number + 1) * INDEX_EXCEL_ROWS if sheet_number + 1 < len(sheets) else None
    return {"kind": "xlsx", "items": items, "next": next_cursor, "partial": partial}

def excel(path, options):
    from openpyxl import load_workbook
    from openpyxl.utils.cell import range_boundaries, get_column_letter

    book = load_workbook(path, read_only=True, keep_links=False)
    try:
        if options["action"] == "index":
            return index_excel(book, options, get_column_letter)
        if not options.get("sheet"):
            return {"sheets": [{"name": sheet.title, "rows": sheet.max_row, "columns": sheet.max_column} for sheet in book.worksheets[:100]]}
        sheet = book[options["sheet"]]
        address = options.get("range", "A1:H15")
        c1, r1, c2, r2 = range_boundaries(address)
        if not all([c1, r1, c2, r2]) or not (0 <= c2-c1 < 25 and 0 <= r2-r1 < 60 and r2 <= 50000):
            raise ValueError("Choose a range of up to 60 rows by 25 columns.")
        cached = load_workbook(path, read_only=True, data_only=True, keep_links=False)
        try:
            area = dict(min_row=r1, max_row=r2, min_col=c1, max_col=c2)
            rows = []
            for original, evaluated in zip(sheet.iter_rows(**area), cached[sheet.title].iter_rows(**area)):
                rows.append([{"formula": str(a.value)[:500], "cached": spreadsheet_value(b.value)}
                             if a.data_type == "f" else spreadsheet_value(a.value)
                             for a, b in zip(original, evaluated)])
            merges = merged_ranges(path, sheet._worksheet_path, (c1, r1, c2, r2))
            return {"location": f"{sheet.title}!{address}", "rows": rows, "mergedRanges": merges}
        finally:
            cached.close()
    finally:
        book.close()

def slides(path, options):
    from pptx import Presentation
    doc = Presentation(path)
    index = options["action"] == "index"
    first = index_cursor(options, len(doc.slides)) + 1 if index else options.get("page", 1)
    if not 1 <= first <= len(doc.slides):
        raise ValueError("Invalid slide number.")
    items = []
    partial = False
    last = min(len(doc.slides), first + (4 if index else 0))
    for number in range(first, last + 1):
        slide = doc.slides[number - 1]
        partial |= index and len(slide.shapes) > 80
        for shape in list(slide.shapes)[:80]:
            text = shape.text if shape.has_text_frame else ""
            if shape.has_table:
                partial |= index and (len(shape.table.rows) > 30 or len(shape.table.columns) > 20)
                text = "\n".join(" | ".join(cell.text for cell in list(row.cells)[:20]) for row in list(shape.table.rows)[:30])
            if text:
                limit = 6000 if index else 3500
                partial |= index and len(text) > limit
                items.append({"location": f"Slide {number}, shape {shape.shape_id}", "text": text[:limit],
                              "positionEMU": [shape.left, shape.top, shape.width, shape.height]})
        if slide.has_notes_slide and slide.notes_slide.notes_text_frame:
            text = slide.notes_slide.notes_text_frame.text
            partial |= index and len(text) > 3500
            items.append({"location": f"Slide {number}, notes", "text": text[:3500]})
    return {"kind": "pptx", "slideCount": len(doc.slides), "items": items, "partial": partial,
            **({"next": last if last < len(doc.slides) else None} if index else {})}

def office_preview(office):
    subprocess.run(["libreoffice", "-env:UserInstallation=" + (office.parent / "profile").as_uri(),
                    "--headless", "--convert-to", "pdf", "--outdir", str(office.parent), str(office)],
                   check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=20)
    pdf_file = office.with_suffix(".pdf")
    if pdf_file.stat().st_size > MAX_FILE:
        raise ValueError("Rendered PDF is too large.")
    return pdf_file

def workbook_structure(path, errors):
    from openpyxl import load_workbook

    book = load_workbook(path, read_only=True, keep_links=False)
    try:
        sheets = book.worksheets
        if not sheets or not any(s.sheet_state == "visible" for s in sheets):
            errors.append("No visible worksheet.")
        # Bound the scan independently of user-provided (possibly sparse) sheet dimensions.
        budget = 500_000
        formulas = 0
        for sheet in sheets[:INDEX_EXCEL_SHEETS]:
            for row in sheet.iter_rows():
                budget -= max(1, len(row))
                if budget < 0:
                    break
                for cell in row:
                    if cell.data_type == "f":
                        formulas += 1
                    elif cell.data_type == "e" and len(errors) < 6:
                        errors.append(f"Cell error at {sheet.title}!{cell.coordinate}: {str(cell.value)[:30]}")
            if budget < 0:
                break
        return {"sheetCount": len(sheets), "sheets": [
            {"name": s.title[:64], "rows": s.max_row, "columns": s.max_column} for s in sheets[:12]],
            "formulasScanned": formulas, "partialScan": budget < 0 or len(sheets) > INDEX_EXCEL_SHEETS}
    finally:
        book.close()

def check_font_pagination(doc, path, count, structure):
    # LibreOffice can choose different metrics for a missing CJK face across hosts.
    # Probe an isolated copy with an explicit local fallback; never rewrite the delivered file.
    if count > 20 or path.stat().st_size > 8 * 1024 * 1024:
        return
    from docx.oxml.ns import qn
    from pypdf import PdfReader
    key = qn("w:eastAsia")
    fonts = doc.element.xpath(".//w:rFonts[@w:eastAsia]")
    if not fonts or not any(re.search(r"[\u3400-\u9fff]", value) for value in doc.element.itertext()):
        return
    family = "Noto Sans CJK SC"
    names = {node.get(key) for node in fonts if node.get(key)}
    if not names or names == {family}:
        return
    try:
        listing = subprocess.check_output(["fc-list", "--format=%{family}\n"], stderr=subprocess.DEVNULL, timeout=3)
    except (OSError, subprocess.SubprocessError):
        return
    available = {name.strip().casefold() for row in listing.decode(errors="replace").splitlines() for name in row.split(",")}
    missing = {name for name in names if name.casefold() not in available}
    if not missing or family.casefold() not in available:
        return
    for node in fonts:
        if node.get(key) in missing:
            node.set(key, family)
    alternate = path.with_name("font-probe.docx")
    doc.save(alternate)
    alternate_count = len(PdfReader(office_preview(alternate)).pages)
    structure["fontProbe"] = {"missingFaceCount": len(missing), "fallback": family, "pageCount": alternate_count}
    if alternate_count != count:
        structure["warning"] = "Page count changes under font substitution. Leave more space or use the fallback explicitly before promising a page count."

def verify_document(path, kind):
    from PIL import Image
    from pypdf import PdfReader

    errors = []
    structure = {}
    if kind == "docx":
        from docx import Document
        doc = Document(path)
        structure = {"paragraphs": len(doc.paragraphs), "tables": len(doc.tables),
                     "inlineShapes": len(doc.inline_shapes)}
    elif kind == "xlsx":
        structure = workbook_structure(path, errors)
    rendered = path if kind == "pdf" else office_preview(path)
    pdf = PdfReader(rendered)
    count = len(pdf.pages)
    if not 1 <= count <= 1000:
        return {"error": "Expected a renderable document of 1 to 1000 pages."}
    if kind == "docx":
        check_font_pagination(doc, path, count, structure)
    if kind == "pdf":
        box = pdf.pages[0].mediabox
        structure = {"firstPagePoints": [round(float(box.width)), round(float(box.height))]}
    # Count the whole typeset PDF, then rasterize bounded samples, not just page metadata.
    samples = sorted({1, count})
    blank = []
    for number in samples:
        with Image.open(page(rendered, number, 512)) as image:
            if image.convert("L").getextrema()[0] >= 250:
                blank.append(number)
    if kind == "xlsx" and structure["formulasScanned"]:
        # Newly written formulas often have no cache. Check the values Calc actually printed.
        text = rendered.with_suffix(".txt")
        subprocess.run(["pdftotext", "-l", "50", "-layout", str(rendered), str(text)],
                       check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)
        with text.open("rb") as stream:
            markers = re.findall(rb"#(?:DIV/0!|VALUE!|REF!|NUM!|NAME[?]|NULL!)|Err:[0-9]{3}", stream.read(1_000_000))
        if markers:
            errors.append("Rendered formula error: " + markers[0].decode("ascii"))
    return {"kind": kind, "pageCount": count, "structure": structure, "errors": errors,
            "renderedPages": samples, "blankSamples": blank}

def parse(path, options):
    if options["action"] == "media":
        from media import read_media
        return read_media(path, options)
    with path.open("rb") as stream:
        signature = stream.read(1024)
    if b"%PDF-" in signature:
        if path.stat().st_size > MAX_PDF:
            raise ValueError("The PDF exceeds the parsing budget.")
        if options["action"] == "verify":
            return verify_document(path, "pdf")
        return pdf(path, options)
    if path.stat().st_size > MAX_FILE:
        raise ValueError("The Office file exceeds the parsing budget.")
    if not zipfile.is_zipfile(path):
        raise ValueError("The content is not a PDF or supported Office document.")
    with zipfile.ZipFile(path) as archive:
        members = archive.infolist()
        if len(members) > 2500 or sum(item.file_size for item in members) > 96 * 1024 * 1024:
            raise ValueError("The Office archive exceeds the parsing budget.")
        names = set(archive.namelist())
    kind = next((part for part in ("word/document.xml", "xl/workbook.xml", "ppt/presentation.xml") if part in names), None)
    if not kind:
        raise ValueError("Unsupported Office format.")
    extension = {"word/document.xml": ".docx", "xl/workbook.xml": ".xlsx", "ppt/presentation.xml": ".pptx"}[kind]
    office = path.with_suffix(extension)
    path.rename(office)
    if options["action"] == "preview":
        return office_preview(office)
    if options["action"] == "verify":
        if extension not in (".docx", ".xlsx"):
            raise ValueError("Unsupported output format.")
        return verify_document(office, extension[1:])
    if options["action"] in ("image", "region"):
        raise ValueError("Image extraction currently accepts PDF files.")
    return {"word/document.xml": word, "xl/workbook.xml": excel, "ppt/presentation.xml": slides}[kind](office, options)

if __name__ == "__main__":
    # Keep native libraries and their child processes within the container's limits.
    resource.setrlimit(resource.RLIMIT_FSIZE, (MAX_FILE, MAX_FILE))
    resource.setrlimit(resource.RLIMIT_CPU, (20, 22))
    try:
        output = parse(Path(sys.argv[1]), json.loads(sys.argv[2]))
        if isinstance(output, Path):
            os.write(1, b'PDF\n')
            with output.open('rb') as stream:
                while chunk := stream.read(65536):
                    sys.stdout.buffer.write(chunk)
        else:
            if json.loads(sys.argv[2])["action"] == "index" and len(output.get("items", [])) > 1200:
                output["items"] = output["items"][:1200]
                output["partial"] = True
            print(json.dumps(output, ensure_ascii=False, default=str))
    except (ValueError, IndexError, KeyError, subprocess.SubprocessError, OSError):
        print(json.dumps({"error": "The requested document format or location could not be processed within its limits."}))
