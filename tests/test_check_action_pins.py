from __future__ import annotations

import contextlib
import io
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from scripts import check_action_pins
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

    def test_truncated_docker_digest_fails(self) -> None:
        truncated = "sha256:" + "a" * 63
        write_action_file(
            self.root,
            f"{WORKFLOW}/ci.yml",
            f"jobs:\n  a:\n    steps:\n      - uses: docker://alpine@{truncated}\n",
        )
        violations = collect_violations(self.root)
        self.assertEqual(len(violations), 1)
        self.assertIn("not a sha256 digest", violations[0].reason)

    def test_non_sha_docker_digest_fails(self) -> None:
        sha1 = "sha1:" + "a" * 40
        write_action_file(
            self.root,
            f"{WORKFLOW}/ci.yml",
            f"jobs:\n  a:\n    steps:\n      - uses: docker://alpine@{sha1}\n",
        )
        violations = collect_violations(self.root)
        self.assertEqual(len(violations), 1)
        self.assertIn("not a sha256 digest", violations[0].reason)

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

    def test_alternate_workflow_extension_is_scanned(self) -> None:
        for name in ("ci.yml", "ci.yaml"):
            write_action_file(
                self.root,
                f"{WORKFLOW}/{name}",
                "jobs:\n  a:\n    steps:\n      - uses: actions/checkout@v4\n",
            )
        scanned = {violation.path.name for violation in collect_violations(self.root)}
        self.assertEqual(scanned, {"ci.yml", "ci.yaml"})

    def test_alternate_composite_file_name_is_scanned(self) -> None:
        for name in ("action.yml", "action.yaml"):
            write_action_file(
                self.root,
                f"{COMPOSITE}/{name}",
                "runs:\n  steps:\n    - uses: actions/checkout@v4\n",
            )
        scanned = {violation.path.name for violation in collect_violations(self.root)}
        self.assertEqual(scanned, {"action.yml", "action.yaml"})

    def test_main_annotates_the_offending_reference(self) -> None:
        write_action_file(
            self.root,
            f"{WORKFLOW}/ci.yml",
            "jobs:\n  a:\n    steps:\n      - uses: actions/checkout@v4\n",
        )
        stdout = io.StringIO()
        stderr = io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            exit_code = main(self.root)

        self.assertEqual(exit_code, 1)
        self.assertIn("file=.github/workflows/ci.yml,line=4", stdout.getvalue())
        self.assertIn("revision is not a full 40-character commit SHA", stdout.getvalue())
        self.assertIn(
            "FAILED: 1 action reference(s) are not pinned",
            stderr.getvalue(),
        )

    def test_main_without_an_argument_scans_the_module_repository_root(self) -> None:
        write_action_file(
            self.root,
            f"{WORKFLOW}/ci.yml",
            "jobs:\n  a:\n    steps:\n      - uses: actions/checkout@v4\n",
        )
        scripts_directory = self.root / "scripts"
        scripts_directory.mkdir()
        stdout = io.StringIO()
        stderr = io.StringIO()
        module_file = str(scripts_directory / "check_action_pins.py")

        with mock.patch.object(check_action_pins, "__file__", module_file):
            with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                exit_code = main()

        self.assertEqual(exit_code, 1)
        self.assertIn("file=.github/workflows/ci.yml,line=4", stdout.getvalue())

    def test_main_passes_a_clean_tree(self) -> None:
        write_action_file(
            self.root,
            f"{WORKFLOW}/ci.yml",
            f"jobs:\n  a:\n    steps:\n      - uses: actions/checkout@{FULL_SHA}\n",
        )
        self.assertEqual(main(self.root), 0)


if __name__ == "__main__":
    unittest.main()
