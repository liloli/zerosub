#!/usr/bin/env python3
"""Check whether NotebookLM auth usage leaves enough quota for one of three audio segments.

One segment used about 9.7% of the 5-hour quota on a Pro account. The 12% minimum leaves room for one segment.
"""
from datetime import datetime
import json
import math
import sys

FIVE_HOUR_MIN_DEFAULT = 12.0
WEEKLY_MIN_DEFAULT = 5.0


def parse_usage_json(raw_text):
    """Extract the JSON object from auth usage output, allowing preceding warnings."""
    text = (raw_text or "").strip()
    if not text:
        raise ValueError("Empty usage output")
    try:
        data = json.loads(text)
    except json.JSONDecodeError:
        lines = [line.strip() for line in text.splitlines() if line.strip()]
        if not lines:
            raise ValueError("Empty usage output")
        data = json.loads(lines[-1])
    if not isinstance(data, dict):
        raise ValueError("Usage JSON must be an object")
    return data


def _is_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _pick_wait_until(failed_windows):
    """Select the latest reset time among the windows with insufficient quota."""
    best_ts = None
    best_raw = None
    for _, _, _, resets_at in failed_windows:
        if not resets_at:
            continue
        try:
            ts = datetime.fromisoformat(resets_at)
        except ValueError:
            if best_raw is None:
                best_raw = resets_at
            continue
        if best_ts is None or ts > best_ts:
            best_ts = ts
            best_raw = resets_at
    return best_raw


def evaluate_quota(payload, five_hour_min=FIVE_HOUR_MIN_DEFAULT, weekly_min=WEEKLY_MIN_DEFAULT):
    """Require at least 12% of the 5-hour quota and 5% of the weekly quota."""
    if not payload.get("ok"):
        return {
            "ok": False,
            "decision": "error",
            "reason": payload.get("reason") or "NotebookLM usage lookup failed",
            "wait_until": None,
        }

    windows = payload.get("windows")
    if not isinstance(windows, dict):
        return {
            "ok": False,
            "decision": "unknown",
            "reason": "NotebookLM returned no usage windows",
            "wait_until": None,
        }

    five = windows.get("five_hour")
    week = windows.get("weekly")
    if (
        not isinstance(five, dict)
        or not isinstance(week, dict)
        or not _is_number(five.get("remaining_percent"))
        or not _is_number(week.get("remaining_percent"))
    ):
        return {
            "ok": False,
            "decision": "unknown",
            "reason": "NotebookLM usage windows lack valid remaining percentages",
            "wait_until": None,
        }

    five_pct = float(five["remaining_percent"])
    week_pct = float(week["remaining_percent"])
    failed = []
    if five_pct < five_hour_min:
        failed.append(("5-hour window", five_pct, five_hour_min, five.get("resets_at")))
    if week_pct < weekly_min:
        failed.append(("Weekly window", week_pct, weekly_min, week.get("resets_at")))

    if failed:
        details = "; ".join(
            f"{label} remaining {pct:.2f}% < {threshold:.0f}%"
            for label, pct, threshold, _ in failed
        )
        return {
            "ok": False,
            "decision": "wait",
            "reason": details,
            "wait_until": _pick_wait_until(failed),
            "five_hour": five,
            "weekly": week,
        }

    return {
        "ok": True,
        "decision": "ok",
        "reason": f"Sufficient quota (5-hour remaining: {five_pct:.2f}%, weekly remaining: {week_pct:.2f}%)",
        "wait_until": None,
        "five_hour": five,
        "weekly": week,
    }

if __name__ == "__main__":
    print(json.dumps(evaluate_quota(parse_usage_json(sys.stdin.read())), ensure_ascii=False))
