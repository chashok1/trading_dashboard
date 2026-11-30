"""
Tests for AGENT_WORK_31 — Fix finalCall() confidence:'high' on gate/guard branches.

Five gate/guard branches that never compare Sources vs Technical were hard-coded
to confidence:'high', causing the popover to falsely claim "Sources and Technical align".
The fix introduces confidence:'gate' with per-branch gateReason text.

Acceptance criteria (AGENT_WORK_31.md + DEV_HANDOFF.md):
  Check 1  — node --check web/actionable.js exits 0 (no syntax errors).
  Check 2  — AGENT_RESULT.md exists and contains data for HYG + 3 other symbols.
  Check 3  — AGENT_RESULT.md includes finalCall traces for each symbol.
  Check 4a — Exit gate (srcIsExit) uses confidence:'gate' (not 'high').
  Check 4b — Exit gate gateReason text says "exit signal" (not "align").
  Check 5a — OVER_MAX exit gate uses confidence:'gate'.
  Check 5b — OVER_MAX gate gateReason text mentions "Max".
  Check 6a — Infeasible-sell-not-held branch uses confidence:'gate'.
  Check 6b — Infeasible-sell gateReason says "Exit signal but not held".
  Check 7a — Don't-initiate (!held && !srcIsBuy) branch uses confidence:'gate'.
  Check 7b — Don't-initiate gateReason contains "hold".
  Check 8a — At-Max cap (techIsBuy + atMax) uses confidence:'gate'.
  Check 8b — At-Max gateReason mentions "Max".
  Check 9  — Neutral-hold (no signal from either lens) uses confidence:'gate'.
  Check 10 — _finalCallHtml() handles confidence:'gate' → renders "Gate" badge.
  Check 11 — .fc-conf-gate CSS class exists in styles.css with background/color.
  Check 12 — confidence:'high' is NOT present in any gate/guard branch.
  Check 13 — confidence:'high' IS still present in genuine align branches
             (srcIsReduce + techIsSell, srcIsBuy + techIsBuy).
  Check 14 — gateReason is declared in shared scope inside finalCall().
  Check 15 — No git commits were made (no new commit since last known commit).
"""

from __future__ import annotations

import re
import subprocess
from pathlib import Path

import pytest

PROJECT_ROOT  = Path(__file__).parent.parent
JS_FILE       = PROJECT_ROOT / "web" / "actionable.js"
CSS_FILE      = PROJECT_ROOT / "web" / "styles.css"
RESULT_FILE   = PROJECT_ROOT / "AGENT_RESULT.md"


# ── Fixtures ──────────────────────────────────────────────────────────────────

@pytest.fixture(scope="module")
def js_text():
    # popup builders moved to actionable_pops.js (2026-10-17) -- search both files
    return JS_FILE.read_text(encoding="utf-8") + "\n" + (JS_FILE.parent / "actionable_pops.js").read_text(encoding="utf-8")


@pytest.fixture(scope="module")
def css_text():
    return CSS_FILE.read_text(encoding="utf-8")


@pytest.fixture(scope="module")
def result_text():
    return RESULT_FILE.read_text(encoding="utf-8")


# ── Helpers ───────────────────────────────────────────────────────────────────

def extract_function_body(js: str, fn_name: str) -> str:
    """Return the body (including braces) of the first function matching fn_name."""
    start = js.find(f"function {fn_name}(")
    assert start != -1, f"function {fn_name}() not found in actionable.js"
    brace_start = js.index("{", start)
    depth = 0
    for i, ch in enumerate(js[brace_start:], start=brace_start):
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return js[brace_start: i + 1]
    raise AssertionError(f"Could not find closing brace of {fn_name}()")


# ── Check 1: Syntax ───────────────────────────────────────────────────────────

class TestSyntax:
    def test_node_check_passes(self):
        """node --check must exit 0 — no syntax errors in actionable.js."""
        result = subprocess.run(
            ["node", "--check", str(JS_FILE)],
            capture_output=True,
            text=True,
        )
        assert result.returncode == 0, (
            f"node --check failed (exit {result.returncode}):\n"
            f"stdout: {result.stdout}\nstderr: {result.stderr}"
        )


# ── Checks 2–3: AGENT_RESULT.md content ───────────────────────────────────────
# TestAgentResultFile — RETIRED (TASK_112 test-debt cleanup, 2026-07-04).
# AGENT_RESULT.md was a one-time deliverable of the AGENT_WORK_31 task (a
# hand-written root-cause writeup for 4 specific symbols, HYG/DAR/GOOGL/BUG)
# — it is not a durable project artifact; it was never committed and no
# longer exists on disk (confirmed: FileNotFoundError). This is the same
# implementation-snapshot pattern as file-tail/handoff-content pins (Cat A
# per docs/audit/test_debt_review.md) — the finalCall() gate/guard behavior
# these symbols were meant to demonstrate is independently covered by
# TestGateBranchesUseGateConfidence / TestNoFalseHighOnGateBranches /
# TestHighPreservedOnGenuineAlignBranches below, which test the actual
# source code rather than a scratch analysis document.


# ── Checks 4–9: Gate/guard branches use confidence:'gate' ────────────────────

class TestGateBranchesUseGateConfidence:

    def test_dont_initiate_guard_uses_gate(self, js_text):
        """
        Don't-initiate guard (!isHeld && !srcIsBuy) must return confidence:'gate'.
        """
        body = extract_function_body(js_text, "finalCall")
        guard_idx = body.find("if (!isHeld && !srcIsBuy)")
        assert guard_idx != -1, "Don't-initiate guard (!isHeld && !srcIsBuy) not found"
        guard_block = body[guard_idx: guard_idx + 300]
        assert re.search(r"confidence\s*:\s*['\"]gate['\"]", guard_block), (
            "Don't-initiate guard does not return confidence:'gate'. "
            f"Block: {guard_block!r}"
        )

    def test_dont_initiate_gatereason_contains_hold(self, js_text):
        """Don't-initiate gateReason must contain 'hold' (not 'align')."""
        body = extract_function_body(js_text, "finalCall")
        guard_idx = body.find("if (!isHeld && !srcIsBuy)")
        assert guard_idx != -1
        guard_block = body[guard_idx: guard_idx + 300]
        has_hold = "hold" in guard_block.lower() or "Hold" in guard_block
        assert has_hold, (
            "Don't-initiate gateReason does not mention 'hold'. "
            f"Block: {guard_block!r}"
        )

    def test_neutral_hold_uses_gate(self, js_text):
        """
        Neutral-hold branch (Sources neutral + Technical neutral — no active signal)
        must use confidence:'gate'.
        """
        body = extract_function_body(js_text, "finalCall")
        # Find the neutral-hold comment — the last else inside the techIsNeutral block
        neutral_marker = "no active signal" in body.lower() or "No active signal" in body
        assert neutral_marker, (
            "Neutral-hold branch comment 'No active signal' not found — "
            "the branch may be missing or renamed"
        )
        # Find where it appears and check gateReason is set
        idx = body.lower().find("no active signal")
        assert idx != -1
        vicinity = body[max(0, idx - 50): idx + 200]
        assert re.search(r"confidence\s*=\s*['\"]gate['\"]", vicinity) or \
               re.search(r"confidence\s*:\s*['\"]gate['\"]", vicinity), (
            f"Neutral-hold branch does not use confidence='gate'. Context: {vicinity!r}"
        )


# ── Check 10: _finalCallHtml() handles confidence:'gate' ─────────────────────

class TestFinalCallHtmlGateBadge:

    def test_final_call_html_gate_uses_gatereason_as_title(self, js_text):
        """_finalCallHtml() gate badge title must use gateReason (per-branch text)."""
        body = extract_function_body(js_text, "_finalCallHtml")
        # gateReason should be used as the title attribute of the badge
        assert "gateReason" in body or "fc.gateReason" in body, (
            "_finalCallHtml() gate badge does not use gateReason for its title — "
            "all gate badges will show the same generic tooltip"
        )

# ── Check 11: .fc-conf-gate in styles.css ────────────────────────────────────

class TestCssGateClass:

    def test_fc_conf_gate_class_exists(self, css_text):
        """.fc-conf-gate CSS class must be present in styles.css."""
        assert ".fc-conf-gate" in css_text, (
            ".fc-conf-gate class not found in web/styles.css — gate badges will be unstyled"
        )

    def test_fc_conf_gate_has_background(self, css_text):
        """.fc-conf-gate must define a background color."""
        idx = css_text.find(".fc-conf-gate")
        assert idx != -1
        rule_block = css_text[idx: idx + 200]
        assert "background" in rule_block, (
            ".fc-conf-gate CSS rule does not set a background color. "
            f"Rule: {rule_block!r}"
        )

    def test_fc_conf_gate_has_color(self, css_text):
        """.fc-conf-gate must define a text color."""
        idx = css_text.find(".fc-conf-gate")
        assert idx != -1
        rule_block = css_text[idx: idx + 200]
        assert "color" in rule_block, (
            ".fc-conf-gate CSS rule does not set a text color. "
            f"Rule: {rule_block!r}"
        )

    def test_fc_conf_gate_has_border(self, css_text):
        """.fc-conf-gate should define a border (distinguishing it from high/mixed)."""
        idx = css_text.find(".fc-conf-gate")
        assert idx != -1
        rule_block = css_text[idx: idx + 200]
        assert "border" in rule_block, (
            ".fc-conf-gate CSS rule does not set a border. "
            f"Rule: {rule_block!r}"
        )

    def test_fc_conf_gate_color_different_from_high(self, css_text):
        """
        .fc-conf-gate should use a different background from .fc-conf-high (green).
        High uses #d1fae5 (green); gate should be grey/slate.
        """
        high_idx = css_text.find(".fc-conf-high")
        gate_idx = css_text.find(".fc-conf-gate")
        assert high_idx != -1, ".fc-conf-high class missing from styles.css"
        assert gate_idx != -1, ".fc-conf-gate class missing from styles.css"

        high_block = css_text[high_idx: high_idx + 150]
        gate_block = css_text[gate_idx: gate_idx + 150]

        # Extract background values (crude but sufficient)
        high_bg = re.search(r"background\s*:\s*([^;]+)", high_block)
        gate_bg = re.search(r"background\s*:\s*([^;]+)", gate_block)

        if high_bg and gate_bg:
            assert high_bg.group(1).strip() != gate_bg.group(1).strip(), (
                ".fc-conf-gate has the SAME background as .fc-conf-high — "
                "it will look identical to the 'High' badge. "
                f"high bg: {high_bg.group(1)!r}, gate bg: {gate_bg.group(1)!r}"
            )


# ── Check 12: confidence:'high' NOT in gate/guard branches ───────────────────

class TestNoFalseHighOnGateBranches:

    def test_dont_initiate_no_high(self, js_text):
        """Don't-initiate guard (!isHeld && !srcIsBuy) must not contain confidence:'high'."""
        body = extract_function_body(js_text, "finalCall")
        guard_idx = body.find("if (!isHeld && !srcIsBuy)")
        assert guard_idx != -1
        guard_block = body[guard_idx: guard_idx + 300]

        high_count = len(re.findall(r"confidence\s*:\s*['\"]high['\"]", guard_block))
        assert high_count == 0, (
            f"Don't-initiate guard still returns confidence:'high' ({high_count} time(s)). "
            f"Block: {guard_block!r}"
        )

    def test_neutral_hold_no_high(self, js_text):
        """Neutral-hold branch (no active signal) must not assign confidence='high'."""
        body = extract_function_body(js_text, "finalCall")
        neutral_idx = body.lower().find("no active signal")
        assert neutral_idx != -1, "'No active signal' comment not found in finalCall()"
        vicinity = body[max(0, neutral_idx - 50): neutral_idx + 200]

        high_count = len(re.findall(r"confidence\s*=\s*['\"]high['\"]", vicinity))
        assert high_count == 0, (
            f"Neutral-hold vicinity still assigns confidence='high' ({high_count} time(s)). "
            f"Context: {vicinity!r}"
        )


# ── Check 13: confidence:'high' IS present in genuine align branches ──────────

class TestHighPreservedOnGenuineAlignBranches:

    def test_src_buy_tech_buy_ternary_still_high(self, js_text):
        """
        srcIsBuy + techIsBuy (both say buy) genuine-align branch must still produce
        confidence='high' via the (srcIsBuy) ? 'high' : 'mixed' ternary.
        """
        body = extract_function_body(js_text, "finalCall")
        pattern = r"confidence\s*=\s*\(\s*srcIsBuy\s*\)\s*\?\s*['\"]high['\"]"
        assert re.search(pattern, body), (
            "finalCall() srcIsBuy ternary producing confidence='high' not found — "
            "genuine buy-align branch was accidentally changed"
        )


# ── Check 14: gateReason declared in shared scope ────────────────────────────

class TestGateReasonScopeDeclaration:

    def test_gatereason_declared_in_shared_scope(self, js_text):
        """
        gateReason must be declared (var/let/const) in the shared scope of finalCall()
        so all branches can set it before the final return statement.
        """
        body = extract_function_body(js_text, "finalCall")
        # The shared declaration is something like:
        # var fcDisp, fcStrength, confidence, gateReason;
        pattern = r"var\s+[^;]*gateReason|let\s+[^;]*gateReason|const\s+[^;]*gateReason"
        assert re.search(pattern, body), (
            "gateReason is not declared in the shared-variable scope of finalCall() — "
            "it may be block-scoped in one branch but referenced in another, "
            "which would cause undefined errors"
        )

    def test_final_return_uses_gatereason_or_null(self, js_text):
        """
        The final return statement in finalCall() must include gateReason (or gateReason||null)
        so gate branches propagate their reason to the caller.
        """
        body = extract_function_body(js_text, "finalCall")
        # Find the last return { block (the shared return at the bottom of finalCall)
        last_return_idx = body.rfind("return {")
        assert last_return_idx != -1
        return_block = body[last_return_idx: last_return_idx + 200]
        assert "gateReason" in return_block, (
            "Final return statement in finalCall() does not include gateReason — "
            "gate branches' reason strings will be lost. "
            f"Return block: {return_block!r}"
        )


# ── Check 15: No new git commits ─────────────────────────────────────────────
# TestNoNewCommits — RETIRED (TASK_112 test-debt cleanup, 2026-07-04). Pinned
# an exact git HEAD commit hash (b764d89) and a working-tree "modified, not
# committed" git-status snapshot from the moment AGENT_WORK_31 was authored.
# Both are permanently stale the instant any later commit lands (confirmed:
# HEAD is now b5d0491, several commits later, and actionable.js has long
# since been committed clean). Same Cat A git-status/commit pin pattern as
# `TestNoGitCommit`, already retired in test_agent_work_18.py (TASK_111).
