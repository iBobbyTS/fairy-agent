from importlib.metadata import version
import json
import platform
import subprocess


TOOLS = {
    "bash": "--version",
    "clang": "--version",
    "curl": "--version",
    "exiftool": "-ver",
    "ffmpeg": "-version",
    "ffprobe": "-version",
    "file": "--version",
    "git": "--version",
    "pip": "--version",
    "jq": "--version",
    "llvm-objdump": "--version",
    "make": "--version",
    "objdump": "--version",
    "pdfimages": "-v",
    "pdffonts": "-v",
    "pdfinfo": "-v",
    "pdftoppm": "-v",
    "pdftotext": "-v",
    "qpdf": "--version",
    "readelf": "--version",
    "rg": "--version",
    "tar": "--version",
    "xz": "--version",
    "zstd": "--version",
}
PYTHON_LIBRARIES = (
    "numpy", "openpyxl", "pandas", "Pillow", "pypdf", "python-docx", "python-pptx", "reportlab", "tifffile"
)


def tool_versions():
    versions = {}
    for tool, flag in TOOLS.items():
        result = subprocess.run(
            [tool, flag], check=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=10
        )
        versions[tool] = result.stdout.splitlines()[0]
    return versions


if __name__ == "__main__":
    print(json.dumps({
        "tools": tool_versions(),
        "python": platform.python_version(),
        "python_libraries": {name: version(name) for name in PYTHON_LIBRARIES},
    }, indent=2, sort_keys=True))
