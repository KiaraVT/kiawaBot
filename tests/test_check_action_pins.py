from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from scripts.check_action_pins import collect_violations, main

FULL_SHA = "0123456789abcdef0123456789abcdef01234567"
WORKFLOW = ".github/workflows"
COMPOSITE = ".github/actions/example"


def write_action_file(root: Path, relative: str, body: str) -> Path:
    path = root / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(body, encoding="utf-8")
    return path


class CheckActionPinsTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.root = Path(self.temp_dir.name)

    def tearDown(self) -> None:
        self.temp_dir.cleanup()

    def test_full_sha_pin_passes(self) -> None:
        write_action_file(
            self.root,
            f"{WORKFLOW}/ci.yml",
            f"jobs:\n  a:\n    steps:\n      - uses: actions/checkout@{FULL_SHA}\n",
        )
        self.assertEqual(collect_violations(self.root), [])

    def test_reusable_workflow_pin_passes(self) -> None:
        write_action_file(
            self.root,
            f"{WORKFLOW}/ci.yml",
            f"jobs:\n  a:\n    uses: owner/repo/.github/workflows/w.yml@{FULL_SHA}\n",
        )
        self.assertEqual(collect_violations(self.root), [])

    def test_local_action_passes(self) -> None:
        write_action_file(
            self.root,
            f"{WORKFLOW}/ci.yml",
            "jobs:\n  a:\n    steps:\n      - uses: ./.github/actions/example\n",
        )
        self.assertEqual(collect_violations(self.root), [])

    def test_docker_digest_passes(self) -> None:
        digest = "sha256:" + "a" * 64
        write_action_file(
            self.root,
            f"{WORKFLOW}/ci.yml",
            f"jobs:\n  a:\n    steps:\n      - uses: docker://alpine@{digest}\n",
        )
        self.assertEqual(collect_violations(self.root), [])

    def test_version_tag_pin_fails(self) -> None:
        write_action_file(
            self.root,
            f"{WORKFLOW}/ci.yml",
            "jobs:\n  a:\n    steps:\n      - uses: actions/checkout@v4\n",
        )
        violations = collect_violations(self.root)
        self.assertEqual(len(violations), 1)
        self.assertIn("actions/checkout@v4", violations[0].value)
        self.assertEqual(violations[0].line, 4)

    def test_branch_pin_fails(self) -> None:
        write_action_file(
            self.root,
            f"{WORKFLOW}/ci.yml",
            "jobs:\n  a:\n    steps:\n      - uses: actions/checkout@main\n",
        )
        self.assertEqual(len(collect_violations(self.root)), 1)

    def test_short_sha_pin_fails(self) -> None:
        write_action_file(
            self.root,
            f"{WORKFLOW}/ci.yml",
            "jobs:\n  a:\n    steps:\n      - uses: actions/checkout@3d3c42e\n",
        )
        self.assertEqual(len(collect_violations(self.root)), 1)

    def test_docker_tag_pin_fails(self) -> None:
        write_action_file(
            self.root,
            f"{WORKFLOW}/ci.yml",
            "jobs:\n  a:\n    steps:\n      - uses: docker://alpine:3.20\n",
        )
        self.assertEqual(len(collect_violations(self.root)), 1)

    def test_quoted_value_with_version_comment_passes(self) -> None:
        write_action_file(
            self.root,
            f"{WORKFLOW}/ci.yml",
            (
                "jobs:\n  a:\n    steps:\n"
                f'      - uses: "actions/checkout@{FULL_SHA}" # v4.1.0\n'
            ),
        )
        self.assertEqual(collect_violations(self.root), [])

    def test_comment_line_is_ignored(self) -> None:
        write_action_file(
            self.root,
            f"{WORKFLOW}/ci.yml",
            "jobs:\n  a:\n    steps:\n      # uses: actions/checkout@v4\n",
        )
        self.assertEqual(collect_violations(self.root), [])

    def test_composite_action_file_is_scanned(self) -> None:
        write_action_file(
            self.root,
            f"{COMPOSITE}/action.yml",
            "runs:\n  steps:\n    - uses: actions/checkout@v4\n",
        )
        self.assertEqual(len(collect_violations(self.root)), 1)

    def test_main_reports_failure_and_success(self) -> None:
        write_action_file(
            self.root,
            f"{WORKFLOW}/ci.yml",
            "jobs:\n  a:\n    steps:\n      - uses: actions/checkout@v4\n",
        )
        self.assertEqual(main(self.root), 1)

        write_action_file(
            self.root,
            f"{WORKFLOW}/ci.yml",
            f"jobs:\n  a:\n    steps:\n      - uses: actions/checkout@{FULL_SHA}\n",
        )
        self.assertEqual(main(self.root), 0)


if __name__ == "__main__":
    unittest.main()
