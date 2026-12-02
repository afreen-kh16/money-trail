# DhanSutra engine — `make all` runs every phase end to end (blueprint Phase 0).
# Windows without make: `python -m src.cli all` does the same.
PY ?= .venv/Scripts/python.exe
export PYTHONIOENCODING := utf-8

.PHONY: all setup ncrp m1 m2 eda m3 sim m6 m7 m8 m9 m10 cases eval outputs notebooks test serve

all:
	$(PY) -m src.cli all
	$(PY) -m pytest -q

setup ncrp m1 m2 eda m3 sim m6 m7 m8 m9 m10 cases eval outputs notebooks:
	$(PY) -m src.cli $@

test:
	$(PY) -m pytest -q

serve:
	$(PY) -m uvicorn src.server:app --port 8001
