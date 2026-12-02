"""Per-run inputs for cases built from uploaded files (app integration, Teammate A, 2026-11-29).

The demo cases (CASE-A, CASE-B in case.py) read the lawful replies from data/ps05_sample/. A case created in the
app instead sends its own files in the analyze body (`files`); the lawful replies among them are made visible to
the loaders (context.load_kyc, correlate.events, infra.lawful_replies) through `lawful(kind)` for the duration of
that run only. Runs that use a context are serialised by LOCK, so two cases never see each other's replies.
"""
from __future__ import annotations

import threading
from contextlib import contextmanager
from pathlib import Path

from .config import SAMPLE

LOCK = threading.RLock()
REPLY_KINDS = ("bank_kyc", "bank_login", "isp_cgnat", "hosting", "registrar")

_LAW = SAMPLE / "06_lawful_responses_SIMULATED"
_SAMPLE_REPLIES = {
    "bank_kyc": [_LAW / "bank_kyc_demo_response.csv"],
    "bank_login": [_LAW / "bank_login_logs_demo_response.csv"],
    "isp_cgnat": [_LAW / "isp_cgnat_demo_response.csv"],
    "hosting": [_LAW / "hosting_NimbusCloud_demo_response.txt"],
    "registrar": [_LAW / "registrar_NameSilo_demo_response.txt"],
}

_active: dict[str, list[Path]] | None = None


def lawful(kind: str) -> list[Path]:
    """Reply files of one kind for the current run: the uploaded ones, or the sample ones outside a context."""
    src = _SAMPLE_REPLIES if _active is None else _active
    return [p for p in src.get(kind, []) if p.exists()]


@contextmanager
def replies(files: dict[str, list[Path]]):
    global _active
    with LOCK:
        prev, _active = _active, {k: list(v) for k, v in files.items()}
        try:
            yield
        finally:
            _active = prev
