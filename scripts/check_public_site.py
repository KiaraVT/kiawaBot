#!/usr/bin/env python3
"""Validate the static public-site artifact boundary.

The site is published on GitHub Pages. Everything in ``site/`` is public, so
this check enforces that the artifact holds only reviewed files and that the
snapshot holds only reviewed fields. A new private field fails the check until
it is added to the field sets in ``scripts/public_site_schema.json``, which this
module and the exporter both read.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from datetime import datetime
from pathlib import Path

REPOSITORY_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_SITE = REPOSITORY_ROOT / "site"
SCHEMA_PATH = Path(__file__).resolve().parent / "public_site_schema.json"

# Limits and field sets are shared with scripts/export_public_site.mjs through
# the schema file so the producer and the checker cannot drift apart.
SCHEMA = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
SNAPSHOT_VERSION = SCHEMA["version"]
LIMITS = SCHEMA["limits"]
MAX_QUOTES = LIMITS["maxQuotes"]
MAX_QUOTE_TEXT_LENGTH = LIMITS["maxQuoteText"]
MAX_NAME_LENGTH = LIMITS["maxName"]
MAX_TOP_STREAKS = LIMITS["maxTopStreaks"]
MAX_SNAPSHOT_BYTES = LIMITS["maxSnapshotBytes"]

FONT_FILES = (
    "fonts/LibreFranklin.woff2",
    "fonts/Cousine-Regular.woff2",
    "fonts/Cousine-Bold.woff2",
    "fonts/LibreFranklin-OFL.txt",
    "fonts/Cousine-OFL.txt",
)
REQUIRED_FILES = (
    "index.html",
    "styles.css",
    "app.js",
    "favicon.svg",
    "data/public.json",
    *FONT_FILES,
)
ALLOWED_SITE_FILES = frozenset(REQUIRED_FILES)

ASCII_FILES = ("index.html", "styles.css", "app.js", "favicon.svg", *FONT_FILES[3:])
FORBIDDEN_CLIENT_TOKENS = ("innerHTML", "new RegExp", "javascript:")
REQUIRED_LIST_IDS = ("quote-list", "current-list", "best-list")

ALLOWED_SNAPSHOT_FIELDS = {
    key: frozenset(value) for key, value in SCHEMA["fields"].items()
}

ISO_UTC_PATTERN = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$")
INLINE_HANDLER_PATTERN = re.compile(r"\son[a-z]+\s*=")
INLINE_SCRIPT_PATTERN = re.compile(r"<script(?![^>]*\bsrc=)[^>]*>")
ASSET_REFERENCE_PATTERN = re.compile(r'\b(?:href|src)="([^"]*)"')


def is_integer(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def is_text(value: object) -> bool:
    return isinstance(value, str)


def check_fields(value: object, allowed: frozenset[str], label: str, failures: list[str]) -> bool:
    if not isinstance(value, dict):
        failures.append(f"{label} must be an object")
        return False
    unexpected = set(value) - allowed
    if unexpected:
        failures.append(f"{label} contains non-public fields: {', '.join(sorted(unexpected))}")
    missing = allowed - set(value)
    if missing:
        failures.append(f"{label} is missing fields: {', '.join(sorted(missing))}")
    return not unexpected and not missing


def check_text(value: object, label: str, limit: int, failures: list[str]) -> None:
    if not is_text(value):
        failures.append(f"{label} must be a string")
        return
    if value.strip() == "":
        failures.append(f"{label} must not be empty")
    if len(value) > limit:
        failures.append(f"{label} must not exceed {limit} characters")


def check_count(value: object, label: str, failures: list[str]) -> None:
    if not is_integer(value) or value < 0:
        failures.append(f"{label} must be a non-negative integer")


def check_quote(value: object, position: int, failures: list[str]) -> None:
    label = f"quotes[{position}]"
    if not check_fields(value, ALLOWED_SNAPSHOT_FIELDS["quote"], label, failures):
        return
    quote_id = value.get("id")
    if not is_integer(quote_id) or quote_id <= 0:
        failures.append(f"{label} id must be a positive integer")
    check_text(value.get("text"), f"{label} text", MAX_QUOTE_TEXT_LENGTH, failures)
    speaker = value.get("speaker")
    if speaker is not None:
        check_text(speaker, f"{label} speaker", MAX_NAME_LENGTH, failures)


def check_quotes(value: object, failures: list[str]) -> int:
    if not isinstance(value, list):
        failures.append("quotes must be an array")
        return 0
    if len(value) > MAX_QUOTES:
        failures.append(f"quotes must not exceed {MAX_QUOTES} entries")
    for position, quote in enumerate(value):
        check_quote(quote, position, failures)
    return len(value)


def check_leaderboard(
    value: object,
    label: str,
    keys: frozenset[str],
    metric: str,
    failures: list[str],
) -> None:
    if not isinstance(value, list):
        failures.append(f"{label} must be an array")
        return
    if len(value) > MAX_TOP_STREAKS:
        failures.append(f"{label} must not exceed {MAX_TOP_STREAKS} entries")
    for position, entry in enumerate(value):
        entry_label = f"{label}[{position}]"
        if not check_fields(entry, keys, entry_label, failures):
            continue
        rank = entry.get("rank")
        if not is_integer(rank) or rank != position + 1:
            failures.append(f"{entry_label} rank must be {position + 1}")
        check_text(entry.get("displayName"), f"{entry_label} displayName", MAX_NAME_LENGTH, failures)
        check_count(entry.get(metric), f"{entry_label} {metric}", failures)


def check_streaks(value: object, failures: list[str]) -> None:
    if not check_fields(value, ALLOWED_SNAPSHOT_FIELDS["streaks"], "stats.streaks", failures):
        return
    check_count(value.get("trackedViewers"), "stats.streaks trackedViewers", failures)
    check_leaderboard(
        value.get("topCurrent"),
        "stats.streaks topCurrent",
        ALLOWED_SNAPSHOT_FIELDS["current"],
        "streak",
        failures,
    )
    check_leaderboard(
        value.get("topBest"),
        "stats.streaks topBest",
        ALLOWED_SNAPSHOT_FIELDS["best"],
        "bestStreak",
        failures,
    )


def check_snapshot_file(data_file: Path, failures: list[str]) -> None:
    try:
        raw = data_file.read_bytes()
    except OSError as error:
        failures.append(f"cannot read {data_file.name}: {error}")
        return
    if len(raw) > MAX_SNAPSHOT_BYTES:
        failures.append(f"public.json must not exceed {MAX_SNAPSHOT_BYTES} bytes")
    try:
        snapshot = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        failures.append(f"cannot read public.json: {error}")
        return
    if not check_fields(snapshot, ALLOWED_SNAPSHOT_FIELDS["root"], "snapshot", failures):
        return
    if snapshot.get("version") != SNAPSHOT_VERSION:
        failures.append(f"snapshot version must be {SNAPSHOT_VERSION}")
    generated_at = snapshot.get("generatedAt")
    if not is_text(generated_at) or not ISO_UTC_PATTERN.match(generated_at):
        failures.append("snapshot generatedAt must be an ISO 8601 UTC string")
    else:
        try:
            datetime.strptime(generated_at.replace("Z", "+0000"), "%Y-%m-%dT%H:%M:%S.%f%z")
        except ValueError:
            try:
                datetime.strptime(generated_at.replace("Z", "+0000"), "%Y-%m-%dT%H:%M:%S%z")
            except ValueError:
                failures.append("snapshot generatedAt must be a real date")
    quote_total = check_quotes(snapshot.get("quotes"), failures)
    stats = snapshot.get("stats")
    if not check_fields(stats, ALLOWED_SNAPSHOT_FIELDS["stats"], "stats", failures):
        return
    check_count(stats.get("quoteCount"), "stats quoteCount", failures)
    count = stats.get("quoteCount")
    if is_integer(count) and count < quote_total:
        failures.append("stats quoteCount must cover every published quote")
    check_streaks(stats.get("streaks"), failures)


def check_site_files(site: Path, failures: list[str]) -> None:
    for relative in REQUIRED_FILES:
        if not (site / relative).is_file():
            failures.append(f"missing required file: {relative}")
    for path in sorted(site.rglob("*")):
        if not path.is_file():
            continue
        relative = path.relative_to(site).as_posix()
        if relative not in ALLOWED_SITE_FILES:
            failures.append(f"site contains a non-artifact file: {relative}")


def check_ascii(site: Path, failures: list[str]) -> None:
    for relative in ASCII_FILES:
        path = site / relative
        if not path.is_file():
            continue
        try:
            path.read_text(encoding="ascii")
        except UnicodeDecodeError:
            failures.append(f"{relative} must be 7-bit ASCII")
        except OSError as error:
            failures.append(f"cannot read {relative}: {error}")


def check_client_script(site: Path, failures: list[str]) -> None:
    path = site / "app.js"
    if not path.is_file():
        return
    try:
        source = path.read_text(encoding="utf-8")
    except OSError as error:
        failures.append(f"cannot read app.js: {error}")
        return
    for token in FORBIDDEN_CLIENT_TOKENS:
        if token in source:
            failures.append(f"app.js must not use {token}")


def has_id_attribute(markup: str, tag: str, element_id: str, attribute: str) -> bool:
    """Return whether the tag carrying this id also carries the attribute."""
    pattern = re.compile(
        rf"<{tag}(?=[^>]*\bid=\"{element_id}\")(?=[^>]*\b{attribute})[^>]*>"
    )
    return pattern.search(markup) is not None


def check_heading_order(markup: str, failures: list[str]) -> None:
    positions = []
    for level in (1, 2, 3):
        match = re.search(rf"<h{level}\b", markup)
        positions.append(match.start() if match else -1)
    if len(re.findall(r"<h1\b", markup)) != 1:
        failures.append("index.html must carry exactly one h1")
    if -1 in positions or positions != sorted(positions):
        failures.append("index.html headings must run h1, h2, then h3")


def check_markup(site: Path, failures: list[str]) -> None:
    path = site / "index.html"
    if not path.is_file():
        return
    try:
        markup = path.read_text(encoding="utf-8")
    except OSError as error:
        failures.append(f"cannot read index.html: {error}")
        return
    if 'http-equiv="Content-Security-Policy"' not in markup:
        failures.append("index.html must declare a Content-Security-Policy meta tag")
    if not re.search(r"<html[^>]*\slang=", markup):
        failures.append("index.html must declare a lang attribute")
    if 'name="viewport"' not in markup:
        failures.append("index.html must declare a viewport meta tag")
    if INLINE_HANDLER_PATTERN.search(markup):
        failures.append("index.html must not use inline event handlers")
    if INLINE_SCRIPT_PATTERN.search(markup):
        failures.append("index.html must not use an inline script")
    references = ASSET_REFERENCE_PATTERN.findall(markup)
    for reference in references:
        if reference.startswith("/") or "://" in reference:
            failures.append(f"asset reference must be relative: {reference}")
    if "app.js" not in references:
        failures.append("index.html must reference app.js as the client script")
    if "<noscript>" not in markup:
        failures.append("index.html must carry a noscript notice")
    if not re.search(r'<label[^>]*\bfor="query"', markup):
        failures.append('index.html must label the query input with for="query"')
    if not has_id_attribute(markup, "p", "result-count", 'aria-live="polite"'):
        failures.append('index.html result count must declare aria-live="polite"')
    if not has_id_attribute(markup, "p", "result-count", 'aria-atomic="true"'):
        failures.append('index.html result count must declare aria-atomic="true"')
    if not has_id_attribute(markup, "p", "load-status", 'role="alert"'):
        failures.append('index.html load status must declare role="alert"')
    for element_id in REQUIRED_LIST_IDS:
        if not has_id_attribute(markup, "ol", element_id, 'role="list"'):
            failures.append(f'#{element_id} must keep list semantics with role="list"')
    check_heading_order(markup, failures)


def validate_site(site: Path) -> list[str]:
    """Return every boundary violation found in the site artifact."""
    failures: list[str] = []
    if not site.is_dir():
        return [f"site directory not found: {site}"]
    check_site_files(site, failures)
    check_snapshot_file(site / "data" / "public.json", failures)
    check_markup(site, failures)
    check_client_script(site, failures)
    check_ascii(site, failures)
    return failures


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Validate the public-site artifact.")
    parser.add_argument("--site", type=Path, default=DEFAULT_SITE, help="site artifact directory")
    arguments = parser.parse_args(argv)
    failures = validate_site(arguments.site)
    if not failures:
        print(f"public-site check passed for {arguments.site}")
        return 0
    for failure in failures:
        print(f"public-site check failed: {failure}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
