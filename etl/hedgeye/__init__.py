"""
Hedgeye email feeds — fetch, classify, parse and route Hedgeye research emails
into the existing hist_* / note_repo / rule pipeline.

Design + decisions: docs/hedgeye_feeds_design.md
Diagram:            docs/diagrams/hedgeye_pipeline.svg

Lanes
-----
- DATA     : structured feeds parsed into hist_* tables (drives derive + rules).
- ANALYSIS : prose feeds -> note_repo (+ optional, on-request LLM enrichment).
- RULES    : tagged notes -> interactive rule_candidate workspace (you author).

Determinism: classification + parsing are pure, no-LLM, no-network. The only
network is the email fetch (source.py) and optional image archiving. Gmail is
the archive of record — we never persist raw bodies, only message_id + the
small extracted projections.
"""
from __future__ import annotations

from .classify import classify, EMAIL_TYPES, EmailType
from .parsers import Email, Parsed, PARSERS

__all__ = ["classify", "EMAIL_TYPES", "EmailType", "Email", "Parsed", "PARSERS"]
