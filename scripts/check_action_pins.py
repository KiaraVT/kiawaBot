#!/usr/bin/env python3
"""Verify that every GitHub Actions reference is pinned to an immutable revision.

Workflows and composite actions must reference third-party actions by a full
40-character commit SHA. Local actions and docker images are allowed, and a
docker image must carry a sha256 digest.

Exit codes: 0 = all references pinned, 1 = at least one unpinned reference.
"""

from __future__ import annotations

import re
import sys
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path

WORKFLOWS_DIRECTORY = Path(".github") / "workflows"
ACTIONS_DIRECTORY = Path(".github") / "actions"
ACTION_FILE_NAMES = ("action.yml", "action.yaml")
SCAN_SUFFIXES = {".yml", ".yaml"}
LOCAL_PREFIX = "./"
DOCKER_PREFIX = "docker://"

FULL_SHA_PATTERN = re.compile(r"^[0-9a-f]{40}$")
DOCKER_DIGEST_PATTERN = re.compile(r"^sha256:[0-9a-f]{64}$")
USES_PATTERN = re.compile(r"^\s*(?:-\s*)?uses:\s*(?P<value>\S+)")


@dataclass(frozen=True)
class Violation:
    """One unpinned action reference."""

    path: Path
    line: int
    value: str
    reason: str


def evaluate_reference(value: str) -> str | None:
    """Return the reason a reference is unpinned, or None when it is pinned."""
    cleaned = value.strip().strip('"').strip("'")
    if cleaned.startswith(LOCAL_PREFIX):
        return None
    if cleaned.startswith(DOCKER_PREFIX):
        _, separator, digest = cleaned[len(DOCKER_PREFIX):].rpartition("@")
        if not separator:
            return "docker image reference has no digest"
        if not DOCKER_DIGEST_PATTERN.match(digest):
            return "docker image reference is not a sha256 digest"
        return None
    _, separator, ref = cleaned.rpartition("@")
    if not separator:
        return "reference has no @revision"
    if not FULL_SHA_PATTERN.match(ref):
        return "revision is not a full 40-character commit SHA"
    return None


def iter_action_files(root: Path) -> Iterator[Path]:
    """Yield workflow and composite action files under the given root."""
    workflows = root / WORKFLOWS_DIRECTORY
    if workflows.is_dir():
        for path in sorted(workflows.iterdir()):
            if path.is_file() and path.suffix in SCAN_SUFFIXES:
                yield path
    actions = root / ACTIONS_DIRECTORY
    if actions.is_dir():
        for name in ACTION_FILE_NAMES:
            yield from sorted(actions.glob(f"*/{name}"))


def collect_violations(root: Path) -> list[Violation]:
    """Collect every unpinned action reference under the given root."""
    violations: list[Violation] = []
    for path in iter_action_files(root):
        content = path.read_text(encoding="utf-8")
        for line_number, line in enumerate(content.splitlines(), start=1):
            if line.lstrip().startswith("#"):
                continue
            match = USES_PATTERN.match(line)
            if not match:
                continue
            value = match.group("value")
            reason = evaluate_reference(value)
            if reason is not None:
                violations.append(
                    Violation(path.relative_to(root), line_number, value, reason)
                )
    return violations


def main(root: Path | None = None) -> int:
    """Check the repository and report each unpinned reference."""
    repository_root = root if root is not None else Path(__file__).resolve().parent.parent
    violations = collect_violations(repository_root)
    for violation in violations:
        print(
            f"::error file={violation.path.as_posix()},line={violation.line}::"
            f"Action reference '{violation.value}' is not pinned: {violation.reason}"
        )
    if violations:
        print(
            f"FAILED: {len(violations)} action reference(s) are not pinned",
            file=sys.stderr,
        )
        return 1
    print("SUCCESS: All action references are pinned")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
