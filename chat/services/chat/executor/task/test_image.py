"""Checks run inside the built executor task image for document tooling.

Mount this file read-only into the image and invoke it with the built image:
    python3 -I -B /tests/test_image.py --artifacts /work/image-validation

Without --artifacts, intermediate files stay in a temporary directory and are
removed. Outside the executor image the checks are skipped so normal host test
discovery remains usable.
"""

import argparse
import importlib
import importlib.metadata
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

IMAGE_ROOT = Path("/opt/chat-executor")
IN_IMAGE = (IMAGE_ROOT / "capabilities.json").is_file()
ARTIFACT_DIR = None


def execute(*command, timeout=90, check=True, text=True):
    return subprocess.run(
        [str(part) for part in command], check=check, capture_output=True, text=text, timeout=timeout
    )


class ImageTest(unittest.TestCase):
    def setUp(self):
        if ARTIFACT_DIR is None:
            temporary = tempfile.TemporaryDirectory(prefix="task-image-test-")
            self.addCleanup(temporary.cleanup)
            self.directory = Path(temporary.name)
        else:
            self.directory = ARTIFACT_DIR / self._testMethodName.removeprefix("test_")
            self.directory.mkdir(parents=True, exist_ok=True)

    def cjk_font(self):
        matched = execute(
            "fc-match", "-f", "%{file}\n%{index}\n%{family}\n", "Noto Sans CJK SC"
        ).stdout.splitlines()
        self.assertGreaterEqual(len(matched), 3)
        font_path = Path(matched[0])
        self.assertTrue(font_path.is_file(), font_path)
        self.assertIn("Noto Sans CJK", matched[2])
        return font_path, int(matched[1])

    def chinese_png(self, name="chinese.png"):
        from PIL import Image, ImageChops, ImageDraw, ImageFont

        font_path, face_index = self.cjk_font()
        font = ImageFont.truetype(str(font_path), 32, index=face_index)
        text = "中文文档复核"
        self.assertGreater(font.getbbox(text)[2] - font.getbbox(text)[0], 50)
        picture = Image.new("RGB", (420, 120), "white")
        ImageDraw.Draw(picture).text((16, 24), text, font=font, fill="black")
        blank = Image.new("RGB", picture.size, "white")
        bounds = ImageChops.difference(picture, blank).getbbox()
        self.assertIsNotNone(bounds, "Pillow rendered no Chinese glyphs with the matched font")
        target = self.directory / name
        picture.save(target)
        return target


@unittest.skipUnless(IN_IMAGE, "Run inside the built executor task image.")
class CapabilityManifestTests(ImageTest):
    def test_task_entrypoint_is_readable_but_not_owned_by_the_build_user(self):
        for name in ("runner.py", "capabilities.py", "file-guide.md"):
            with self.subTest(name=name):
                path = IMAGE_ROOT / name
                self.assertTrue(path.read_bytes())
                self.assertEqual(path.stat().st_uid, 0)
                self.assertEqual(path.stat().st_mode & 0o777, 0o644)

    def test_manifest_reflects_document_toolchain(self):
        manifest = json.loads((IMAGE_ROOT / "capabilities.json").read_text(encoding="utf-8"))
        for name in ("ffmpeg", "ffprobe", "pdfimages", "pdffonts", "pdfinfo", "pdftoppm", "pdftotext", "qpdf"):
            self.assertIsInstance(manifest["tools"].get(name), str, name)
            self.assertTrue(manifest["tools"][name], name)
        for name in ("python-docx", "python-pptx", "openpyxl", "Pillow", "pypdf", "reportlab"):
            recorded = manifest["python_libraries"].get(name)
            self.assertTrue(recorded, name)
            self.assertEqual(recorded, importlib.metadata.version(name), name)
        for module in ("docx", "pptx", "openpyxl", "PIL", "pypdf", "reportlab"):
            importlib.import_module(module)


@unittest.skipUnless(IN_IMAGE, "Run inside the built executor task image.")
class DocumentRoundTripTests(ImageTest):
    def test_docx_create_modify_and_reopen(self):
        from docx import Document
        from docx.shared import Inches

        picture = self.chinese_png()
        path = self.directory / "chinese-report.docx"
        document = Document()
        document.add_heading("中文季度报告", level=1)
        document.add_paragraph("原文：待复核的交付物。")
        table = document.add_table(rows=2, cols=2)
        for row, values in enumerate((("阶段", "结果"), ("编辑", "原始"))):
            for column, value in enumerate(values):
                table.cell(row, column).text = value
        document.add_picture(str(picture), width=Inches(2))
        document.save(path)

        reopened = Document(path)
        self.assertEqual(reopened.paragraphs[0].text, "中文季度报告")
        self.assertIn("原文：待复核的交付物。", [paragraph.text for paragraph in reopened.paragraphs])
        self.assertEqual([cell.text for cell in reopened.tables[0].rows[1].cells], ["编辑", "原始"])
        self.assertEqual(len(reopened.inline_shapes), 1)

        reopened.paragraphs[1].text = "修改：已复核的交付物。"
        reopened.add_paragraph("新增：二次打开保留。")
        added = reopened.tables[0].add_row()
        added.cells[0].text = "复核"
        added.cells[1].text = "完成"
        reopened.save(path)

        final = Document(path)
        paragraphs = [paragraph.text for paragraph in final.paragraphs]
        self.assertIn("修改：已复核的交付物。", paragraphs)
        self.assertNotIn("原文：待复核的交付物。", paragraphs)
        self.assertIn("新增：二次打开保留。", paragraphs)
        self.assertEqual([cell.text for cell in final.tables[0].rows[2].cells], ["复核", "完成"])
        self.assertEqual(len(final.inline_shapes), 1)

    def test_pptx_create_modify_and_reopen(self):
        from pptx import Presentation
        from pptx.util import Inches

        picture = self.chinese_png()
        path = self.directory / "chinese-review.pptx"
        presentation = Presentation()
        slide = presentation.slides.add_slide(presentation.slide_layouts[1])
        slide.shapes.title.text = "中文演示：交付复核"
        body = slide.placeholders[1].text_frame
        body.text = "原始条目"
        body.add_paragraph().text = "待办事项"
        slide.notes_slide.notes_text_frame.text = "演讲者备注：中文"
        slide.shapes.add_picture(str(picture), Inches(1), Inches(3), width=Inches(2))
        presentation.save(path)

        reopened = Presentation(path)
        slide = reopened.slides[0]
        self.assertEqual(slide.shapes.title.text, "中文演示：交付复核")
        self.assertEqual([paragraph.text for paragraph in slide.placeholders[1].text_frame.paragraphs], ["原始条目", "待办事项"])
        self.assertEqual(slide.notes_slide.notes_text_frame.text, "演讲者备注：中文")
        self.assertEqual(len(slide.shapes), 3)

        slide.shapes.title.text = "中文演示：复核完成"
        body = slide.placeholders[1].text_frame
        body.paragraphs[0].text = "已修改条目"
        body.add_paragraph().text = "新增条目"
        note = slide.shapes.add_textbox(Inches(1), Inches(5), Inches(4), Inches(1))
        note.text_frame.text = "新增文本框：中文"
        reopened.save(path)

        final = Presentation(path)
        slide = final.slides[0]
        self.assertEqual(slide.shapes.title.text, "中文演示：复核完成")
        self.assertEqual(
            [paragraph.text for paragraph in slide.placeholders[1].text_frame.paragraphs],
            ["已修改条目", "待办事项", "新增条目"],
        )
        self.assertTrue(any(shape.has_text_frame and shape.text_frame.text == "新增文本框：中文" for shape in slide.shapes))
        self.assertEqual(slide.notes_slide.notes_text_frame.text, "演讲者备注：中文")
        self.assertEqual(len(slide.shapes), 4)

    def test_xlsx_create_modify_and_reopen(self):
        from openpyxl import Workbook, load_workbook
        from openpyxl.drawing.image import Image as SpreadsheetImage

        picture = self.chinese_png()
        path = self.directory / "chinese-ledger.xlsx"
        workbook = Workbook()
        sheet = workbook.active
        sheet.title = "交付台账"
        sheet.append(["文件", "状态", "数量"])
        sheet.append(["中文报告", "原始", 1])
        sheet.add_image(SpreadsheetImage(str(picture)), "E2")
        workbook.save(path)

        reopened = load_workbook(path)
        sheet = reopened.active
        self.assertEqual(sheet.title, "交付台账")
        self.assertEqual([cell.value for cell in sheet[2]], ["中文报告", "原始", 1])
        self.assertEqual(len(sheet._images), 1)

        sheet["B2"] = "已修改"
        sheet["C2"] = 2
        sheet.append(["补充报告", "新增", 3])
        reopened.save(path)

        final = load_workbook(path)
        sheet = final.active
        self.assertEqual([cell.value for cell in sheet[2]], ["中文报告", "已修改", 2])
        self.assertEqual([cell.value for cell in sheet[3]], ["补充报告", "新增", 3])
        self.assertEqual(len(sheet._images), 1)

    def test_pdf_create_tools_and_rewrite(self):
        from pypdf import PdfReader, PdfWriter
        from reportlab.pdfbase import pdfmetrics
        from reportlab.pdfbase.cidfonts import UnicodeCIDFont
        from reportlab.pdfgen import canvas

        picture = self.chinese_png()
        path = self.directory / "chinese-document.pdf"
        pdfmetrics.registerFont(UnicodeCIDFont("STSong-Light"))
        document = canvas.Canvas(str(path))
        document.setFont("STSong-Light", 20)
        document.drawString(72, 760, "中文 PDF 文档")
        document.drawImage(str(picture), 72, 560, width=300, height=86, mask="auto")
        document.showPage()
        document.setFont("STSong-Light", 16)
        document.drawString(72, 760, "第二页：复核记录")
        document.save()

        info = execute("pdfinfo", path).stdout
        self.assertRegex(info, r"(?m)^Pages:\s+2$")
        text = execute("pdftotext", path, "-").stdout
        self.assertIn("中文", text)
        fonts = execute("pdffonts", path).stdout
        self.assertIn("STSong-Light", fonts)
        images = execute("pdfimages", "-list", path).stdout
        self.assertRegex(images, r"(?m)^\s*1\s+\d+\s+image\s+")

        prefix = self.directory / "rendered"
        execute("pdftoppm", "-f", "1", "-singlefile", "-png", "-r", "72", path, prefix)
        from PIL import Image, ImageChops

        preview = Image.open(prefix.with_suffix(".png")).convert("RGB")
        self.assertGreater(preview.width, 100)
        bounds = ImageChops.difference(preview, Image.new("RGB", preview.size, "white")).getbbox()
        self.assertIsNotNone(bounds, "The rendered PDF page is blank")

        linear = self.directory / "linearized.pdf"
        execute("qpdf", "--linearize", path, linear)
        execute("qpdf", "--check", linear)
        self.assertRegex(execute("pdfinfo", linear).stdout, r"(?m)^Pages:\s+2$")

        reader = PdfReader(str(path))
        self.assertEqual(len(reader.pages), 2)
        writer = PdfWriter()
        for page in reader.pages:
            writer.add_page(page)
        writer.add_metadata({"/Title": "中文复核记录"})
        rewritten = self.directory / "rewritten.pdf"
        writer.write(rewritten)
        again = PdfReader(str(rewritten))
        self.assertEqual(len(again.pages), 2)
        self.assertEqual(again.metadata.title, "中文复核记录")
        execute("qpdf", "--check", rewritten)

    def test_ffmpeg_ffprobe_and_chinese_font(self):
        from PIL import Image

        family = execute("fc-list", ":lang=zh", "family").stdout
        self.assertIn("Noto Sans CJK SC", family)
        font_path, _ = self.cjk_font()
        video = self.directory / "chinese-video.mp4"
        execute(
            "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
            "-f", "lavfi", "-i", "color=c=white:s=320x180:r=10:d=1",
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=1",
            "-vf", f"drawtext=fontfile={font_path}:text='中文 视频':fontcolor=black:fontsize=28:x=20:y=70",
            "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", video,
        )
        probe = json.loads(execute(
            "ffprobe", "-v", "error", "-show_entries", "stream=codec_type,codec_name,width,height",
            "-show_entries", "format=duration", "-of", "json", video,
        ).stdout)
        streams = {stream["codec_type"]: stream for stream in probe["streams"]}
        self.assertEqual(streams["video"]["codec_name"], "h264")
        self.assertEqual((streams["video"]["width"], streams["video"]["height"]), (320, 180))
        self.assertEqual(streams["audio"]["codec_name"], "aac")
        self.assertGreater(float(probe["format"]["duration"]), 0.5)
        frame = self.directory / "frame.png"
        execute("ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-ss", "0.5", "-i", video, "-frames:v", "1", frame)
        with Image.open(frame) as picture:
            self.assertEqual(picture.size, (320, 180))
            self.assertLess(picture.convert("L").getextrema()[0], 128, "Chinese drawtext did not render")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--artifacts", type=Path, help="Retain generated fixtures and files in this directory.")
    arguments, remaining = parser.parse_known_args()
    if arguments.artifacts is not None:
        ARTIFACT_DIR = arguments.artifacts.resolve()
    sys.argv = [sys.argv[0], *remaining]
    unittest.main(verbosity=2)
