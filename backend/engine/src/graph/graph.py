"""M8 graph risk and role model (blueprint §3–4, Phase 8).

Risk spread: amount-weighted Personalized PageRank π = α e_S + (1 − α) Pᵀ π, α = 0.15, with e_S putting
mass on victims in proportion to their loss. Hubs (fan-out above the NCRP p99.9, payment aggregators,
nodal accounts) are absorbing (self-loop only), so risk does not flood through them. The score is the
share of victim money-flow that reaches the account, so it needs no labels and works on a new case.

Roles: GraphSAGE (2 layers, mean aggregator) trained on the pseudonymised NCRP trails for
{layer, cash_out, crypto_exit, hub, frozen}, labels from the sheet each row sits in; edge statistics
(amount, time gap, channel) are folded into node features. Split by acknowledgement. Challengers: GAT and
node2vec + LightGBM; macro-F1 decides.
"""
from __future__ import annotations

import json
import math
import re
from collections import defaultdict

import joblib
import networkx as nx
import numpy as np
import pandas as pd

from ..config import CFG, MODELS, SEED, WORK

G_ = CFG["graph"]
ROLES = list(G_["roles"])
AGGREGATOR_RX = re.compile(r"PAYTM|RAZORPAY|CASHFREE|PAYU|BILLDESK|PHONEPE|NODAL|ESCROW|AGGREGATOR|GOOGLE PAY", re.I)
NODE_FEATS = ["log_in_deg", "log_out_deg", "log_in_amt", "log_out_amt", "out_in_ratio", "log_gap_med_h",
              "share_rrn", "share_neft", "share_rtgs", "mean_layer", "log_n_acks", "round_share", "near_thr_share",
              "has_out", "has_in", "log_n_out_txn", "max_layer"]
HUB_FILE = WORK / "ncrp_hub_threshold.json"


def hub_threshold() -> float:
    if HUB_FILE.exists():
        return float(json.loads(HUB_FILE.read_text())["fanout_p999"])
    return 50.0     # before NCRP EDA has run: conservative default (p99 of real trails is 20)


# ------------------------------------------------------------------ PPR
def ppr(edges: list[tuple[str, str, float]], victim_mass: dict[str, float], hubs: set[str] | None = None,
        alpha: float | None = None) -> dict[str, float]:
    alpha = float(G_["ppr_alpha"] if alpha is None else alpha)
    G = nx.DiGraph()
    for u, v, a in edges:
        if a <= 0 or u == v:
            continue
        w = G[u][v]["weight"] + a if G.has_edge(u, v) else a
        G.add_edge(u, v, weight=w)
    if not G.number_of_nodes() or not victim_mass:
        return {}
    thr = hub_threshold()
    hubs = set(hubs or ())
    hubs |= {n for n in G.nodes if G.out_degree(n) > thr}
    for h in hubs & set(G.nodes):
        G.remove_edges_from(list(G.out_edges(h)))
        G.add_edge(h, h, weight=1.0)
    for n in list(G.nodes):            # dangling nodes (exits, externals) also absorb
        if G.out_degree(n) == 0:
            G.add_edge(n, n, weight=1.0)
    tot = sum(victim_mass.values())
    pers = {n: victim_mass.get(n, 0.0) / tot for n in G.nodes}
    if sum(pers.values()) == 0:
        return {}
    # networkx 'alpha' is the damping (follow-link) probability = 1 − restart α
    return nx.pagerank(G, alpha=1 - alpha, personalization=pers, weight="weight", max_iter=500, tol=1e-10)


def case_ppr(link_edges: list[dict], trails: dict, txns: pd.DataFrame) -> dict[str, float]:
    """PPR over the case money graph: victim nodes → L1 (root credits), fact edges between accounts, and
    each account's exits as absorbing sinks. Returns the share of victim flow per case account."""
    edges = []
    mass = defaultdict(float)
    for tr in trails["trails"]:
        v = f"VICTIM:{tr['victim_id']}"
        mass[v] += float(tr["amount"] or 0)
        for e in tr["edges"]:
            if e["edge_id"].startswith("root_"):
                edges.append((v, e["to"]["account_id"], float(e["amount"])))
    for e in link_edges:
        if e["status"] == "fact":
            edges.append((e["from_account"], e["to_account"], float(e["amount"])))
    T = txns[(txns["direction"] == "DR") & txns["exit_type"].notna()]
    for (a, x), amt in T.groupby(["account_id", "exit_type"])["amount"].sum().items():
        edges.append((a, f"EXIT:{x}", float(amt)))
    pr = ppr(edges, dict(mass))
    accts = set(txns["account_id"])
    vals = {a: pr.get(a, 0.0) for a in accts}
    top = max(vals.values()) if vals else 0.0
    return {a: (v / top if top > 0 else 0.0) for a, v in vals.items()}


# ------------------------------------------------------------------ NCRP graph + roles
def ncrp_graph() -> tuple[pd.DataFrame, pd.DataFrame]:
    """Node table (features + role label + acks) and edge table from the pseudonymised NCRP trails."""
    from ..ingest.ncrp_real import load_trails

    df = load_trails()
    tf = df[df["sheet_type"] == "transfer"].dropna(subset=["from_account", "to_account"])
    tf = tf[tf["from_account"] != tf["to_account"]]
    tf = tf.assign(ts=pd.to_datetime(tf["ts_local"], errors="coerce"))
    # fan-out per (account, ack) and the hub threshold (p99.9)
    fo = tf.groupby(["from_account", "ack_no"])["to_account"].nunique()
    p999 = float(np.percentile(fo.values, 100 * float(G_["hub_fanout_quantile"])))
    p99 = float(np.percentile(fo.values, 99))
    HUB_FILE.write_text(json.dumps({"fanout_p999": p999, "fanout_p99": p99, "fanout_max": int(fo.max())}))
    hubs = set(fo[fo > p999].index.get_level_values(0))
    # labels from sheet types (an account's own rows)
    lab_rows = df.groupby(["from_account", "sheet_type"]).size().unstack(fill_value=0)
    nodes = pd.DataFrame(index=pd.Index(sorted(set(tf["from_account"]) | set(tf["to_account"])), name="node"))

    def has(col):
        return lab_rows[col].reindex(nodes.index).fillna(0) > 0 if col in lab_rows else pd.Series(False, index=nodes.index)

    cash = has("atm") | has("cheque") | has("aeps") | has("pos") | has("csp")
    label = pd.Series("layer", index=nodes.index)
    label[has("hold")] = "frozen"
    label[cash] = "cash_out"
    label[has("vasp")] = "crypto_exit"
    label[nodes.index.isin(hubs)] = "hub"
    nodes["label"] = label
    nodes = nodes.join(node_features(tf))
    acks = pd.concat([tf[["from_account", "ack_no"]].rename(columns={"from_account": "node"}),
                      tf[["to_account", "ack_no"]].rename(columns={"to_account": "node"})])
    nodes["first_ack"] = acks.groupby("node")["ack_no"].min().reindex(nodes.index)
    return nodes.fillna(0), tf


def node_features(tf: pd.DataFrame) -> pd.DataFrame:
    """Per-node features from transfer edges; identical recipe for NCRP and case graphs."""
    out = pd.DataFrame(index=pd.Index(sorted(set(tf["from_account"]) | set(tf["to_account"]))))
    g_out = tf.groupby("from_account")
    g_in = tf.groupby("to_account")
    out["log_out_deg"] = np.log1p(g_out["to_account"].nunique())
    out["log_in_deg"] = np.log1p(g_in["from_account"].nunique())
    out["log_out_amt"] = np.log1p(g_out["amount"].sum())
    out["log_in_amt"] = np.log1p(g_in["amount"].sum())
    out = out.fillna(0)
    out["out_in_ratio"] = np.clip(np.expm1(out["log_out_amt"]) / np.maximum(1, np.expm1(out["log_in_amt"])), 0, 5)
    if "ts" in tf and tf["ts"].notna().any():
        first_in = g_in["ts"].min()
        first_out = g_out["ts"].min()
        gap = (first_out - first_in.reindex(first_out.index)).dt.total_seconds() / 3600
        out["log_gap_med_h"] = np.log1p(gap.clip(lower=0)).reindex(out.index)
    form = tf.get("out_utr_form")
    if form is not None:
        oh = pd.get_dummies(tf["out_utr_form"]).groupby(tf["from_account"]).mean()
        for k, c in (("rrn", "share_rrn"), ("neft", "share_neft"), ("rtgs", "share_rtgs")):
            out[c] = oh[k].reindex(out.index) if k in oh else 0.0
    out["mean_layer"] = g_out["layer"].mean().reindex(out.index) if "layer" in tf else 0.0
    out["max_layer"] = g_out["layer"].max().reindex(out.index) if "layer" in tf else 0.0
    out["has_out"] = (out["log_out_deg"] > 0).astype(float)
    out["has_in"] = (out["log_in_deg"] > 0).astype(float)
    out["log_n_out_txn"] = np.log1p(g_out.size()).reindex(out.index)
    out["log_n_acks"] = np.log1p(g_out["ack_no"].nunique()).reindex(out.index) if "ack_no" in tf else 0.0
    amt = tf["amount"].fillna(0)
    tf = tf.assign(_round=(amt >= 1000) & (amt % 1000 == 0),
                   _near=amt.apply(lambda a: any(L * 0.98 <= a < L for L in (10000, 50000, 200000, 1000000))))
    out["round_share"] = tf.groupby("from_account")["_round"].mean().reindex(out.index)
    out["near_thr_share"] = tf.groupby("from_account")["_near"].mean().reindex(out.index)
    for c in NODE_FEATS:
        if c not in out:
            out[c] = 0.0
    return out[NODE_FEATS].fillna(0).astype(float)


def train_roles(epochs: int | None = None, verbose: bool = True) -> dict:
    import torch
    from sklearn.metrics import f1_score
    from sklearn.preprocessing import StandardScaler

    torch.manual_seed(SEED)
    nodes, tf = ncrp_graph()
    acks = sorted(nodes["first_ack"].unique())
    rng = np.random.RandomState(SEED)
    rng.shuffle(acks)
    test_acks = set(acks[: int(0.2 * len(acks))])
    test_mask = nodes["first_ack"].isin(test_acks).values
    sc = StandardScaler().fit(nodes.loc[~test_mask, NODE_FEATS].values)
    X = torch.tensor(sc.transform(nodes[NODE_FEATS].values), dtype=torch.float32)
    y = torch.tensor([ROLES.index(l) for l in nodes["label"]], dtype=torch.long)
    idx = {n: i for i, n in enumerate(nodes.index)}
    src = tf["from_account"].map(idx).values
    dst = tf["to_account"].map(idx).values
    # edges only within the same split (no message passing across the ack split)
    keep = test_mask[src] == test_mask[dst]
    ei = torch.tensor(np.vstack([np.r_[src[keep], dst[keep]], np.r_[dst[keep], src[keep]]]), dtype=torch.long)
    counts = np.bincount(y[~torch.tensor(test_mask)].numpy(), minlength=len(ROLES))
    w = torch.tensor(1.0 / np.maximum(counts, 1) * counts.sum() / len(ROLES), dtype=torch.float32)
    tr_m, te_m = torch.tensor(~test_mask), torch.tensor(test_mask)
    report = {"nodes": int(len(nodes)), "edges": int(len(tf)), "label_counts": nodes["label"].value_counts().to_dict(),
              "test_acks": len(test_acks), "models": {}}
    epochs = epochs or int(G_["sage_epochs"])
    best_state = {}
    for kind in ("graphsage", "gat"):
        model = _GNN(kind, len(NODE_FEATS), int(G_["sage_hidden"]), len(ROLES))
        opt = torch.optim.Adam(model.parameters(), lr=0.01, weight_decay=5e-4)
        lossf = torch.nn.CrossEntropyLoss(weight=w)
        for ep in range(epochs):
            model.train()
            opt.zero_grad()
            out = model(X, ei)
            loss = lossf(out[tr_m], y[tr_m])
            loss.backward()
            opt.step()
        model.eval()
        with torch.no_grad():
            pred = model(X, ei).argmax(1)
        report["models"][kind] = _f1s(y[te_m].numpy(), pred[te_m].numpy())
        best_state[kind] = model.state_dict()
        if verbose:
            print(kind, report["models"][kind], flush=True)
    # node2vec + LightGBM challenger. PyG's Node2Vec needs pyg-lib (no Windows wheel), so the embedding is
    # the spectral factorisation that DeepWalk/node2vec approximate (NetMF, Qiu et al. 2018): truncated SVD
    # of the normalised adjacency. Like node2vec it is transductive.
    import lightgbm as lgb

    try:
        emb = _node2vec(ei, len(nodes))
        emb_kind = "node2vec"
    except Exception:
        emb = _spectral(ei, len(nodes))
        emb_kind = "netmf_spectral (node2vec needs pyg-lib, unavailable on Windows)"
    Z = np.hstack([sc.transform(nodes[NODE_FEATS].values), emb])
    clf = lgb.LGBMClassifier(n_estimators=300, class_weight="balanced", random_state=SEED, verbose=-1)
    clf.fit(Z[~test_mask], y.numpy()[~test_mask])
    report["models"]["node2vec_lightgbm"] = {**_f1s(y.numpy()[test_mask], clf.predict(Z[test_mask])), "embedding": emb_kind,
                                             "note": "transductive: cannot score a new case without retraining"}
    base = lgb.LGBMClassifier(n_estimators=300, class_weight="balanced", random_state=SEED, verbose=-1)
    base.fit(sc.transform(nodes[NODE_FEATS].values)[~test_mask], y.numpy()[~test_mask])
    report["models"]["node_features_only_lightgbm"] = _f1s(y.numpy()[test_mask], base.predict(sc.transform(nodes[NODE_FEATS].values)[test_mask]))
    # keep the best inductive model (a new case must be scored without retraining); the node-feature-only
    # LightGBM is inductive too, so it competes on equal terms with the GNNs
    inductive = {k: v for k, v in report["models"].items() if k in ("graphsage", "gat", "node_features_only_lightgbm")}
    winner = max(inductive, key=lambda k: inductive[k]["macro_f1_supported"])
    report["winner"] = winner
    report["winner_note"] = "best macro-F1 (classes with ≥ 5 test nodes) among inductive models"
    joblib.dump({"kind": winner, "state": best_state.get(winner), "lgbm": base if winner == "node_features_only_lightgbm" else None,
                 "scaler": sc, "hidden": int(G_["sage_hidden"]), "feats": NODE_FEATS}, MODELS / "m8_roles.joblib")
    (MODELS / "m8_report.json").write_text(json.dumps(report, indent=1, default=str))
    return report


def _f1s(y, p) -> dict:
    from sklearn.metrics import f1_score

    per = f1_score(y, p, average=None, labels=list(range(len(ROLES))), zero_division=0)
    support = np.bincount(y, minlength=len(ROLES))
    ok = [k for k in range(len(ROLES)) if support[k] >= 5]
    return {"macro_f1_all": round(float(np.mean(per)), 4), "macro_f1_supported": round(float(np.mean(per[ok])), 4),
            "per_class_f1": {ROLES[k]: round(float(per[k]), 4) for k in range(len(ROLES))},
            "test_support": {ROLES[k]: int(support[k]) for k in range(len(ROLES))}}


def _spectral(ei, n: int, dim: int = 32) -> np.ndarray:
    from scipy import sparse
    from scipy.sparse.linalg import svds

    e = ei.numpy()
    A = sparse.csr_matrix((np.ones(e.shape[1]), (e[0], e[1])), shape=(n, n))
    d = np.asarray(A.sum(1)).ravel()
    Dm = sparse.diags(1 / np.sqrt(np.maximum(d, 1)))
    U, S, _ = svds((Dm @ A @ Dm).astype(float), k=dim)
    return U * np.sqrt(S)


def _node2vec(ei, n: int, dim: int = 32) -> np.ndarray:
    import torch
    from torch_geometric.nn import Node2Vec

    m = Node2Vec(ei, embedding_dim=dim, walk_length=10, context_size=5, walks_per_node=2, num_nodes=n, sparse=True)
    loader = m.loader(batch_size=4096, shuffle=True)
    opt = torch.optim.SparseAdam(list(m.parameters()), lr=0.02)
    m.train()
    for pos, neg in loader:
        opt.zero_grad()
        loss = m.loss(pos, neg)
        loss.backward()
        opt.step()
    return m.embedding.weight.detach().numpy()


def _GNN(kind, d_in, h, k):
    import torch
    from torch_geometric.nn import GATConv, SAGEConv

    class Net(torch.nn.Module):
        def __init__(self):
            super().__init__()
            if kind == "graphsage":
                self.c1, self.c2 = SAGEConv(d_in, h, aggr="mean"), SAGEConv(h, k, aggr="mean")
            else:
                self.c1, self.c2 = GATConv(d_in, h // 4, heads=4), GATConv(h, k, heads=1)

        def forward(self, x, ei):
            x = torch.relu(self.c1(x, ei))
            return self.c2(x, ei)

    return Net()


def case_roles(link_edges: list[dict], txns: pd.DataFrame) -> dict[str, dict]:
    """Role probabilities for each case account, from the case transfer graph with the NCRP recipe."""
    p = MODELS / "m8_roles.joblib"
    if not p.exists():
        return {}
    import torch

    m = joblib.load(p)
    rows = []
    for e in link_edges:
        if e["status"] == "fact":
            rows.append({"from_account": e["from_account"], "to_account": e["to_account"], "amount": e["amount"],
                         "ts": pd.Timestamp(e["ts_utc"]), "out_utr_form": _form(e.get("utr")), "layer": 1, "ack_no": "case"})
    T = txns[txns["direction"] == "DR"]
    for r in T.itertuples():
        if isinstance(r.exit_type, str) and r.exit_type:
            rows.append({"from_account": r.account_id, "to_account": f"EXIT:{r.exit_type}:{r.txn_id}", "amount": r.amount,
                         "ts": pd.Timestamp(r.ts_utc), "out_utr_form": _form(r.utr_canonical), "layer": 1, "ack_no": "case"})
    if not rows:
        return {}
    tf = pd.DataFrame(rows)
    F = node_features(tf)
    idx = {n: i for i, n in enumerate(F.index)}
    ei = torch.tensor(np.array([[idx[a] for a in tf["from_account"]] + [idx[b] for b in tf["to_account"]],
                                [idx[b] for b in tf["to_account"]] + [idx[a] for a in tf["from_account"]]]), dtype=torch.long)
    if m.get("feats") != NODE_FEATS:
        return {}          # checkpoint from an older feature set: roles are informational, never block a case
    Xs = m["scaler"].transform(F.values)
    if m["kind"] == "node_features_only_lightgbm":
        prob = np.zeros((len(F), len(ROLES)))
        pp = m["lgbm"].predict_proba(Xs)
        for k, c in enumerate(m["lgbm"].classes_):
            prob[:, int(c)] = pp[:, k]
    else:
        net = _GNN(m["kind"], len(NODE_FEATS), m["hidden"], len(ROLES))
        net.load_state_dict(m["state"])
        net.eval()
        with torch.no_grad():
            prob = torch.softmax(net(torch.tensor(Xs, dtype=torch.float32), ei), 1).numpy()
    accts = set(txns["account_id"])
    return {n: {r: round(float(prob[i, k]), 4) for k, r in enumerate(ROLES)} for n, i in idx.items() if n in accts}


def _form(u):
    from ..normalize.values import utr_form

    return utr_form(u) if isinstance(u, str) else None
