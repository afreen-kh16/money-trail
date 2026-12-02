"""M2 narration extractor (blueprint §3, Phase 3): regex grammar per bank and channel first; a linear-chain
CRF (sklearn-crfsuite) BIO tagger for anything the grammar misses.
Entities: CHANNEL, UTR, NAME, VPA, IFSC, ACCT_MASK, BANK, PURPOSE (+ ATM id, cheque no for exits).
"""
from __future__ import annotations

import re
from functools import lru_cache

import joblib

from ..config import MODELS, SEED
from .values import canon_utr

LABELS = ["CHANNEL", "UTR", "NAME", "VPA", "IFSC", "ACCT_MASK", "BANK", "PURPOSE"]
IFSC = r"[A-Z]{4}0[A-Z0-9]{6}"
SWIFT = r"[A-Z]{6}[A-Z0-9]{2}(?:[A-Z0-9]{3})?"
UTR_ANY = r"(?:\d{12}|0{4}\d{12}|[A-Z]{4}N\d{11}|[A-Z]{4}R\d{17})"
VPA = r"[A-Za-z0-9._-]+@[A-Za-z]+"
MASK = r"X{2,}\d{3,4}"

G = lambda s: re.compile(s, re.I)  # noqa: E731
GRAMMAR: dict[str, list[re.Pattern]] = {
    "SBI": [
        G(rf"^(?:BY|TO) TRANSFER-(?P<channel>IMPS)/(?P<utr>\d{{12}})/(?P<name>[^/]*)/(?P<acct_mask>{MASK})-?$"),
        G(rf"^(?:BY|TO) TRANSFER-(?P<channel>UPI)/(?:CR|DR)/(?P<utr>\d{{12}})/(?P<name>[^/]*)/(?P<bank>[A-Z]{{4}})/(?P<vpa>{VPA})/(?P<purpose>[^/]*?)-?$"),
        G(rf"^(?:BY|TO) TRANSFER-(?P<channel>NEFT|RTGS)\*(?P<ifsc>{IFSC})\*(?P<utr>{UTR_ANY})\*(?P<name>.*?)\s*-?$"),
        G(r"^(?P<channel>CASH WITHDRAWAL SELF-CHQ)\s*NO\s*(?P<chq>\d+)$"),
        G(r"^(?P<channel>ATM WDL)\s+(?P<atm>[A-Z]{3}\d{4})\s*(?P<place>.*)$"),
    ],
    "HDFC": [
        G(rf"^(?P<channel>IMPS)-(?P<utr>{UTR_ANY})-(?P<name>.*?)-(?P<bank>[A-Z]{{4}})-(?P<acct_mask>{MASK})-(?P<purpose>.*)$"),
        G(rf"^(?P<channel>UPI)-(?P<name>.*?)-(?P<vpa>{VPA})-(?P<ifsc>{IFSC})-(?P<utr>{UTR_ANY})-(?P<purpose>.*)$"),
        G(rf"^(?P<channel>NEFT) (?:DR|CR)-(?P<ifsc>{IFSC})-(?P<name>.*?)-NETBANK, MUM-(?P<utr>{UTR_ANY})-(?P<purpose>.*)$"),
        G(rf"^(?P<channel>RTGS) (?:DR|CR)-(?P<ifsc>{IFSC}|{SWIFT})-(?P<name>.*?)-(?P<utr>[A-Z]{{4}}R\d{{17}})$"),
        G(r"^(?P<channel>NWD)-\S+-(?P<atm>[A-Z]{3}\d{4})-(?P<place>.*)$"),
    ],
    "ICICI": [
        G(r"^MMT/(?P<channel>IMPS)/(?P<utr>\d{12})/(?P<purpose>[^/]*)/(?P<name>[^/]*)/(?P<bank>[^/]*)$"),
        G(rf"^(?P<channel>UPI)/(?P<utr>\d{{12}})/(?P<purpose>[^/]*)/(?P<vpa>{VPA})/(?P<bank>[^/]*)$"),
        G(rf"^(?P<channel>NEFT|RTGS)-(?P<utr>{UTR_ANY})-(?P<name>.*?)-(?P<purpose>[^-]*)$"),
    ],
    "AXIS": [
        G(r"^(?P<channel>UPI|IMPS)/P2A/(?P<utr>\d{12})/(?P<name>[^/]*)/(?P<bank>[^/]*)/(?P<purpose>[^/]*)$"),
        G(r"^(?P<channel>UPI|IMPS)/P2A/(?P<utr>\d{12})/(?P<name>[^/]*)/(?P<purpose>[^/]*)$"),
        G(rf"^(?P<channel>NEFT|RTGS)/(?P<utr>{UTR_ANY})/(?P<name>[^/]*)/(?P<bank>[^/]*)$"),
    ],
    "KOTAK": [
        G(r"^(?P<channel>UPI)/(?P<name>[^/]*)/(?P<utr>\d{12})/(?P<purpose>[^/]*)$"),
        G(r"^(?P<channel>IMPS)-(?P<utr>\d{12})-(?P<name>.*?)-(?P<purpose>[^-]*)$"),
        G(rf"^(?P<channel>NEFT|RTGS) (?P<utr>{UTR_ANY}) (?P<name>.*)$"),
    ],
    "PNB": [
        G(rf"^(?P<channel>UPI):(?P<utr>\d{{12}}):(?P<vpa>{VPA}):(?P<name>.*?)\s*$"),
        G(r"^(?P<channel>IMPS):(?P<utr>\d{12}):(?P<name>.*?)\s*$"),
        G(rf"^(?P<channel>NEFT|RTGS)_(?:IN|OUT):(?P<utr>{UTR_ANY})/(?P<name>.*?)\s*$"),
        G(r"^(?P<channel>CASH/SELF/CHQ)\s*(?P<chq>\d+)$"),
        G(r"^(?P<channel>KYC) UPDATE.*$"),
    ],
    "BOB": [
        G(r"^(?P<channel>UPI|IMPS)/(?P<utr>\d{12})/(?P<name>[^/]*)/(?P<purpose>[^/]*)$"),
        G(r"^(?P<channel>UPI|IMPS)/(?P<utr>\d{12})/(?P<name>[^/]*)$"),
        G(rf"^(?P<channel>NEFT|RTGS)-(?P<utr>{UTR_ANY})-(?P<name>.*)$"),
        G(r"^(?P<channel>ATM/CASH WDL)/(?P<atm>[A-Z]{3}[0-9O]{4})/(?P<place>.*)$"),
    ],
}

CHANNEL_MAP = [("ATM", "ATM"), ("NWD", "ATM"), ("CASH WITHDRAWAL SELF", "CHEQUE"), ("CASH/SELF", "CHEQUE"),
               ("CHQ", "CHEQUE"), ("KYC", "KYC"), ("UPI", "UPI"), ("IMPS", "IMPS"), ("NEFT", "NEFT"),
               ("RTGS", "RTGS"), ("POS", "POS"), ("AEPS", "AEPS"), ("CASH", "CASH")]


def norm_channel(s: str | None) -> str:
    u = (s or "").upper()
    for k, v in CHANNEL_MAP:
        if k in u:
            return v
    return "OTHER"


LEGAL = r"\b(PVT|PRIVATE|LTD|LIMITED|LLP|INC|CO|CORP|COMPANY)\b\.?"


@lru_cache(maxsize=500_000)     # pure; called inside the linker's per-account loop
def canon_name(name: str | None) -> str | None:
    """Uppercase, drop M/S, punctuation and legal suffixes (blueprint Phase 3)."""
    if not name:
        return None
    s = name.upper()
    s = re.sub(r"^\s*M/?S\.?\s+", "", s)
    s = re.sub(r"\(DEMO\)", "", s)
    s = re.sub(LEGAL, "", s)
    s = re.sub(r"[^A-Z0-9 ]", " ", s)
    s = re.sub(r"\s+", " ", s).strip()
    return s or None


def _clean(d: dict) -> dict:
    out = {k: (v.strip() if isinstance(v, str) else v) for k, v in d.items() if v not in (None, "")}
    if out.get("utr"):
        out["utr"] = canon_utr(out["utr"])
    return out


def parse_grammar(text: str, bank: str | None) -> dict | None:
    t = re.sub(r"\s+", " ", str(text or "")).strip()
    banks = [bank] if bank in GRAMMAR else []
    banks += [b for b in GRAMMAR if b not in banks]
    for i, b in enumerate(banks):
        for rx in GRAMMAR[b]:
            m = rx.match(t)
            if m:
                d = _clean(m.groupdict())
                d["_source"] = f"grammar:{b}" + ("" if i == 0 and bank else ":other-bank")
                return d
        if i == 0 and bank:
            continue
    return None


# ------------------------------------------------------------------ CRF
TOKEN_RE = re.compile(r"[A-Za-z0-9._@&()']+|[/\-:*|,]")


def tokenize(text: str) -> list[tuple[str, int, int]]:
    return [(m.group(0), m.start(), m.end()) for m in TOKEN_RE.finditer(text)]


def _shape(t: str) -> str:
    s = re.sub(r"[A-Z]", "A", t)
    s = re.sub(r"[a-z]", "a", s)
    s = re.sub(r"\d", "9", s)
    return re.sub(r"(.)\1+", r"\1\1", s)


def token_features(toks: list[tuple[str, int, int]], i: int) -> dict:
    t = toks[i][0]
    u = t.upper()
    f = {
        "bias": 1.0, "u": u if len(u) <= 12 else u[:12], "shape": _shape(t), "len": min(len(t), 25),
        "isdigit": t.isdigit(), "isalpha": t.isalpha(), "has_at": "@" in t, "is_sep": t in "/-:*|,",
        "rrn": bool(re.fullmatch(r"0{0,4}\d{12}", t)), "neft": bool(re.fullmatch(r"[A-Z]{4}N\d{11}", u)),
        "rtgs": bool(re.fullmatch(r"[A-Z]{4}R\d{17}", u)), "ifsc": bool(re.fullmatch(IFSC, u)),
        "mask": bool(re.fullmatch(r"X{2,}\d{3,4}", u)), "chan": u in ("UPI", "IMPS", "NEFT", "RTGS", "ATM", "NWD", "MMT", "POS", "AEPS"),
        "bankword": u in ("BANK", "SBI", "PNB", "HDFC", "ICICI", "AXIS", "KOTAK", "BOB", "SBIN", "UTIB", "ICIC", "KKBK",
                         "PUNB", "BARB", "CNRB", "YESB", "IBKL", "FDRL", "AUBL", "INDB", "UBIN"),
        "pos": i / max(1, len(toks) - 1), "first": i == 0, "last": i == len(toks) - 1,
    }
    for off in (-2, -1, 1, 2):
        j = i + off
        if 0 <= j < len(toks):
            tj = toks[j][0]
            f[f"{off}:u"] = tj.upper()[:10]
            f[f"{off}:shape"] = _shape(tj)
            f[f"{off}:sep"] = tj in "/-:*|,"
        else:
            f[f"{off}:none"] = True
    return f


def spans_to_bio(text: str, spans: list) -> tuple[list, list[str]]:
    toks = tokenize(text)
    labels = []
    for tok, a, b in toks:
        lab = "O"
        for s, e, l in spans:
            if a >= s and b <= e:
                lab = ("B-" if not labels or not labels[-1].endswith(l) or a == s else "I-") + l
                break
        labels.append(lab)
    return toks, labels


def train_crf(n: int = 6000) -> dict:
    import sklearn_crfsuite

    from ..ingest.synth import random_narrations

    data = random_narrations(n, SEED)
    X, Y = [], []
    for txt, sp, _ in data:
        toks, labs = spans_to_bio(txt, sp)
        X.append([token_features(toks, i) for i in range(len(toks))])
        Y.append(labs)
    cut = int(0.85 * len(X))
    crf = sklearn_crfsuite.CRF(algorithm="lbfgs", c1=0.05, c2=0.05, max_iterations=150, all_possible_transitions=True)
    crf.fit(X[:cut], Y[:cut])
    from sklearn_crfsuite import metrics

    pred = crf.predict(X[cut:])
    f1 = metrics.flat_f1_score(Y[cut:], pred, average="weighted", labels=[l for l in crf.classes_ if l != "O"])
    crf.fit(X, Y)
    joblib.dump(crf, MODELS / "m2_crf.joblib")
    return {"synthetic_narrations": n, "holdout_token_f1": float(f1)}


_CRF = None


def crf_parse(text: str) -> dict:
    global _CRF
    if _CRF is None:
        p = MODELS / "m2_crf.joblib"
        if not p.exists():
            train_crf()
        _CRF = joblib.load(p)
    toks = tokenize(text)
    if not toks:
        return {}
    labs = _CRF.predict_single([token_features(toks, i) for i in range(len(toks))])
    ents: dict[str, str] = {}
    cur, start, end = None, 0, 0
    for (tok, a, b), lab in list(zip(toks, labs)) + [(("", len(text), len(text)), "O")]:
        typ = lab[2:] if lab != "O" else None
        if cur and (lab.startswith("B-") or typ != cur):
            ents.setdefault(cur.lower(), text[start:end])
            cur = None
        if typ and (lab.startswith("B-") or cur is None):
            cur, start = typ, a
        if typ:
            end = b
    out = _clean(ents)
    out["_source"] = "crf"
    return out


def parse_narration(text: str, bank: str | None = None) -> dict:
    """Grammar first, CRF for the rest. Returns raw entity strings + normalised channel."""
    d = parse_grammar(text, bank)
    if d is None:
        d = crf_parse(str(text or ""))
    d["channel_norm"] = norm_channel(d.get("channel") or text)
    if not d.get("atm"):
        m = re.search(r"\b([A-Z]{3}[0-9O]{4})\b", str(text or "").upper())
        if m and d["channel_norm"] == "ATM":
            d["atm"] = m.group(1)
    if d.get("atm"):
        d["atm"] = d["atm"][:3] + d["atm"][3:].replace("O", "0")
    return d


# ------------------------------------------------------------------ exit typing (trail stop rule)
EXIT_RULES = [
    ("cash_atm", re.compile(r"\bATM\b|\bNWD\b|CASH WDL", re.I)),
    ("self_cheque", re.compile(r"SELF[-/ ]?CHQ|CASH/SELF|CHQ PAID-SELF|SELF CHEQUE", re.I)),
    ("aeps", re.compile(r"\bAEPS\b", re.I)),
    ("pos", re.compile(r"\bPOS\b", re.I)),
    ("gold_jeweller", re.compile(r"JEWEL|JEWLR|JEWELLERS|\bGOLD\b|SARAF|BULLION", re.I)),
    ("crypto_p2p", re.compile(r"\bUSDT\b|\bP2P\b|CRYPTO|BINANCE|WAZIRX|COINDCX|BITCOIN|\bORDER \d{5,}", re.I)),
]


def exit_type(narration: str, channel: str, direction: str) -> str | None:
    if direction != "DR":
        return None
    for name, rx in EXIT_RULES:
        if rx.search(narration or ""):
            return name
    return None


# ------------------------------------------------------------------ evaluation (blueprint §5: entity F1 ≥ 0.95)
def _norm_val(k: str, v: str) -> str:
    v = re.sub(r"\s+", " ", str(v)).strip().strip("-").strip().upper()
    if k == "channel":
        return norm_channel(v)
    if k == "utr":
        return canon_utr(v) or v
    return v


def entity_f1(fixture_path, mode: str = "full") -> dict:
    """Entity-level micro F1 over (label, value) pairs on the 300 hand-reviewed sample narrations.
    mode: 'full' = grammar → CRF (production path); 'crf' = CRF only (reported for comparison)."""
    import json

    tp = fp = fn = 0
    per = {l.lower(): [0, 0, 0] for l in LABELS}
    for line in open(fixture_path, encoding="utf-8"):
        r = json.loads(line)
        pred = parse_narration(r["text"], r["bank"]) if mode == "full" else crf_parse(r["text"])
        if mode == "full" and pred.get("atm") and pred.get("channel_norm") == "ATM":
            pred["purpose"] = pred["atm"] if "purpose" not in pred else pred["purpose"]
        P = {(k, _norm_val(k, v)) for k, v in pred.items() if k in per and v}
        G = {(k, _norm_val(k, v)) for k, v in r["gold"].items() if k in per and v}
        for k, v in P & G:
            per[k][0] += 1
        for k, v in P - G:
            per[k][1] += 1
        for k, v in G - P:
            per[k][2] += 1
        tp += len(P & G)
        fp += len(P - G)
        fn += len(G - P)
    f1 = lambda a, b, c: (2 * a / (2 * a + b + c)) if a else 0.0  # noqa: E731
    return {"rows": 300, "micro_f1": round(f1(tp, fp, fn), 4), "tp": tp, "fp": fp, "fn": fn,
            "per_label_f1": {k: round(f1(*v), 4) for k, v in per.items() if sum(v)}}


# ------------------------------------------------------------------ counterparty-level exit typing
PROPAGATE = ("crypto_p2p", "gold_jeweller")     # exits that are a property of who is paid, not of one row


def _same_name(a: str | None, b: str | None, k: int) -> bool:
    """Truncation-aware: one canonical name is a prefix of the other and the shorter has ≥ k characters."""
    if not (isinstance(a, str) and isinstance(b, str) and a and b):
        return False
    s, l = sorted((a, b), key=len)
    return len(s) >= k and l.startswith(s)


def propagate_exit_types(txns, holders: list[str], min_prefix: int) -> int:
    """A counterparty that is clearly a P2P seller or a jeweller in one row is the same exit in every row
    ("/TRADE/" remarks, "SHREE BALAJI JE-" truncation). Anchors are rows the narration rules typed; a
    counterparty that is itself a case account is never an anchor, since money to it is a transfer, not an exit.
    Mutates txns["exit_type"] and returns the number of rows typed."""
    own = [canon_name(h) for h in holders if canon_name(h)]
    dr = txns["direction"] == "DR"
    names = txns["cp_name"].map(lambda x: canon_name(x) if isinstance(x, str) else None)
    vpas = txns["cp_vpa"].map(lambda x: x.lower() if isinstance(x, str) else None)
    anchors: dict[str, tuple[set, list]] = {t: (set(), []) for t in PROPAGATE}
    for i in txns.index[dr & txns["exit_type"].isin(PROPAGATE)]:
        n = names[i] if isinstance(names[i], str) else None
        if n and any(_same_name(n, o, min_prefix) for o in own):
            continue
        v, ns = anchors[txns.at[i, "exit_type"]]
        if isinstance(vpas[i], str):
            v.add(vpas[i])
        if n:
            ns.append(n)
    if len({t for t, (v, ns) in anchors.items() if v or ns}) == 0:
        return 0
    n_typed = 0
    for i in txns.index[dr & txns["exit_type"].isna()]:
        hit = [t for t, (v, ns) in anchors.items() if (isinstance(vpas[i], str) and vpas[i] in v) or any(_same_name(names[i], a, min_prefix) for a in ns)]
        if len(hit) == 1:               # ambiguous counterparties stay untyped
            txns.at[i, "exit_type"] = hit[0]
            n_typed += 1
    return n_typed
