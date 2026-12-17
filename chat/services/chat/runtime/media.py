"""Read one bounded sample in the offline document worker. Never accept URLs or playlists."""
import base64
import json
import math
import subprocess
from pathlib import Path

MODEL = Path("/opt/parser/ggml-tiny.bin")
WINDOW = 30
# Restrict the input to self-contained containers (no manifests, subtitles or concat scripts).
FORMATS = "mov,matroska,webm,avi,asf,flv,mpeg,mpegts,ogg,wav,flac,mp3,aac,aiff,amr,ac3,opus,au,caf,gif,image2,image2pipe,png_pipe,jpeg_pipe,webp_pipe,bmp_pipe,tiff_pipe,ico"


def invoke(tool, args):
    return subprocess.check_output([tool, "-v", "error", "-protocol_whitelist", "file",
                                    "-format_whitelist", FORMATS, "-threads", "1", *args],
                                   timeout=7, stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def speech(samples):
    import numpy as np
    from pywhispercpp.model import Model

    if not MODEL.is_file():
        raise ValueError("Offline speech model missing.")
    audio = np.frombuffer(samples, dtype="<i2").astype(np.float32) / 32768
    if not len(audio) or np.max(np.abs(audio)) < 0.0001:
        return ""
    model = Model(str(MODEL), n_threads=1, language="auto", print_progress=False, print_realtime=False,
                  print_timestamps=False, no_context=True, temperature_inc=0.0)
    return "".join(segment.text for segment in model.transcribe(audio)).strip()[:12000]


def read_media(path, options):
    kind = options["kind"]
    start = options.get("atSeconds", 0)
    if kind not in ("audio", "video", "image") or type(start) not in (int, float) or not 0 <= start <= 86400:
        raise ValueError("Invalid media sample.")
    info = json.loads(invoke("ffprobe", ["-show_entries",
        "format=duration:stream=codec_type,codec_name,width,height,channels,sample_rate:stream_disposition=attached_pic",
        "-of", "json", "-i", str(path)]))
    streams = info.get("streams", [])
    audio = next((s for s in streams if s["codec_type"] == "audio"), None)
    video = next((s for s in streams if s["codec_type"] == "video" and not s.get("disposition", {}).get("attached_pic")), None)
    if not (audio or video):
        raise ValueError("No readable media streams.")
    result = {"media": kind, "atSeconds": start, "streams": [s for s in (audio, video) if s]}
    duration = float(info.get("format", {}).get("duration", 0))
    if math.isfinite(duration) and duration > 0:
        result["durationSeconds"] = duration
        if start >= duration:
            raise ValueError("Sample past end of media.")
    source = [*(["-ss", str(start)] if start else []), "-i", str(path), "-threads", "1"]
    if video and kind != "audio":
        visual = options.get("visual") is True
        ocr = options.get("ocr", not visual)
        if visual or ocr:
            if video["width"] * video["height"] > 40000000:
                raise ValueError("Image exceeds pixel budget.")
            frame = invoke("ffmpeg", [*source, "-map", "0:V:0", "-frames:v", "1", "-vf",
                "scale=min(1400\\,iw):min(1400\\,ih):force_original_aspect_ratio=decrease,format=rgb24",
                "-c:v", "png", "-f", "image2pipe", "pipe:1"])
            if not frame:
                raise ValueError("No frame at requested time.")
            if visual:
                result["image"] = base64.b64encode(frame).decode("ascii")
            if ocr:
                result["frameText"] = subprocess.check_output(
                    ["tesseract", "stdin", "stdout", "-l", "eng+chi_sim"], input=frame,
                    stderr=subprocess.DEVNULL, timeout=6).decode().strip()[:12000]
        if not visual:
            result["visualUnavailable"] = "Choose an image-capable model to inspect pixels."
    if options.get("transcribe", kind == "audio"):
        if not audio:
            result["speechUnavailable"] = "No audio track."
        else:
            samples = invoke("ffmpeg", [*source, "-map", "0:a:0", "-t", str(WINDOW),
                                        "-ac", "1", "-ar", "16000", "-f", "s16le", "pipe:1"])
            result["transcript"] = speech(samples)
            result["sampleSeconds"] = len(samples) / 32000
            result["nextSeconds"] = start + WINDOW if (duration > start + WINDOW or
                (not duration and len(samples) >= WINDOW * 32000)) else None
    return result
