"""Config, paths and seeds. Everything reads thresholds from config.yaml through CFG."""
from __future__ import annotations

import os
import random
from pathlib import Path

import numpy as np
import yaml

ROOT = Path(__file__).resolve().parent.parent
CFG: dict = yaml.safe_load((ROOT / "config.yaml").read_text(encoding="utf-8"))

ENGINE_VERSION = "0.1.0"
CONTRACT_VERSION = "1.1"


def path(key: str) -> Path:
    # DHANSUTRA_STORE etc. override a path (the app's tests run the engine on a throwaway store)
    env = os.environ.get(f"DHANSUTRA_{key.upper()}")
    p = Path(env) if env else ROOT / CFG["paths"][key]
    if key in ("work", "models", "outputs"):
        p.mkdir(parents=True, exist_ok=True)
    elif key == "store":
        p.parent.mkdir(parents=True, exist_ok=True)
    return p


SAMPLE = path("sample")
NCRP_REAL = path("ncrp_real")
WORK = path("work")
MODELS = path("models")
OUTPUTS = path("outputs")
STORE = path("store")
SEED = int(CFG["seed"])


def seed_all(seed: int = SEED) -> None:
    random.seed(seed)
    np.random.seed(seed)
    os.environ["PYTHONHASHSEED"] = str(seed)
    try:
        import torch

        torch.manual_seed(seed)
    except Exception:  # torch is optional for most stages
        pass


def load_env() -> None:
    """Load KEY=VALUE lines from backend/engine/.secrets/env if present (never committed)."""
    f = ROOT / ".secrets" / "env"
    if f.exists():
        for line in f.read_text(encoding="utf-8").splitlines():
            if "=" in line and not line.strip().startswith("#"):
                k, v = line.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip())


load_env()
