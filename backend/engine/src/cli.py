"""Same operations as the API, from the command line (WORK_SPLIT.md engine mode `cli`), plus the build phases.

  python -m src.cli all                 # every phase end to end (what `make all` runs)
  python -m src.cli <phase>             # setup | ncrp | eda | m1 | m2 | m3 | sim | m6 | m7 | m8 | m9 | m10 | cases | eval | outputs | notebooks
  python -m src.cli analyze --case CASE-A --out res.json [--in overrides.json]
  python -m src.cli report  --case CASE-A [--unmasked]
Progress goes to stderr, results to the --out file.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path


def main(argv=None):
    ap = argparse.ArgumentParser(prog="python -m src.cli")
    ap.add_argument("op")
    ap.add_argument("--case", default="CASE-A")
    ap.add_argument("--in", dest="inp")
    ap.add_argument("--out")
    ap.add_argument("--unmasked", action="store_true")
    a = ap.parse_args(argv)
    if a.op == "analyze":
        from .engine import run_case

        ov = json.loads(Path(a.inp).read_text())["overrides"] if a.inp else {}
        res = run_case(a.case, ov, progress=lambda p: print(json.dumps(p), file=sys.stderr))
        Path(a.out or f"{a.case}_analyze.json").write_text(json.dumps(res, indent=1, default=str))
        return
    if a.op == "report":
        from .evidence import latest_run
        from .report.report import build

        lr = latest_run(a.case, "analyze")
        if not lr:
            from .engine import run_case

            run_case(a.case)
            lr = latest_run(a.case, "analyze")
        print(json.dumps(build(lr[1], masked=not a.unmasked), indent=1))
        return
    from .pipeline import run_phase

    run_phase(a.op)


if __name__ == "__main__":
    main()
