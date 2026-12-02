"""Pydantic contract models (blueprint Phase 2 common schema; WORK_SPLIT.md §6). Every transaction is validated
at ingest and every case result before it leaves the engine, so responses are schema-valid by construction."""
from __future__ import annotations

from typing import Literal, Optional

from pydantic import BaseModel, ConfigDict, Field


class _M(BaseModel):
    model_config = ConfigDict(extra="allow")


class Transaction(_M):
    txn_id: str
    statement_id: str
    account_id: str
    posting_order: int
    display_row: int
    source_file: str
    sha256: str = Field(min_length=64, max_length=64)
    page: Optional[int] = None
    line: int
    cell: Optional[str] = None
    account_no: str
    bank: Optional[str]
    ifsc: Optional[str]
    holder: Optional[str]
    ts_local: Optional[str]
    ts_utc: Optional[str]
    ts_precision: Optional[Literal["second", "minute", "date", "decoded_hour"]]
    value_date: Optional[str]
    direction: Optional[Literal["DR", "CR"]]
    amount: Optional[float]
    balance: Optional[float]
    channel: str
    utr_raw: Optional[str]
    utr_canonical: Optional[str]
    utr_decoded_date: Optional[str]
    cp_name: Optional[str]
    cp_account_masked: Optional[str]
    cp_ifsc: Optional[str]
    cp_vpa: Optional[str]
    cp_bank: Optional[str]
    narration_raw: str
    parse_confidence: float = Field(ge=0, le=1)
    balance_ok: Optional[bool]
    excluded: bool
    corrections: list


class Provenance(_M):
    file_sha256: Optional[str] = None
    file_name: Optional[str] = None
    page: Optional[int] = None
    line: Optional[int] = None


class TrailEdge(_M):
    edge_id: str
    from_account: str
    to_account: str
    debit_txn_id: str
    credit_txn_id: str
    utr: Optional[str]
    amount: float
    ts_utc: Optional[str]
    match_type: Literal["utr_exact", "matched_amount_time", "suggested"]
    p_link: float = Field(ge=0, le=1)
    status: Literal["fact", "candidate"]


class Indicator(_M):
    id: str
    group: Literal["behavioural", "evidence"]
    raw: float
    score: float = Field(ge=0, le=1)
    weight: float
    evidence_txn_ids: list[str]


class AccountRisk(_M):
    account_id: str
    is_victim: bool
    indicators: list[Indicator] = Field(min_length=11, max_length=11)
    rule_score: float = Field(ge=0, le=1)
    final_band: Optional[Literal["high", "medium", "watch", "low"]]
    band_source: Literal["fusion", "rules_only", "victim"]
    band_reason: str


class Correlation(_M):
    correlation_id: str
    strength: Literal["strong", "supporting", "not_attributable", "rejected"]
    reason: str
    events: list


class RequestSuggestion(_M):
    target_type: Literal["bank", "registrar", "hosting", "isp", "telecom"]
    org: Optional[str]
    identifiers: dict
    draft: dict


class Envelope(_M):
    contract_version: str
    engine_version: str
    model_versions: dict
    case_memory_version: str
    run_id: str
    overrides_applied: dict
    warnings: list
    result: dict


def validate_case(env: dict) -> None:
    Envelope.model_validate(env)
    r = env["result"]
    for e in r["trail_edges"]:
        TrailEdge.model_validate(e)
    for a in r["account_risks"]:
        AccountRisk.model_validate(a)
    for c in r["correlations"]:
        Correlation.model_validate(c)
    for q in r["request_suggestions"]:
        RequestSuggestion.model_validate(q)
