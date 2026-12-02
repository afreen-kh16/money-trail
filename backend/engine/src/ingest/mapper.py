"""M1 column mapper (blueprint §3–4, Phase 2).

Features per column: header char 2–4-gram TF-IDF + value statistics (date-like share, numeric share,
UTR-regex share, mean length, monotonicity, "Cr." share, correlation with balance differences).
LightGBM multiclass (challenger: logistic regression). The final mapping is the assignment that
maximises Σ log p(role | col) + λ·Q(mapping), λ = 5, where Q is the balance-chain pass share — so the
balance chain proves the mapping, and one column takes one role (Hungarian assignment).
"""
from __future__ import annotations

import itertools
import math
import re

import joblib
import numpy as np
from scipy import sparse
from scipy.optimize import linear_sum_assignment

from ..config import CFG, MODELS, SEED
from ..normalize.values import RRN_RE, NEFT_RE, RTGS_RE, parse_amount, parse_datetime

ROLES = ["txn_date", "value_date", "datetime", "time", "narration", "ref", "debit", "credit", "amount", "drcr",
         "balance", "serial", "branch", "unknown"]
NUMERIC_ROLES = {"debit", "credit", "amount", "balance"}
LAMBDA = float(CFG["ingest"]["mapping_lambda"])
MODEL_PATH = MODELS / "m1_column_mapper.joblib"
NUM_FEATS = ["fill", "date_share", "time_in_date_share", "time_only_share", "num_share", "int_share", "mean_log",
             "std_log", "cr_suffix_share", "neg_share", "utr_share", "mean_len", "alpha_share", "digit_char_share",
             "mono_inc", "unique_ratio", "drcr_token_share", "diff_match", "amount_match", "pos", "zero_share",
             "space_share", "slash_share", "max_len"]


def _sample(values: list, k: int = 80) -> list:
    v = [x for x in values if x not in (None, "") and str(x).strip() != ""]
    if len(v) <= k:
        return v
    step = len(v) / k
    return [v[int(i * step)] for i in range(k)]


def column_features(header: str, values: list, table_numeric: list[list[float | None]], col_idx: int,
                    n_cols: int) -> dict:
    n_all = max(1, len(values))
    vs = _sample(values)
    n = max(1, len(vs))
    strs = [str(x).strip() for x in vs]
    dts = [parse_datetime(x) for x in vs]
    amts = [parse_amount(x) for x in vs]
    nums = [a[0] for a in amts if a[0] is not None]
    logs = [math.log1p(abs(x)) for x in nums] or [0.0]
    f = {
        "fill": len([x for x in values if x not in (None, "")]) / n_all,
        "date_share": sum(1 for d in dts if d[0] is not None) / n,
        "time_in_date_share": sum(1 for d in dts if d[1] in ("second", "minute")) / n,
        "time_only_share": sum(1 for s in strs if re.fullmatch(r"\d{1,2}:\d{2}(:\d{2})?", s)) / n,
        "num_share": len(nums) / n,
        "int_share": sum(1 for x in nums if float(x).is_integer()) / max(1, len(nums)),
        "mean_log": float(np.mean(logs)),
        "std_log": float(np.std(logs)),
        "cr_suffix_share": sum(1 for a in amts if a[1]) / n,
        "neg_share": sum(1 for x in nums if x < 0) / max(1, len(nums)),
        "utr_share": sum(1 for s in strs if RRN_RE.search(s.upper()) or NEFT_RE.search(s.upper()) or RTGS_RE.search(s.upper())) / n,
        "mean_len": float(np.mean([len(s) for s in strs])) if strs else 0.0,
        "max_len": float(max([len(s) for s in strs] or [0])),
        "alpha_share": float(np.mean([sum(c.isalpha() for c in s) / max(1, len(s)) for s in strs])) if strs else 0.0,
        "digit_char_share": float(np.mean([sum(c.isdigit() for c in s) / max(1, len(s)) for s in strs])) if strs else 0.0,
        "space_share": float(np.mean([s.count(" ") / max(1, len(s)) for s in strs])) if strs else 0.0,
        "slash_share": float(np.mean([(s.count("/") + s.count("-")) / max(1, len(s)) for s in strs])) if strs else 0.0,
        "unique_ratio": len(set(strs)) / n,
        "drcr_token_share": sum(1 for s in strs if s.upper().strip(".") in ("DR", "CR", "D", "C", "DEBIT", "CREDIT")) / n,
        "pos": col_idx / max(1, n_cols - 1),
        "zero_share": sum(1 for x in nums if x == 0) / max(1, len(nums)),
    }
    seq = [x for x in nums]
    f["mono_inc"] = (sum(1 for a, b in zip(seq, seq[1:]) if b >= a) / max(1, len(seq) - 1)) if len(seq) > 2 else 0.0
    # table context: does this column's step equal another column's value (balance), or the reverse (amount)?
    col = table_numeric[col_idx] if table_numeric else []
    others = [table_numeric[j] for j in range(len(table_numeric)) if j != col_idx]
    dm = am = tot = 0
    for i in range(1, len(col)):
        if col[i] is None:
            continue
        row_vals = [o[i] for o in others if o[i] is not None and o[i] != 0]
        if col[i - 1] is not None:
            tot += 1
            step = abs(abs(col[i]) - abs(col[i - 1]))
            if any(abs(step - abs(v)) <= 0.011 for v in row_vals):
                dm += 1
        for o in others:
            if o[i] is not None and o[i - 1] is not None and abs(abs(abs(o[i]) - abs(o[i - 1])) - abs(col[i])) <= 0.011 and col[i] != 0:
                am += 1
                break
    f["diff_match"] = dm / max(1, tot)
    f["amount_match"] = am / max(1, len([x for x in col if x is not None]))
    return f


def table_numeric_matrix(header: list, rows: list[list]) -> list[list[float | None]]:
    mat = []
    for j in range(len(header)):
        col = []
        for r in rows:
            v = r[j] if j < len(r) else None
            a = parse_amount(v)[0] if v not in (None, "") else None
            # dates and long references are not amounts
            if a is not None and (parse_datetime(v)[0] is not None or len(re.sub(r"\D", "", str(v))) >= 11):
                a = None
            col.append(a)
        mat.append(col)
    return mat


def header_text(h: str) -> str:
    return " " + re.sub(r"\s+", " ", str(h).lower()).strip() + " "


def table_feature_rows(header: list, rows: list[list]) -> tuple[list[str], list[dict]]:
    num = table_numeric_matrix(header, rows)
    feats = [column_features(header[j], [r[j] if j < len(r) else None for r in rows], num, j, len(header))
             for j in range(len(header))]
    return [header_text(h) for h in header], feats


# ------------------------------------------------------------------ training
def build_dataset(statements: list[dict]):
    texts, nums, ys, groups, fams = [], [], [], [], []
    for st in statements:
        ht, fs = table_feature_rows(st["header"], st["rows"])
        for j, (h, f) in enumerate(zip(ht, fs)):
            texts.append(h)
            nums.append([f[k] for k in NUM_FEATS])
            ys.append(ROLES.index(st["roles"][j]))
            groups.append(st["group"])
            fams.append(st["family"])
    return texts, np.array(nums, dtype=float), np.array(ys), np.array(groups), np.array(fams)


class ColumnMapper:
    temperature: float = 1.0
    floor: float = 0.01      # no role is ever impossible: the balance chain must be able to overrule the model

    def __init__(self, kind: str = "lightgbm"):
        from sklearn.feature_extraction.text import TfidfVectorizer

        self.kind = kind
        self.vec = TfidfVectorizer(analyzer="char", ngram_range=(2, 4), min_df=1, sublinear_tf=True)
        self.model = None

    def _X(self, texts, nums, fit=False):
        T = self.vec.fit_transform(texts) if fit else self.vec.transform(texts)
        return sparse.hstack([T, sparse.csr_matrix(nums)]).tocsr()

    def fit(self, texts, nums, ys):
        X = self._X(texts, nums, fit=True)
        if self.kind == "lightgbm":
            import lightgbm as lgb

            self.model = lgb.LGBMClassifier(n_estimators=300, learning_rate=0.08, num_leaves=31, min_child_samples=5,
                                            subsample=0.9, colsample_bytree=0.8, random_state=SEED, verbose=-1)
        else:
            from sklearn.linear_model import LogisticRegression
            from sklearn.pipeline import make_pipeline
            from sklearn.preprocessing import MaxAbsScaler

            self.model = make_pipeline(MaxAbsScaler(), LogisticRegression(max_iter=3000, C=5.0))
        self.model.fit(X, ys)
        return self

    def proba(self, texts, nums) -> np.ndarray:
        P = np.full((len(texts), len(ROLES)), 1e-6)
        p = self.model.predict_proba(self._X(texts, nums))
        classes = self.model.classes_ if hasattr(self.model, "classes_") else self.model[-1].classes_
        for k, c in enumerate(classes):
            P[:, c] = p[:, k]
        P = P / P.sum(axis=1, keepdims=True)
        return _temper(P, self.temperature, self.floor)


def _temper(P: np.ndarray, T: float, floor: float) -> np.ndarray:
    L = np.log(np.clip(P, 1e-9, 1)) / T
    Q = np.exp(L - L.max(axis=1, keepdims=True))
    Q = Q / Q.sum(axis=1, keepdims=True)
    Q = (1 - floor * len(ROLES)) * Q + floor
    return Q / Q.sum(axis=1, keepdims=True)


def fit_temperature(P: np.ndarray, y: np.ndarray, floor: float) -> float:
    """Temperature that minimises out-of-fold NLL (calibrates the over-confident booster)."""
    best_t, best = 1.0, 1e18
    for T in np.arange(1.0, 8.01, 0.25):
        Q = _temper(P, T, floor)
        nll = -float(np.mean(np.log(Q[np.arange(len(y)), y])))
        if nll < best:
            best, best_t = nll, float(T)
    return best_t


def synth_corpus(n_per_family: int = 16, seed: int = SEED) -> list[dict]:
    from .synth import families, make_statement

    out = []
    for fi, fam in enumerate(families()):
        for k in range(n_per_family):
            out.append(make_statement(fam, seed + fi * 1000 + k))
    return out


def train_and_evaluate(n_per_family: int = 16) -> dict:
    """Leave-one-bank-out evaluation for both learners, then fit the winner on everything."""
    corpus = synth_corpus(n_per_family)
    texts, nums, ys, groups, fams = build_dataset(corpus)
    report = {"layout_variants": len({c["family"] for c in corpus}), "statements": len(corpus), "columns": len(ys)}
    bank_groups = ["SBI", "HDFC", "ICICI", "AXIS", "KOTAK", "PNB", "BOB"]
    oof = {}
    for kind in ("lightgbm", "logreg"):
        accs = {}
        P_oof = np.zeros((len(ys), len(ROLES)))
        for g in sorted(set(groups)):
            tr, te = groups != g, groups == g
            m = ColumnMapper(kind)
            m.floor, m.temperature = 0.0, 1.0
            m.fit([texts[i] for i in np.where(tr)[0]], nums[tr], ys[tr])
            P = m.proba([texts[i] for i in np.where(te)[0]], nums[te])
            P_oof[te] = P
            if g in bank_groups:
                accs[g] = float((P.argmax(1) == ys[te]).mean())
        oof[kind] = P_oof
        report[kind] = {"lobo_accuracy": accs, "mean": float(np.mean(list(accs.values()))),
                        "all_groups_accuracy": float((P_oof.argmax(1) == ys).mean())}
    winner = max(("lightgbm", "logreg"), key=lambda k: (report[k]["mean"], report[k]["all_groups_accuracy"]))
    report["winner"] = winner
    T = fit_temperature(oof[winner], ys, ColumnMapper.floor)
    report["temperature"] = T
    final = ColumnMapper(winner).fit(texts, nums, ys)
    final.temperature = T
    joblib.dump(final, MODEL_PATH)
    return report


_MODEL = None


def load_mapper() -> ColumnMapper:
    global _MODEL
    if _MODEL is None:
        if not MODEL_PATH.exists():
            train_and_evaluate()
        _MODEL = joblib.load(MODEL_PATH)
    return _MODEL


# ------------------------------------------------------------------ assignment
def hungarian(P: np.ndarray, fixed: dict[int, str] | None = None) -> list[str]:
    """One role per column; any number of 'unknown'. Fixed (overridden) columns keep their role."""
    fixed = fixed or {}
    n = P.shape[0]
    real = [r for r in ROLES if r != "unknown"]
    cost = np.zeros((n, len(real) + n))
    logp = np.log(np.clip(P, 1e-9, 1))
    for j in range(n):
        for k, r in enumerate(real):
            cost[j, k] = -logp[j, ROLES.index(r)]
        cost[j, len(real):] = -logp[j, ROLES.index("unknown")]
        if j in fixed:
            cost[j, :] = 1e6
            role = fixed[j]
            if role == "unknown":
                cost[j, len(real):] = 0
            else:
                cost[j, real.index(role)] = 0
    rows, cols = linear_sum_assignment(cost)
    out = ["unknown"] * n
    for j, k in zip(rows, cols):
        out[j] = real[k] if k < len(real) else "unknown"
    return out


def candidate_mappings(P: np.ndarray, fixed: dict[int, str] | None = None, top: int = 200,
                       amount_like: list[int] | None = None) -> list[list[str]]:
    """Hungarian best plus re-assignments of the amount-like columns (the ones the balance chain can test).
    amount_like comes from value statistics, so a column the model mislabels still gets tested."""
    best = hungarian(P, fixed)
    cands = [best]
    fixed = fixed or {}
    numeric_cols = [j for j in range(P.shape[0]) if j not in fixed and
                    (best[j] in NUMERIC_ROLES or P[j, [ROLES.index(r) for r in NUMERIC_ROLES]].sum() > 0.2
                     or (amount_like and j in amount_like))]
    numeric_cols = numeric_cols[:6]
    role_sets = [("debit", "credit", "balance"), ("amount", "balance"), ("amount", "balance", "unknown"),
                 ("debit", "credit", "balance", "unknown")]
    for rs in role_sets:
        if len(numeric_cols) < len([r for r in rs if r != "unknown"]):
            continue
        for perm in itertools.permutations(numeric_cols, len(rs)):
            m = list(best)
            for j in numeric_cols:
                if m[j] in NUMERIC_ROLES:
                    m[j] = "unknown"
            for j, r in zip(perm, rs):
                m[j] = r
            if m not in cands:
                cands.append(m)
    return cands[: max(top, 1)]


def mapping_logp(P: np.ndarray, m: list[str]) -> float:
    return float(sum(math.log(max(P[j, ROLES.index(r)], 1e-9)) for j, r in enumerate(m)))
