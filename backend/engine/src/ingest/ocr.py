"""M1 OCR for image-only PDFs (trap 6): render at 300 dpi, deskew, OCR to word boxes, then the same
table builder as text PDFs. Primary engine PaddleOCR (PP-OCRv5); runner-up Tesseract 5 with a digits-only
second pass on numeric columns. Results are cached per (file SHA-256, engine) because OCR is slow on CPU.
"""
from __future__ import annotations

import json
import os
from pathlib import Path

import numpy as np

from ..config import CFG, WORK
from ..evidence import sha256_file
from .readers import RawTable, Word, table_from_words

DPI = int(CFG["ingest"]["ocr_dpi"])
PT_PER_PX = 72.0 / DPI
_PADDLE = None


def render_pages(p: Path) -> list[np.ndarray]:
    import pymupdf

    out = []
    with pymupdf.open(p) as d:
        for pg in d:
            pix = pg.get_pixmap(dpi=DPI, colorspace=pymupdf.csGRAY)
            out.append(np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.height, pix.width).copy())
    return out


def deskew(img: np.ndarray) -> tuple[np.ndarray, float]:
    """Projection-profile deskew: the angle in [−3°, 3°] that makes row ink sums most peaked."""
    import cv2

    small = cv2.resize(img, None, fx=0.25, fy=0.25)
    ink = (small < 160).astype(np.float32)
    best, best_a = -1.0, 0.0
    h, w = ink.shape
    for a in np.arange(-3.0, 3.01, 0.1):
        m = cv2.getRotationMatrix2D((w / 2, h / 2), a, 1.0)
        rot = cv2.warpAffine(ink, m, (w, h), flags=cv2.INTER_NEAREST)
        score = float(np.var(rot.sum(axis=1)))
        if score > best:
            best, best_a = score, float(a)
    if abs(best_a) < 0.05:
        return img, 0.0
    H, W = img.shape
    m = cv2.getRotationMatrix2D((W / 2, H / 2), best_a, 1.0)
    return cv2.warpAffine(img, m, (W, H), flags=cv2.INTER_CUBIC, borderValue=255), best_a


def _paddle():
    global _PADDLE
    if _PADDLE is None:
        os.environ.setdefault("PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK", "True")
        from paddleocr import PaddleOCR

        # oneDNN is disabled: paddle 3.3 on Windows fails in the oneDNN executor for PP-OCRv5
        _PADDLE = PaddleOCR(use_doc_orientation_classify=False, use_doc_unwarping=False,
                            use_textline_orientation=False, text_detection_model_name="PP-OCRv5_mobile_det",
                            text_recognition_model_name="en_PP-OCRv5_mobile_rec", enable_mkldnn=False)
    return _PADDLE


def ocr_paddle(img: np.ndarray, page: int) -> list[Word]:
    import cv2

    res = _paddle().predict(cv2.cvtColor(img, cv2.COLOR_GRAY2BGR))[0]
    words = []
    for txt, box, sc in zip(res["rec_texts"], res["rec_boxes"], res["rec_scores"]):
        x0, y0, x1, y1 = [float(v) for v in box]
        # Paddle returns phrases; split on spaces keeping proportional x so column gutters still work
        parts = str(txt).split(" ")
        total = max(1, len(str(txt)))
        cx = x0
        for part in parts:
            if not part:
                cx += (x1 - x0) / total
                continue
            wpx = (x1 - x0) * len(part) / total
            words.append(Word(part, cx * PT_PER_PX, (cx + wpx) * PT_PER_PX, ((y0 + y1) / 2) * PT_PER_PX, page,
                              float(sc)))
            cx += wpx + (x1 - x0) / total
    return words


def ocr_tesseract(img: np.ndarray, page: int) -> list[Word]:
    import pytesseract

    d = pytesseract.image_to_data(img, config="--psm 6", output_type=pytesseract.Output.DICT)
    words = []
    for i, t in enumerate(d["text"]):
        t = (t or "").strip()
        if not t:
            continue
        x0, y0, w, h = d["left"][i], d["top"][i], d["width"][i], d["height"][i]
        words.append(Word(t, x0 * PT_PER_PX, (x0 + w) * PT_PER_PX, (y0 + h / 2) * PT_PER_PX, page,
                          max(0.0, float(d["conf"][i])) / 100))
    return words


def _tesseract_digit_pass(img: np.ndarray, words: list[Word], page: int, numeric_spans: list[tuple[float, float]]):
    """Re-OCR numeric column strips with a digits-only whitelist and swap them in (runner-up refinement)."""
    import pytesseract

    out = [w for w in words if not any(a - 2 <= (w.x0 + w.x1) / 2 <= b + 2 for a, b in numeric_spans)]
    for a, b in numeric_spans:
        x0, x1 = max(0, int((a - 6) / PT_PER_PX)), min(img.shape[1], int((b + 6) / PT_PER_PX))
        strip = img[:, x0:x1]
        d = pytesseract.image_to_data(strip, config="--psm 6 -c tessedit_char_whitelist=0123456789,.-/:",
                                      output_type=pytesseract.Output.DICT)
        for i, t in enumerate(d["text"]):
            t = (t or "").strip()
            if not t:
                continue
            l, tp, w, h = d["left"][i] + x0, d["top"][i], d["width"][i], d["height"][i]
            out.append(Word(t, l * PT_PER_PX, (l + w) * PT_PER_PX, (tp + h / 2) * PT_PER_PX, page,
                            max(0.0, float(d["conf"][i])) / 100))
    return out


def _cache_path(sha: str, engine: str) -> Path:
    d = WORK / "ocr_cache"
    d.mkdir(parents=True, exist_ok=True)
    return d / f"{sha}_{engine}.json"


def ocr_words(p: Path, engine: str = "paddle", progress=None) -> tuple[list[Word], dict]:
    sha = sha256_file(p)
    cp = _cache_path(sha, engine)
    if cp.exists():
        data = json.loads(cp.read_text())
        return [Word(**w) for w in data["words"]], data["info"]
    pages = render_pages(p)
    words: list[Word] = []
    angles = []
    for i, img in enumerate(pages, 1):
        img, ang = deskew(img)
        angles.append(ang)
        if engine == "paddle":
            ws = ocr_paddle(img, i)
        else:
            ws = ocr_tesseract(img, i)
            # numeric columns: everything right of the narration area that is mostly digits
            nums = [w for w in ws if sum(ch.isdigit() for ch in w.text) >= max(3, len(w.text) // 2)]
            if nums:
                xs = sorted({round(((w.x0 + w.x1) / 2) / 20) * 20 for w in nums if w.x0 > img.shape[1] * PT_PER_PX * 0.45})
                spans = []
                for x in xs:
                    if spans and x - spans[-1][1] <= 30:
                        spans[-1] = (spans[-1][0], x + 20)
                    else:
                        spans.append((x - 40, x + 20))
                ws = _tesseract_digit_pass(img, ws, i, spans)
        words += ws
        if progress:
            progress({"type": "progress", "stage": "ocr", "done": i, "total": len(pages)})
    info = {"engine": engine, "pages": len(pages), "deskew_deg": angles, "dpi": DPI}
    cp.write_text(json.dumps({"words": [w.__dict__ for w in words], "info": info}))
    return words, info


def read_pdf_ocr(p: Path, engine: str | None = None, progress=None) -> RawTable:
    engine = engine or "paddle"
    try:
        words, info = ocr_words(p, engine, progress)
    except Exception as e:  # Paddle missing or broken: fall back to the runner-up, never stop the case
        if engine != "paddle":
            raise
        words, info = ocr_words(p, "tesseract", progress)
        info["fallback_reason"] = f"paddle failed: {e!r}"[:300]
    t = table_from_words(p, "pdf_ocr", words, ocr_engine=info["engine"])
    t.warnings.append(f"OCR {info['engine']} at {info['dpi']} dpi, deskew {info['deskew_deg']}")
    if info.get("fallback_reason"):
        t.warnings.append(info["fallback_reason"])
    return t
