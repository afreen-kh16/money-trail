"""A simulated shop must look like a real one: many distinct paying customers (as K1's statement shows), so that
'many unique senders' is not learned as a mule-only signal."""
from src.features.account import _cp_key
from src.models.simulator import simulate


def test_kirana_has_many_distinct_senders():
    s = simulate(1, 500)
    T, M = s["txns"], s["accounts"]
    for k in M.loc[M["kind"].isin(["kirana", "shop"]), "account_id"]:
        cr = T[(T["account_id"] == k) & (T["direction"] == "CR")]
        keys = {_cp_key(r) for r in cr.to_dict("records")} - {None}
        assert len(keys) >= 0.3 * len(cr), (k, len(keys), len(cr))
