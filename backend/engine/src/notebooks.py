"""Generate and execute notebooks 01_eda … 08_eval (they read the phase outputs; NCRP shows aggregates only)."""
from __future__ import annotations

import nbformat
from nbformat.v4 import new_code_cell, new_markdown_cell, new_notebook

from .config import ROOT

HEAD = ("import sys, json, os\nsys.path.insert(0, os.path.abspath('..'))\nimport pandas as pd\n"
        "pd.set_option('display.max_colwidth', 120)\nOUT = '../outputs'; MOD = '../models'")

NB = {
    "01_eda": ("EDA — sample statements and pseudonymised NCRP aggregates", [
        "r = json.load(open(f'{OUT}/eda.json', encoding='utf-8'))\nfor f in r['findings']: print(f\"{f['id']}. {f['finding']}\\n   -> {f['changes']}\")",
        "pd.DataFrame(r['sample']).T[['method','bank','rows','active_days','inflow','outflow','balance_pass','night_share_rows']]",
        "pd.Series(r['ncrp']['sheet_rows']).sort_values(ascending=False)",
        "{k: r['ncrp'][k] for k in ('dwell_minutes','fanout','layer_max','accounts_in_several_acks','round_thousand_share')}",
    ]),
    "02_ingestion": ("M1 — layout/column mapper and the balance chain", [
        "json.load(open(f'{MOD}/m1_report.json'))",
        "from src.case import load_statements\nst = load_statements()\npd.DataFrame([{'file': f, 'method': s['statement']['method'], "
        "'mode': s['column_mapping']['amount_mode'], 'Q': s['column_mapping']['selection']['Q'], 'pass': s['balance_check']['pass_rate'], "
        "'rows': s['balance_check']['rows_total'], 'closing_ok': s['balance_check']['closing_balance_matches']} for f, s in st.items()])",
        "pd.DataFrame(st['BOB_29840100017733_Manoj_scanned.pdf']['column_mapping']['columns'])[['header','role','confidence']]",
    ]),
    "03_narration": ("M2 — narration grammar + CRF", [
        "json.load(open(f'{MOD}/m2_report.json'))",
        "from src.normalize.narration import parse_narration\n[parse_narration(x, b) for x, b in [('TO TRANSFER-UPI/DR/626020129496/MANOJ PR/BARB/manojpraj@upi/PAYMEN-','SBI'), ('IMPS-625823125027-OM SAI MOBILE POIN-UTIB-XXXXXXX7415-PAYMENT','HDFC')]]",
    ]),
    "04_linking": ("M3 — transaction and entity linking", ["json.load(open(f'{MOD}/m3_report.json'))"]),
    "05_trail": ("M4 — trail attribution", [
        "a = json.load(open(f'{OUT}/CASE-A_analyze.json', encoding='utf-8'))['result']\nb = json.load(open(f'{OUT}/CASE-B_analyze.json', encoding='utf-8'))['result']",
        "pd.DataFrame([{k: t[k] for k in ('victim_id','amount','traced_pct','conservation_error_pct','max_hop')} for t in a['trails'] + b['trails']])",
        "pd.DataFrame([dict(victim=t['victim_id'], **x) for t in a['trails'] + b['trails'] for x in t['exits']])",
        "pd.DataFrame(a['ncrp_reconciliation'] + b['ncrp_reconciliation'])",
    ]),
    "06_features": ("Phase 6 — features", ["print(open(f'{OUT}/features.md', encoding='utf-8').read())",
                                           "pd.read_parquet('../work/sim_accounts.parquet').groupby('kind')[['R_prime','f_rio','f_night_share','f_exit_share']].mean()"]),
    "07_models": ("M5–M10", [
        "{k: json.load(open(f'{MOD}/{k}_report.json')) .get('winner') for k in ('m6','m8','m10')}",
        "r6 = json.load(open(f'{MOD}/m6_report.json'))\npd.DataFrame({k: {m: v[m] for m in ('cv_pr_auc','heldout_pr_auc','lot_mean_pr_auc','recall_top10pct','lookalike_fpr_top10pct')} for k, v in r6['models'].items()})",
        "json.load(open(f'{MOD}/m10_report.json'))",
        "json.load(open(f'{MOD}/m8_report.json'))['models']",
    ]),
    "08_eval": ("Phase 11 — evaluation", [
        "r = json.load(open(f'{OUT}/eval_report.json', encoding='utf-8'))\npd.DataFrame(r['table'])",
        "r['confusion_by_band']", "r['reason_recheck']", "pd.DataFrame(r['ablation']['sample_bands']).T",
    ]),
}


def build_all(execute: bool = True) -> int:
    from nbconvert.preprocessors import ExecutePreprocessor

    d = ROOT / "notebooks"
    d.mkdir(exist_ok=True)
    n = 0
    for name, (title, cells) in NB.items():
        nb = new_notebook(cells=[new_markdown_cell(f"# {name} — {title}"), new_code_cell(HEAD)] + [new_code_cell(c) for c in cells])
        if execute:
            try:
                ExecutePreprocessor(timeout=1200, kernel_name="python3").preprocess(nb, {"metadata": {"path": str(d)}})
            except Exception as e:
                nb.cells.append(new_markdown_cell(f"**Execution error:** `{e!r}`"[:2000]))
        nbformat.write(nb, d / f"{name}.ipynb")
        n += 1
    return n
