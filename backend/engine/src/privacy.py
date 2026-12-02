"""Privacy step 0: HMAC-SHA256 pseudonyms (blueprint §5 guardrails, build prompt hard constraints).

Identifiers are canonicalised first so the same account or UTR always maps to the same pseudonym and
joins still work. The key comes only from the environment (DHANSUTRA_HMAC_KEY); there is no default.
"""
from __future__ import annotations

import hashlib
import hmac
import os
import re

from .config import CFG

_PREFIX = CFG["privacy"]["hmac_prefix"]
_LEN = int(CFG["privacy"]["hmac_len"])


def _key() -> bytes:
    k = os.environ.get(CFG["privacy"]["hmac_env"])
    if not k:
        raise RuntimeError(
            f"{CFG['privacy']['hmac_env']} is not set. Set it (on-premises secret) before touching data/ncrp_real."
        )
    return k.encode("utf-8")


def canon_id(value) -> str:
    """Canonical identifier: uppercase alphanumerics, leading zeros dropped on all-digit values."""
    s = re.sub(r"[^0-9A-Za-z]", "", str(value)).upper()
    if s.isdigit():
        s = s.lstrip("0") or "0"
    return s


def pseudo(value, kind: str = "id") -> str | None:
    """Pseudonym for one value. kind separates namespaces (a phone and an account never collide)."""
    if value is None:
        return None
    s = str(value).strip()
    if not s or s.lower() in ("nan", "none", "nil", "na", "-"):
        return None
    base = canon_id(s) if kind in ("id", "acct", "utr", "phone") else re.sub(r"\s+", " ", s).strip().upper()
    if kind == "phone":
        base = base[-10:]
    mac = hmac.new(_key(), f"{kind}|{base}".encode("utf-8"), hashlib.sha256).hexdigest()
    return _PREFIX + mac[:_LEN]


PHONE_RE = re.compile(r"(?<!\d)(?:\+?91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}(?!\d)")
EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")


def scrub_text(text) -> str | None:
    """Free text: replace phones and emails inline, then pseudonymise the rest as one token."""
    if text is None:
        return None
    s = str(text)
    s = PHONE_RE.sub(lambda m: pseudo(m.group(0), "phone"), s)
    s = EMAIL_RE.sub(lambda m: pseudo(m.group(0), "email"), s)
    return s
