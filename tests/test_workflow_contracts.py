"""Tests verifying GitHub Actions workflow structural contracts."""

import json
from pathlib import Path
import re
import unittest

from scripts.check_action_pins import collect_violations


PERSONAS_REF = "9d9b9e719975ee42e0add010fb51ac068f5eeda8"
PERSONA_WORKFLOW = "persona-review.yml"
LABEL_WORKFLOW = "persona-review-labels.yml"
RETIRED_WORKFLOWS = ("quality-review-pr.yml", "security-review-pr.yml")
RETIRED_UPSTREAMS = ("abuzucom/euler", "abuzucom/foucault")
RETIRED_ADAPTER_FILES = (
    "ci/build_pr_case.py",
    "ci/call_model.py",
    "ci/run_model_command.py",
    "ci/model_providers.json",
    "scripts/check_pr_review_response.py",
)
# Persona name, wrapper file, check name, scan label, and policy document.
PERSONAS = (
    ("foucault", "foucault-security-review.yml", "foucault / security", "foucault-scan-requested",
     "docs/pr-security-review.md"),
    ("euler", "euler-quality-review.yml", "euler / quality", "euler-scan-requested",
     "docs/pr-quality-review.md"),
    ("generay", "generay-time-review.yml", "generay / time", "generay-scan-requested",
     "docs/pr-time-review.md"),
    ("adorno", "adorno-ui-review.yml", "adorno / ui", "adorno-scan-requested",
     "docs/pr-ui-review.md"),
    ("havel", "havel-privacy-review.yml", "havel / privacy", "havel-scan-requested",
     "docs/pr-privacy-review.md"),
)
POLICY_DOCUMENTS = tuple(document for _persona, _wrapper, _check, _label, document in PERSONAS)
ALWAYS_ON_PERSONAS = ("foucault", "euler")
LABEL_PERSONAS = ("generay", "adorno", "havel")


def extract_workflow_jobs(content: str) -> dict[str, str]:
    """Extract workflow job text blocks from a YAML workflow file."""
    jobs: dict[str, str] = {}
    current_job: str | None = None
    lines: list[str] = []
    in_jobs_section = False
    for line in content.splitlines():
        if line.startswith("jobs:"):
            in_jobs_section = True
            continue
        if not in_jobs_section:
            continue
        if line and not line.startswith(" ") and not line.startswith("#"):
            break
        if line.startswith("  ") and not line.startswith("   ") and ":" in line:
            key = line.strip().split(":")[0].strip()
            if current_job:
                jobs[current_job] = "\n".join(lines)
                lines = []
            current_job = key
        elif current_job:
            lines.append(line)
    if current_job:
        jobs[current_job] = "\n".join(lines)
    return jobs


class WorkflowContractsTestCase(unittest.TestCase):
    """Verify structural validity and API contracts for PR review workflows."""

    def setUp(self) -> None:
        """Locate repository workflow directory."""
        self.repo_root = Path(__file__).resolve().parent.parent
        self.workflows_dir = self.repo_root / ".github" / "workflows"
        self.persona_workflow = self.workflows_dir / PERSONA_WORKFLOW
        self.persona_content = self.persona_workflow.read_text(encoding="utf-8")
        self.persona_jobs = extract_workflow_jobs(self.persona_content)
        self.label_workflow = self.workflows_dir / LABEL_WORKFLOW
        self.label_content = self.label_workflow.read_text(encoding="utf-8")
        self.label_jobs = extract_workflow_jobs(self.label_content)

    def test_retired_review_workflows_are_removed(self) -> None:
        """The superseded euler and foucault caller files must be gone."""
        for retired in RETIRED_WORKFLOWS:
            self.assertFalse(
                (self.workflows_dir / retired).exists(),
                f"{retired} must not exist after the agents-personas migration.",
            )
        self.assertTrue(
            self.persona_workflow.exists(),
            f"{PERSONA_WORKFLOW} must exist as the persona review caller.",
        )

    def test_retired_upstream_repositories_are_not_referenced(self) -> None:
        """No workflow may call the superseded upstream repositories."""
        for workflow_file in sorted(self.workflows_dir.glob("*.yml")):
            content = workflow_file.read_text(encoding="utf-8")
            for retired in RETIRED_UPSTREAMS:
                self.assertNotIn(
                    retired,
                    content,
                    f"{workflow_file.name} must not reference {retired}.",
                )

    def test_persona_jobs_use_the_agents_personas_pin(self) -> None:
        """Both persona jobs must call the agents-personas persona wrappers."""
        expected = {
            "foucault": "foucault-security-review.yml",
            "euler": "euler-quality-review.yml",
        }
        for job_name, wrapper in expected.items():
            self.assertIn(job_name, self.persona_jobs)
            job_body = self.persona_jobs[job_name]
            self.assertIn(
                f"uses: abuzucom/agents-personas/.github/workflows/{wrapper}@{PERSONAS_REF}",
                job_body,
                f"Job '{job_name}' must pin the {wrapper} wrapper at the release commit.",
            )

    def test_persona_jobs_pass_the_same_commit_sha_to_personas_ref(self) -> None:
        """The personas_ref input must match the uses pin exactly."""
        for job_name in ("foucault", "euler"):
            job_body = self.persona_jobs[job_name]
            match = re.search(r'personas_ref:\s*"([0-9a-f]{40})"', job_body)
            self.assertIsNotNone(
                match,
                f"Job '{job_name}' must pass a full commit SHA through personas_ref.",
            )
            self.assertEqual(match.group(1), PERSONAS_REF)
            uses_pin = re.search(r"@([0-9a-f]{40})\s*$", job_body, re.MULTILINE)
            self.assertIsNotNone(uses_pin)
            self.assertEqual(uses_pin.group(1), match.group(1))

    def test_persona_jobs_do_not_declare_environment(self) -> None:
        """Reusable workflow caller jobs must not define environment key."""
        for jobs in (self.persona_jobs, self.label_jobs):
            for job_name, job_body in jobs.items():
                has_uses = bool(re.search(r"^\s+uses:", job_body, re.MULTILINE))
                if has_uses:
                    has_environment = bool(
                        re.search(r"^\s+environment:", job_body, re.MULTILINE)
                    )
                    self.assertFalse(
                        has_environment,
                        (
                            f"Job '{job_name}' defines 'environment' while invoking a "
                            "reusable workflow. GitHub Actions rejects 'environment' "
                            "on caller jobs with 'uses'."
                        ),
                    )

    def test_label_caller_uses_pull_request_target(self) -> None:
        """The label caller must run from the default branch on a label event."""
        self.assertIn("pull_request_target:", self.label_content)
        self.assertIn("types: [labeled, synchronize, unlabeled]", self.label_content)
        self.assertNotIn("workflow_run:", self.label_content)

    def test_label_caller_jobs_require_their_scan_label(self) -> None:
        """Each label persona must run only for its own scan label."""
        for persona, _wrapper, _check, label, _document in PERSONAS:
            if persona not in self.label_jobs:
                continue
            job_body = self.label_jobs[persona]
            self.assertIn(f"'{label}'", job_body)
            self.assertIn("github.event.label.name == 'stop-requested'", job_body)

    def test_label_caller_jobs_pin_the_persona_wrappers(self) -> None:
        """Each label persona must call its wrapper at the release commit."""
        for persona, wrapper, _check, _label, _document in PERSONAS:
            if persona not in self.label_jobs:
                continue
            job_body = self.label_jobs[persona]
            self.assertIn(
                f"uses: abuzucom/agents-personas/.github/workflows/{wrapper}@{PERSONAS_REF}",
                job_body,
            )
            match = re.search(r'personas_ref:\s*"([0-9a-f]{40})"', job_body)
            self.assertIsNotNone(match)
            self.assertEqual(match.group(1), PERSONAS_REF)

    def test_generay_excludes_test_files_from_the_prescan(self) -> None:
        """The generay prescan must skip test files."""
        self.assertIn('exclude_paths: "tests/**"', self.label_jobs["generay"])

    def test_havel_declares_no_legal_scope(self) -> None:
        """The havel caller must not assert a legal regime scope."""
        self.assertIn('regimes: ""', self.label_jobs["havel"])

    def test_label_caller_annotate_job_links_the_policy_documents(self) -> None:
        """The label caller must link each persona to its policy document."""
        job_body = self.label_jobs["annotate"]
        self.assertIn("!cancelled()", job_body)
        for persona, _wrapper, check, _label, document in PERSONAS:
            if persona not in self.label_jobs:
                continue
            self.assertIn(document, job_body)
            self.assertIn(f"persona-review: {check}", job_body)

    def test_local_policy_documents_exist(self) -> None:
        """Each persona must have a local policy document."""
        for document in POLICY_DOCUMENTS:
            self.assertTrue(
                (self.repo_root / document).is_file(),
                f"{document} must exist for the policy drift check.",
            )

    def test_review_jobs_support_ollama_and_model_api_keys(self) -> None:
        """Every persona job must support OLLAMA_API_KEY."""
        for jobs, job_names in (
            (self.persona_jobs, ALWAYS_ON_PERSONAS),
            (self.label_jobs, LABEL_PERSONAS),
        ):
            for job_name in job_names:
                job_body = jobs[job_name]
                self.assertIn(
                    "secrets.OLLAMA_API_KEY",
                    job_body,
                    (
                        f"Job '{job_name}' must reference secrets.OLLAMA_API_KEY so "
                        "environments using OLLAMA_API_KEY are supported."
                    ),
                )
                self.assertIn("secrets.MODEL_API_KEY", job_body)

    def test_review_jobs_run_for_all_pull_request_ci_outcomes(self) -> None:
        """Review jobs must not let a pull request author suppress reviews."""
        for job_name in ("foucault", "euler"):
            job_body = self.persona_jobs[job_name]
            self.assertIn("github.event.workflow_run.event == 'pull_request'", job_body)
            self.assertNotIn("github.event.workflow_run.conclusion", job_body)

    def test_persona_jobs_route_reviews_through_the_fork_review_environment(self) -> None:
        """Every persona job must opt into the protected fork-review path."""
        for jobs, job_names in (
            (self.persona_jobs, ALWAYS_ON_PERSONAS),
            (self.label_jobs, LABEL_PERSONAS),
        ):
            for job_name in job_names:
                job_body = jobs[job_name]
                self.assertIn(
                    "fork_review: true",
                    job_body,
                    f"Job '{job_name}' must set fork_review so every review waits "
                    "for environment approval.",
                )

    def test_persona_jobs_declare_the_expected_path_filters(self) -> None:
        """Both persona jobs must skip documentation-only pull requests."""
        for job_name in ("foucault", "euler"):
            job_body = self.persona_jobs[job_name]
            for pattern in ("!CHANGELOG.md", "!README.md", "!docs/**"):
                self.assertIn(pattern, job_body)
        self.assertIn('exclude_paths: "tests/**"', self.persona_jobs["euler"])

    def test_check_run_names_use_the_persona_layout(self) -> None:
        """The engine publishes persona-scoped check names."""
        combined = self.persona_content + self.label_content
        for _persona, _wrapper, check, _label, _document in PERSONAS:
            self.assertIn(check, combined)
        self.assertNotIn("name: quality-review", combined)
        self.assertNotIn("name: security-review", combined)

    def test_annotate_job_keeps_a_status_function(self) -> None:
        """The annotate job must survive a skipped persona job."""
        job_body = self.persona_jobs["annotate"]
        self.assertIn("!cancelled()", job_body)
        self.assertIn("needs: [resolve, foucault, euler]", job_body)

    def test_annotate_job_runs_when_either_persona_produced_a_result(self) -> None:
        """One skipped persona must not cost the other persona its annotation."""
        condition = " ".join(self.persona_jobs["annotate"].split())
        self.assertIn(
            "(needs.foucault.result == 'success' || needs.foucault.result == 'failure' || "
            "needs.euler.result == 'success' || needs.euler.result == 'failure')",
            condition,
        )

    def test_annotate_job_gates_each_step_on_its_own_persona(self) -> None:
        """Each annotation step must run for its own persona only."""
        job_body = self.persona_jobs["annotate"]
        self.assertIn(
            "if: needs.euler.result == 'success' || needs.euler.result == 'failure'",
            job_body,
        )
        self.assertIn(
            "if: needs.foucault.result == 'success' || needs.foucault.result == 'failure'",
            job_body,
        )

    def test_resolve_job_matches_the_head_against_open_pull_requests(self) -> None:
        """The caller must resolve the pull request from the open pull requests."""
        job_body = self.persona_jobs["resolve"]
        self.assertIn("github.rest.pulls.list", job_body)
        self.assertIn("github.event.workflow_run.head_sha", job_body)
        self.assertNotIn(
            "listPullRequestsAssociatedWithCommit",
            self.persona_content,
            "The caller must not rely on the commit association API. It returns "
            "an empty candidate list for a fork head.",
        )

    def test_resolve_job_fails_visibly_on_an_ambiguous_head(self) -> None:
        """Several pull requests on one head must fail visibly."""
        job_body = self.persona_jobs["resolve"]
        self.assertIn("expected one pull request for workflow run head", job_body)
        self.assertIn("core.setFailed", job_body)

    def test_resolve_job_skips_a_stale_head_without_failing(self) -> None:
        """A revision with no open pull request must not fail the run."""
        job_body = self.persona_jobs["resolve"]
        self.assertIn("if (matches.length === 0)", job_body)
        self.assertIn("core.setOutput('found', 'false')", job_body)

    def test_persona_jobs_receive_the_resolved_metadata(self) -> None:
        """The engine must receive the resolved pull request metadata."""
        for job_name in ("foucault", "euler"):
            job_body = self.persona_jobs[job_name]
            self.assertIn("needs: resolve", job_body)
            for output in (
                "pr_number",
                "base_sha",
                "head_sha",
                "head_repo_url",
                "head_repo_full_name",
            ):
                self.assertIn(
                    f"${{{{ needs.resolve.outputs.{output} }}}}",
                    job_body,
                    f"Job '{job_name}' must pass {output} to the engine.",
                )

    def test_annotate_job_uses_the_resolved_pull_request_number(self) -> None:
        """The annotation must target the resolved pull request."""
        job_body = self.persona_jobs["annotate"]
        self.assertIn("${{ needs.resolve.outputs.pr_number }}", job_body)

    def test_annotate_job_uses_the_engine_comment_markers(self) -> None:
        """The annotation must match the comment markers the engine writes."""
        job_body = self.persona_jobs["annotate"]
        self.assertIn("persona-review: euler / quality", job_body)
        self.assertIn("persona-review: foucault / security", job_body)
        self.assertIn("docs/pr-quality-review.md", job_body)
        self.assertIn("docs/pr-security-review.md", job_body)

    def test_workflow_checkouts_disable_persisted_credentials(self) -> None:
        """Every checkout in the review workflows must drop its credentials."""
        for workflow_file in sorted(self.workflows_dir.glob("*.yml")):
            content = workflow_file.read_text(encoding="utf-8")
            blocks = re.findall(
                r"uses: actions/checkout@[^\n]*\n(?:.*\n)*?(?=\n\s*- name:|\Z)",
                content,
            )
            for block in blocks:
                self.assertIn(
                    "persist-credentials: false",
                    block,
                    f"{workflow_file.name} has a checkout that persists credentials.",
                )

    def test_retired_adapter_files_are_removed(self) -> None:
        """The engine supplies the adapter stack, so the local copies are gone."""
        for retired in RETIRED_ADAPTER_FILES:
            self.assertFalse(
                (self.repo_root / retired).exists(),
                f"{retired} must not exist after the agents-personas migration.",
            )

    def test_ci_pins_node_version_and_bounds_node_tests(self) -> None:
        """CI must use the production Node version and bound the test step."""
        workflow_file = self.workflows_dir / "ci.yml"
        content = workflow_file.read_text(encoding="utf-8")
        jobs = extract_workflow_jobs(content)
        nvmrc = (self.repo_root / ".nvmrc").read_text(encoding="utf-8").strip()

        self.assertIn(f'node-version: "{nvmrc}"', content)
        self.assertIn("Run Node.js tests with coverage thresholds", jobs["test-node"])
        self.assertRegex(jobs["test-node"], r"timeout-minutes: \d+")


CI_WORKFLOW = "ci.yml"
CI_JOB_NAMES = (
    "secrets",
    "workflows",
    "lint",
    "test-node",
    "test-python",
    "build",
    "dependency-review",
)
DOC_PATH_IGNORES = ("'docs/**'", "'README.md'", "'CHANGELOG.md'")
# Lowest coverage the gate may keep. Raising a value needs no test edit.
COVERAGE_FLOORS = {"lines": 78, "branches": 76, "functions": 78}
LABEL_GUARD = (
    "github.event_name != 'pull_request' ||\n"
    "      (github.event.action != 'labeled' && github.event.action != 'unlabeled')"
)


class CiPipelineContractsTestCase(unittest.TestCase):
    """Verify the split CI pipeline keeps its gates and its scopes."""

    def setUp(self) -> None:
        self.repo_root = Path(__file__).resolve().parent.parent
        self.workflow_file = self.repo_root / ".github" / "workflows" / CI_WORKFLOW
        self.content = self.workflow_file.read_text(encoding="utf-8")
        self.jobs = extract_workflow_jobs(self.content)

    def test_pipeline_has_the_expected_jobs(self) -> None:
        self.assertEqual(set(self.jobs), set(CI_JOB_NAMES))
        self.assertEqual(len(self.jobs), len(CI_JOB_NAMES))

    def test_every_job_runs_independently(self) -> None:
        for job_name, job_body in self.jobs.items():
            self.assertNotIn(
                "needs:",
                job_body,
                f"Job '{job_name}' must not wait on another job.",
            )

    def test_documentation_only_pull_requests_skip_the_pipeline(self) -> None:
        pull_request = "\n".join(extract_trigger_block(self.content, "pull_request"))
        push = "\n".join(extract_trigger_block(self.content, "push"))

        self.assertIn("paths-ignore:", pull_request)
        for pattern in DOC_PATH_IGNORES:
            self.assertIn(pattern, pull_request)
        self.assertNotIn("paths-ignore:", push)
        for pattern in DOC_PATH_IGNORES:
            self.assertNotIn(pattern, push)

    def test_workflow_level_permissions_are_read_only(self) -> None:
        self.assertEqual(extract_permissions_block(self.content), {"contents": "read"})

    def test_every_building_job_has_a_timeout(self) -> None:
        for job_name, job_body in self.jobs.items():
            self.assertRegex(
                job_body,
                r"(?m)^ {4}timeout-minutes: \d+$",
                f"Job '{job_name}' must bound its own runtime.",
            )

    def test_label_events_skip_every_job(self) -> None:
        for job_name, job_body in self.jobs.items():
            if job_name == "dependency-review":
                continue
            self.assertIn(
                LABEL_GUARD,
                job_body,
                f"Job '{job_name}' must skip label-only events.",
            )

    def test_secret_scanning_covers_history_and_the_working_tree(self) -> None:
        secrets = self.jobs["secrets"]
        self.assertIn("fetch-depth: 0", secrets)
        self.assertIn("gitleaks/gitleaks-action@", secrets)
        self.assertIn("python scripts/check_secrets_heuristic.py", secrets)

    def test_workflow_job_lints_and_verifies_pins(self) -> None:
        workflows = self.jobs["workflows"]
        self.assertIn("raven-actions/actionlint@", workflows)
        self.assertIn("shellcheck: true", workflows)
        self.assertIn("python scripts/check_action_pins.py", workflows)

    def test_lint_job_runs_eslint_and_hadolint(self) -> None:
        lint = self.jobs["lint"]
        self.assertIn("run: npm run lint", lint)
        self.assertIn("hadolint/hadolint-action@", lint)
        self.assertIn("failure-threshold: warning", lint)

    def test_node_tests_enforce_coverage_thresholds(self) -> None:
        self.assertIn("run: npm run test:coverage", self.jobs["test-node"])

        manifest = json.loads((self.repo_root / "package.json").read_text(encoding="utf-8"))
        script = manifest["scripts"]["test:coverage"]

        for metric, floor in COVERAGE_FLOORS.items():
            match = re.search(rf"--test-coverage-{metric}=(\d+)", script)
            self.assertIsNotNone(match, f"--test-coverage-{metric} is missing")
            self.assertGreaterEqual(
                int(match.group(1)),
                floor,
                f"--test-coverage-{metric} must stay at or above {floor}",
            )

    def test_runtime_pins_agree_between_local_and_ci(self) -> None:
        nvmrc = (self.repo_root / ".nvmrc").read_text(encoding="utf-8").strip()
        ci_versions = re.findall(r'node-version:\s*"?([^"\s]+)"?', self.content)
        self.assertTrue(ci_versions, "CI must set a node-version")

        for version in ci_versions:
            self.assertEqual(version, nvmrc)

        manifest = json.loads((self.repo_root / "package.json").read_text(encoding="utf-8"))
        minimum = re.fullmatch(
            r">=\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?",
            manifest["engines"]["node"],
        )
        self.assertIsNotNone(minimum, "engines.node must state a >= minimum")

        bound = tuple(int(part) if part else 0 for part in minimum.groups())
        self.assertLessEqual(bound, tuple(int(part) for part in nvmrc.split(".")))

    def test_python_tests_run_the_discovered_suite(self) -> None:
        self.assertIn(
            "run: python -m unittest discover tests",
            self.jobs["test-python"],
        )

    def test_build_job_validates_compose_and_scans_the_image(self) -> None:
        build = self.jobs["build"]
        self.assertIn("docker compose config --quiet", build)
        self.assertIn("aquasecurity/trivy-action@", build)
        self.assertIn("severity: CRITICAL,HIGH", build)
        self.assertIn("ignore-unfixed: true", build)

    def test_image_scan_only_blocks_on_main(self) -> None:
        self.assertIn(
            "exit-code: ${{ github.event_name == 'push' && '1' || '0' }}",
            self.jobs["build"],
        )

    def test_dependency_review_is_pull_request_only(self) -> None:
        review = self.jobs["dependency-review"]
        self.assertIn("github.event_name == 'pull_request'", review)
        self.assertIn("actions/dependency-review-action@", review)
        self.assertNotIn("comment-summary-in-pr: always", review)
        self.assertIn("comment-summary-in-pr: never", review)

    def test_every_action_is_pinned_to_a_full_commit_sha(self) -> None:
        violations = [
            violation
            for violation in collect_violations(self.repo_root)
            if violation.path.as_posix() == f".github/workflows/{CI_WORKFLOW}"
        ]
        self.assertEqual(violations, [])
        self.assertIn("uses:", self.content)


PAGES_WORKFLOW = "pages.yml"


def extract_permissions_block(content: str) -> dict[str, str]:
    """Return the workflow level permissions mapping."""
    permissions: dict[str, str] = {}
    in_block = False
    for line in content.splitlines():
        if line == "permissions:":
            in_block = True
            continue
        if not in_block:
            continue
        if line and not line.startswith(" "):
            break
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or ":" not in stripped:
            continue
        key, value = stripped.split(":", 1)
        permissions[key.strip()] = value.strip()
    return permissions


def extract_trigger_block(content: str, trigger: str) -> list[str]:
    """Return the lines of one trigger mapping under the top level on: key."""
    header = f"  {trigger}:"
    block: list[str] = []
    inside = False
    for line in content.splitlines():
        if not inside:
            inside = line == header
            continue
        if line and not line.startswith("  "):
            break
        if line.startswith("  ") and not line.startswith("    "):
            break
        block.append(line)
    return block


class PagesWorkflowContractsTestCase(unittest.TestCase):
    """Verify the Pages deploy workflow keeps validation and deploy separate."""

    def setUp(self) -> None:
        self.repo_root = Path(__file__).resolve().parent.parent
        self.workflow_file = self.repo_root / ".github" / "workflows" / PAGES_WORKFLOW
        self.content = self.workflow_file.read_text(encoding="utf-8")
        self.jobs = extract_workflow_jobs(self.content)

    def test_workflow_exists_with_validate_and_deploy_jobs(self) -> None:
        self.assertTrue(self.workflow_file.exists())
        self.assertIn("validate", self.jobs)
        self.assertIn("deploy", self.jobs)

    def test_every_action_is_pinned_to_a_full_commit_sha(self) -> None:
        violations = [
            violation
            for violation in collect_violations(self.repo_root)
            if violation.path.as_posix() == f".github/workflows/{PAGES_WORKFLOW}"
        ]
        self.assertEqual(violations, [])
        self.assertIn("uses:", self.content)

    def test_checkout_disables_persisted_credentials(self) -> None:
        self.assertIn("persist-credentials: false", self.content)

    def test_workflow_level_permissions_are_read_only(self) -> None:
        permissions = extract_permissions_block(self.content)
        self.assertIn("contents", permissions)
        for name, value in permissions.items():
            self.assertEqual(value, "read", f"{name} must be a read scope")

    def test_permission_parser_accepts_an_added_read_scope(self) -> None:
        mutated = self.content.replace(
            "permissions:\n  contents: read",
            "permissions:\n  contents: read\n  packages: read",
            1,
        )
        self.assertEqual(
            extract_permissions_block(mutated), {"contents": "read", "packages": "read"}
        )

    def test_validate_job_holds_no_deploy_permission(self) -> None:
        validate = self.jobs["validate"]
        self.assertIn("contents: read", validate)
        self.assertNotIn("pages: write", validate)
        self.assertNotIn("id-token: write", validate)

    def test_validate_runs_the_artifact_checks(self) -> None:
        validate = self.jobs["validate"]
        self.assertIn("python scripts/check_public_site.py", validate)
        self.assertIn("npm run lint", validate)
        self.assertIn("upload-pages-artifact", validate)

    def test_deploy_job_requires_validation_and_holds_deploy_permissions(self) -> None:
        deploy = self.jobs["deploy"]
        self.assertIn("needs: validate", deploy)
        self.assertIn("pages: write", deploy)
        self.assertIn("id-token: write", deploy)
        self.assertIn("name: github-pages", deploy)

    def test_concurrency_serializes_pages_deploys(self) -> None:
        self.assertIn("group: pages", self.content)
        self.assertIn("cancel-in-progress: false", self.content)

    def test_trigger_is_limited_to_site_changes_and_manual_runs(self) -> None:
        self.assertIn("workflow_dispatch", self.content)
        self.assertIn("- 'site/**'", self.content)


if __name__ == "__main__":
    unittest.main()
