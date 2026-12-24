"""Parser regressions. Run with the documents image dependencies, from services/chat."""
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from docx import Document
from openpyxl import Workbook
from pypdf import PdfWriter

from runtime import documents


class DocumentVerification(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.file = Path(directory.name) / "input"

    def pdf(self, path):
        pdf = PdfWriter()
        for _ in range(3):
            pdf.add_blank_page(width=600, height=800)
        pdf.write(path)
        return path

    def check_output(self):
        return documents.parse(self.file, {"action": "verify"})

    def test_pdf_rasterizes_first_and_last_pages(self):
        self.pdf(self.file)
        report = self.check_output()
        self.assertEqual(report["pageCount"], 3)
        self.assertEqual(report["renderedPages"], [1, 3])
        self.assertEqual(report["blankSamples"], [1, 3])
        self.assertEqual(report["structure"]["firstPagePoints"], [600, 800])

    def test_word_counts_typeset_pages_not_paragraphs_or_explicit_breaks(self):
        doc = Document()
        doc.add_paragraph("One paragraph")
        doc.add_table(rows=1, cols=1)
        doc.save(self.file)
        with patch.object(documents, "office_preview", return_value=self.pdf(self.file.with_suffix(".pdf"))):
            report = self.check_output()
        self.assertEqual(report["kind"], "docx")
        self.assertEqual(report["structure"]["tables"], 1)
        self.assertEqual(report["structure"]["paragraphs"], 1)
        self.assertEqual(report["pageCount"], 3)

    def test_excel_reports_cell_errors_and_sheet_dimensions(self):
        book = Workbook()
        book.active["A1"] = "=1+1"
        book.create_sheet("Budget")["B2"] = "#REF!"
        book.save(self.file)
        with patch.object(documents, "office_preview", return_value=self.pdf(self.file.with_suffix(".pdf"))):
            report = self.check_output()
        self.assertEqual(report["kind"], "xlsx")
        self.assertEqual(report["structure"]["formulasScanned"], 1)
        self.assertEqual(report["structure"]["sheets"][1], {"name": "Budget", "rows": 2, "columns": 2})
        self.assertIn("Cell error at Budget!B2: #REF!", report["errors"])

    @unittest.skipUnless(shutil.which("libreoffice"), "Requires isolated LibreOffice renderer")
    def test_missing_chinese_font_checks_a_copy(self):
        from docx.oxml.ns import qn
        doc = Document()
        run = doc.add_paragraph().add_run("检查替代字体")
        run.font.name = "Arial"
        run._element.rPr.rFonts.set(qn("w:eastAsia"), "Not Installed Test CJK")
        doc.save(self.file)
        original = self.file.read_bytes()
        result = self.check_output()
        self.assertEqual(result["structure"]["fontProbe"]["pageCount"], 1)
        self.assertEqual(original, self.file.with_suffix(".docx").read_bytes())

    @unittest.skipUnless(shutil.which("libreoffice"), "Requires isolated LibreOffice renderer")
    def test_word_actual_page_break(self):
        doc = Document()
        doc.add_paragraph("Page one")
        doc.add_page_break()
        doc.add_paragraph("Page two")
        doc.save(self.file)
        report = self.check_output()
        self.assertEqual(report["pageCount"], 2)
        self.assertEqual(report["blankSamples"], [])

    @unittest.skipUnless(shutil.which("libreoffice"), "Requires isolated LibreOffice renderer")
    def test_excel_rendered_formula_error_without_cached_value(self):
        book = Workbook()
        book.active["A1"] = "=1/0"
        book.active.column_dimensions["A"].width = 24
        book.save(self.file)
        report = self.check_output()
        self.assertEqual(report["pageCount"], 1)
        self.assertIn("Rendered formula error: #DIV/0!", report["errors"])
