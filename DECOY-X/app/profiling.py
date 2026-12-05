"""Explainable attacker skill profiling based on timing and technique heuristics."""
from __future__ import annotations

import statistics
from datetime import datetime
from typing import Any

from .detection import PATTERNS

RECON_COMMANDS = (
    "whoami",
    "id",
    "uname",
    "ls",
    "pwd",
    "hostname",
    "ps",
    "ss",
    "netstat",
    "ip",
)


def _timestamp(event: dict[str, Any]) -> float:
    return datetime.fromisoformat(event["ts"]).timestamp()


def profile(events: list[dict[str, Any]]) -> dict[str, Any]:
    """Classify an attacker session into Automated Bot, Script Kiddie, or Targeted Human Operator."""
    count = len(events)
    if count < 3:
        return {
            "label": "Insufficient data",
            "confidence": 0,
            "evidence": ["Fewer than 3 events from this source"],
            "events": count,
        }

    timestamps = [_timestamp(ev) for ev in events]
    gaps = [later - earlier for earlier, later in zip(timestamps, timestamps[1:])]
    median_gap = statistics.median(gaps)
    mean_gap = statistics.mean(gaps)
    variation = (statistics.pstdev(gaps) / mean_gap) if mean_gap > 0 else 0.0

    texts = [" ".join(ev["details"].values()) for ev in events]
    techniques = {
        label
        for text in texts
        for regex, _, label in PATTERNS
        if regex.search(text)
    }
    commands = [
        ev["details"].get("command", "")
        for ev in events
        if ev["event_type"] == "terminal_command"
    ]
    assets = {ev["asset"] for ev in events}
    logins = sum(ev["event_type"] in ("login_attempt", "honeyuser_auth") for ev in events)
    recon_count = sum(
        1 for cmd in commands if cmd.split() and cmd.split()[0] in RECON_COMMANDS
    )
    reached_high_value = any(
        ev["event_type"] in ("canary_access", "honeyuser_auth") for ev in events
    )

    chars_per_sec: list[float] = []
    for idx, ev in enumerate(events[1:], start=1):
        if ev["event_type"] == "terminal_command" and gaps[idx - 1] > 0:
            chars_per_sec.append(len(ev["details"].get("command", "")) / gaps[idx - 1])

    bot: list[tuple[int, str]] = []
    kiddie: list[tuple[int, str]] = []
    operator: list[tuple[int, str]] = []

    if median_gap < 1.0:
        bot.append((3, f"Median {median_gap:.1f}s between actions is faster than a human"))
    if count >= 5 and variation < 0.35:
        bot.append((2, f"Very regular timing (variation {variation:.2f})"))
    if logins >= 4:
        bot.append((2, f"{logins} credential attempts looks like password spraying"))
    if chars_per_sec and statistics.median(chars_per_sec) > 15:
        bot.append((1, "Commands arrive faster than anyone types"))

    if 1 <= len(techniques) <= 3:
        tech_list = ", ".join(sorted(techniques))
        kiddie.append((2, f"Uses {len(techniques)} well-known attack pattern(s): {tech_list}"))
    if any("Download tool" in t or "Reverse-shell" in t for t in techniques):
        kiddie.append((1, "Fetches or runs a public tool"))
    if 1.0 <= median_gap < 6.0 and variation < 0.8:
        kiddie.append((1, "Moderate, fairly steady pace"))

    if 1.5 <= median_gap <= 180.0 and variation >= 0.5:
        operator.append(
            (
                3,
                f"Human-paced and irregular timing (median {median_gap:.1f}s, variation {variation:.2f})",
            )
        )
    if len(techniques) >= 3:
        operator.append((2, f"Combines {len(techniques)} different techniques"))
    if len(assets) >= 3:
        operator.append((1, f"Explored {len(assets)} different decoy assets"))
    if recon_count >= 2:
        operator.append((1, "Runs reconnaissance commands before acting"))
    if reached_high_value and len(assets) >= 3:
        operator.append((1, "Moved on to credentials or bait data after exploring"))

    buckets = {
        "Automated Bot": bot,
        "Script Kiddie": kiddie,
        "Targeted Human Operator": operator,
    }
    points = {label: sum(weight for weight, _ in items) for label, items in buckets.items()}
    best_label = max(points, key=lambda key: points[key])
    total_points = sum(points.values()) or 1

    return {
        "label": best_label if points[best_label] else "Unclassified",
        "confidence": round(points[best_label] / total_points, 2),
        "evidence": [reason for _, reason in buckets[best_label]],
        "events": count,
        "scores": points,
    }
