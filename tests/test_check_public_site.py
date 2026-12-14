from __future__ import annotations

import json
import subprocess
import tempfile
import unittest
from pathlib import Path

from scripts.check_public_site import (
    MAX_NAME_LENGTH,
    MAX_QUOTES,
    MAX_QUOTE_TEXT_LENGTH,
    MAX_SNAPSHOT_BYTES,
    MAX_TOP_STREAKS,
    SCHEMA_PATH,
    SNAPSHOT_VERSION,
    main,
    validate_site,
)

VALID_INDEX = """<!DOCTYPE html>
<html lang="en">
    <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <meta http-equiv="Content-Security-Policy" content="default-src 'self'">
        <title>site</title>
        <link rel="stylesheet" href="styles.css">
        <script type="module" src="app.js"></script>
    </head>
    <body>
        <main>
            <noscript>
                <p>This archive needs JavaScript.</p>
            </noscript>
            <h1 id="title">site</h1>
            <p id="load-status" role="alert" hidden></p>
            <label for="query">Search</label>
            <input id="query">
            <p id="result-count" aria-live="polite" aria-atomic="true"></p>
            <ol id="quote-list" role="list"></ol>
            <h2>Quotes</h2>
            <h3>Current</h3>
            <ol id="current-list" role="list"></ol>
            <h3>Best</h3>
            <ol id="best-list" role="list"></ol>
        </main>
    </body>
</html>
"""

VALID_APP = """const list = document.querySelector('#list');
fetch('data/public.json')
    .then((response) => response.json())
    .then((snapshot) => {
        list.replaceChildren();
        snapshot.quotes.forEach((quote) => {
            const item = document.createElement('li');
            item.textContent = quote.text;
            list.append(item);
        });
    });
"""

VALID_STYLES = ":root { color-scheme: dark; }\nbody { margin: 0; }\n"


def valid_snapshot() -> dict[str, object]:
    return {
        "version": 1,
        "generatedAt": "2026-12-13T00:00:00.000Z",
        "quotes": [{"id": 1, "text": "hello", "speaker": "someone"}],
        "stats": {
            "quoteCount": 1,
            "streaks": {
                "trackedViewers": 2,
                "topCurrent": [{"rank": 1, "displayName": "a", "streak": 3}],
                "topBest": [{"rank": 1, "displayName": "a", "bestStreak": 9}],
            },
        },
    }


REQUIRED_ASSET_FILES = (
    "fonts/LibreFranklin.woff2",
    "fonts/Cousine-Regular.woff2",
    "fonts/Cousine-Bold.woff2",
    "fonts/LibreFranklin-OFL.txt",
    "fonts/Cousine-OFL.txt",
)


def build_site(root: Path, snapshot: object | None = None) -> Path:
    site = root / "site"
    (site / "data").mkdir(parents=True)
    (site / "fonts").mkdir()
    for asset in REQUIRED_ASSET_FILES:
        (site / asset).write_bytes(b"asset")
    (site / "index.html").write_text(VALID_INDEX, encoding="utf-8")
    (site / "styles.css").write_text(VALID_STYLES, encoding="utf-8")
    (site / "app.js").write_text(VALID_APP, encoding="utf-8")
    (site / "favicon.svg").write_text(
        '<svg xmlns="http://www.w3.org/2000/svg"><rect /></svg>\n', encoding="utf-8"
    )
    write_snapshot(site, valid_snapshot() if snapshot is None else snapshot)
    return site


def write_snapshot(site: Path, snapshot: object) -> None:
    text = snapshot if isinstance(snapshot, str) else json.dumps(snapshot, indent=2)
    (site / "data" / "public.json").write_text(text, encoding="utf-8")


class PublicSiteCheckTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary_directory = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary_directory.name)
        self.site = build_site(self.root)

    def tearDown(self) -> None:
        self.temporary_directory.cleanup()

    def failures(self) -> list[str]:
        return validate_site(self.site)

    def test_valid_tree_passes(self) -> None:
        self.assertEqual(self.failures(), [])

    def test_repository_site_passes(self) -> None:
        repository_site = Path(__file__).resolve().parent.parent / "site"
        self.assertEqual(validate_site(repository_site), [])

    def test_repository_snapshot_is_tracked(self) -> None:
        """A working-tree copy masks an ignored artifact on a clean checkout."""
        repository_root = Path(__file__).resolve().parent.parent
        tracked = subprocess.run(
            ["git", "ls-files", "--", "site/data/public.json"],
            cwd=repository_root,
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertEqual(tracked.stdout.strip(), "site/data/public.json")

        ignored = subprocess.run(
            ["git", "check-ignore", "--no-index", "--", "site/data/public.json"],
            cwd=repository_root,
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(ignored.returncode, 1, f"snapshot is ignored: {ignored.stderr}")

    def test_missing_required_file_fails(self) -> None:
        (self.site / "fonts" / "Cousine-Bold.woff2").unlink()
        self.assertTrue(any("Cousine-Bold.woff2" in item for item in self.failures()))

    def test_missing_font_license_fails(self) -> None:
        (self.site / "fonts" / "Cousine-OFL.txt").unlink()
        self.assertTrue(any("Cousine-OFL.txt" in item for item in self.failures()))

    def test_missing_favicon_fails(self) -> None:
        (self.site / "favicon.svg").unlink()
        self.assertTrue(any("favicon.svg" in item for item in self.failures()))

    def test_unexpected_site_file_fails(self) -> None:
        (self.site / "notes.md").write_text("draft\n", encoding="utf-8")
        self.assertTrue(any("notes.md" in item for item in self.failures()))

    def test_unparsable_snapshot_fails(self) -> None:
        write_snapshot(self.site, "{not json")
        self.assertTrue(any("cannot read" in item for item in self.failures()))

    def test_extra_root_field_fails(self) -> None:
        snapshot = valid_snapshot()
        snapshot["loyalty"] = {}
        write_snapshot(self.site, snapshot)
        self.assertTrue(any("loyalty" in item for item in self.failures()))

    def test_extra_quote_field_fails(self) -> None:
        snapshot = valid_snapshot()
        snapshot["quotes"] = [{"id": 1, "text": "hi", "speaker": None, "date": "x"}]
        write_snapshot(self.site, snapshot)
        self.assertTrue(any("date" in item for item in self.failures()))

    def test_twitch_id_leak_in_quote_fails(self) -> None:
        snapshot = valid_snapshot()
        snapshot["quotes"] = [{"id": 1, "text": "hi", "speaker": None, "userId": "42"}]
        write_snapshot(self.site, snapshot)
        self.assertTrue(any("userId" in item for item in self.failures()))

    def test_supported_version_required(self) -> None:
        snapshot = valid_snapshot()
        snapshot["version"] = 2
        write_snapshot(self.site, snapshot)
        self.assertTrue(any("version" in item for item in self.failures()))

    def test_generated_at_must_be_iso_utc(self) -> None:
        snapshot = valid_snapshot()
        snapshot["generatedAt"] = "13/12/2026"
        write_snapshot(self.site, snapshot)
        self.assertTrue(any("generatedAt" in item for item in self.failures()))

    def test_generated_at_requires_zulu_suffix(self) -> None:
        snapshot = valid_snapshot()
        snapshot["generatedAt"] = "2026-12-13T00:00:00+09:00"
        write_snapshot(self.site, snapshot)
        self.assertTrue(any("generatedAt" in item for item in self.failures()))

    def test_quote_id_must_be_positive_integer(self) -> None:
        snapshot = valid_snapshot()
        snapshot["quotes"] = [{"id": 0, "text": "hi", "speaker": None}]
        write_snapshot(self.site, snapshot)
        self.assertTrue(any("id" in item for item in self.failures()))

    def test_quote_id_must_not_be_boolean(self) -> None:
        snapshot = valid_snapshot()
        snapshot["quotes"] = [{"id": True, "text": "hi", "speaker": None}]
        write_snapshot(self.site, snapshot)
        self.assertTrue(any("id" in item for item in self.failures()))

    def test_empty_quote_text_fails(self) -> None:
        snapshot = valid_snapshot()
        snapshot["quotes"] = [{"id": 1, "text": "  ", "speaker": None}]
        write_snapshot(self.site, snapshot)
        self.assertTrue(any("text" in item for item in self.failures()))

    def test_quote_text_length_capped(self) -> None:
        snapshot = valid_snapshot()
        snapshot["quotes"] = [{"id": 1, "text": "a" * 501, "speaker": None}]
        write_snapshot(self.site, snapshot)
        self.assertTrue(any("500" in item for item in self.failures()))

    def test_quote_speaker_must_be_string_or_null(self) -> None:
        snapshot = valid_snapshot()
        snapshot["quotes"] = [{"id": 1, "text": "hi", "speaker": 7}]
        write_snapshot(self.site, snapshot)
        self.assertTrue(any("speaker" in item for item in self.failures()))

    def test_quote_without_speaker_key_fails(self) -> None:
        snapshot = valid_snapshot()
        snapshot["quotes"] = [{"id": 1, "text": "hi"}]
        write_snapshot(self.site, snapshot)
        failures = self.failures()
        self.assertTrue(any("missing fields: speaker" in item for item in failures), failures)

    def test_empty_speaker_fails(self) -> None:
        snapshot = valid_snapshot()
        snapshot["quotes"] = [{"id": 1, "text": "hi", "speaker": "   "}]
        write_snapshot(self.site, snapshot)
        self.assertTrue(any("speaker must not be empty" in item for item in self.failures()))

    def test_empty_display_name_fails(self) -> None:
        snapshot = valid_snapshot()
        snapshot["stats"]["streaks"]["topCurrent"] = [{"rank": 1, "displayName": "", "streak": 2}]
        write_snapshot(self.site, snapshot)
        self.assertTrue(any("displayName must not be empty" in item for item in self.failures()))

    def test_quote_count_must_be_non_negative_integer(self) -> None:
        snapshot = valid_snapshot()
        snapshot["stats"]["quoteCount"] = -1
        write_snapshot(self.site, snapshot)
        self.assertTrue(any("quoteCount" in item for item in self.failures()))

    def test_quote_count_must_not_be_boolean(self) -> None:
        snapshot = valid_snapshot()
        snapshot["stats"]["quoteCount"] = False
        write_snapshot(self.site, snapshot)
        self.assertTrue(any("quoteCount" in item for item in self.failures()))

    def test_published_quotes_cannot_exceed_cap(self) -> None:
        snapshot = valid_snapshot()
        snapshot["quotes"] = [
            {"id": index, "text": "hi", "speaker": None} for index in range(1, 502)
        ]
        write_snapshot(self.site, snapshot)
        self.assertTrue(any("500" in item for item in self.failures()))

    def test_leaderboard_cannot_exceed_cap(self) -> None:
        snapshot = valid_snapshot()
        snapshot["stats"]["streaks"]["topCurrent"] = [
            {"rank": index, "displayName": f"n{index}", "streak": index} for index in range(1, 12)
        ]
        write_snapshot(self.site, snapshot)
        self.assertTrue(any("topCurrent" in item for item in self.failures()))

    def test_leaderboard_rank_must_be_contiguous_from_one(self) -> None:
        snapshot = valid_snapshot()
        snapshot["stats"]["streaks"]["topBest"] = [
            {"rank": 2, "displayName": "a", "bestStreak": 4}
        ]
        write_snapshot(self.site, snapshot)
        self.assertTrue(any("rank" in item for item in self.failures()))

    def test_leaderboard_streak_values_are_integers(self) -> None:
        snapshot = valid_snapshot()
        snapshot["stats"]["streaks"]["topBest"] = [
            {"rank": 1, "displayName": "a", "bestStreak": 1.5}
        ]
        write_snapshot(self.site, snapshot)
        self.assertTrue(any("bestStreak" in item for item in self.failures()))

    def test_extra_streak_field_fails(self) -> None:
        snapshot = valid_snapshot()
        snapshot["stats"]["streaks"]["goal"] = {"amount": 1}
        write_snapshot(self.site, snapshot)
        self.assertTrue(any("goal" in item for item in self.failures()))

    def test_snapshot_size_capped(self) -> None:
        snapshot = valid_snapshot()
        snapshot["quotes"] = [
            {"id": index, "text": "a" * 500, "speaker": None} for index in range(1, 801)
        ]
        write_snapshot(self.site, snapshot)
        self.assertTrue(any("public.json" in item for item in self.failures()))

    def test_maximal_publishable_snapshot_passes(self) -> None:
        snapshot = valid_snapshot()
        snapshot["quotes"] = [
            {"id": index, "text": "a" * 500, "speaker": "b" * 100}
            for index in range(1, 501)
        ]
        snapshot["stats"]["quoteCount"] = 500
        write_snapshot(self.site, snapshot)
        self.assertEqual(self.failures(), [])

    def test_limits_match_the_shared_schema(self) -> None:
        schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
        self.assertEqual(MAX_QUOTES, schema["limits"]["maxQuotes"])
        self.assertEqual(MAX_QUOTE_TEXT_LENGTH, schema["limits"]["maxQuoteText"])
        self.assertEqual(MAX_NAME_LENGTH, schema["limits"]["maxName"])
        self.assertEqual(MAX_TOP_STREAKS, schema["limits"]["maxTopStreaks"])
        self.assertEqual(MAX_SNAPSHOT_BYTES, schema["limits"]["maxSnapshotBytes"])
        self.assertEqual(SNAPSHOT_VERSION, schema["version"])

    def test_inner_html_use_fails(self) -> None:
        (self.site / "app.js").write_text(
            VALID_APP + "\nlist.innerHTML = '<b>x</b>';\n", encoding="utf-8"
        )
        self.assertTrue(any("innerHTML" in item for item in self.failures()))

    def test_regexp_constructor_fails(self) -> None:
        (self.site / "app.js").write_text(
            VALID_APP + "\nnew RegExp('a');\n", encoding="utf-8"
        )
        self.assertTrue(any("RegExp" in item for item in self.failures()))

    def test_javascript_url_fails(self) -> None:
        (self.site / "app.js").write_text(
            VALID_APP + "\nconst href = 'javascript:void(0)';\n", encoding="utf-8"
        )
        self.assertTrue(any("javascript:" in item for item in self.failures()))

    def test_inline_event_handler_fails(self) -> None:
        index = VALID_INDEX.replace("<body>", '<body onload="boot()">')
        (self.site / "index.html").write_text(index, encoding="utf-8")
        self.assertTrue(any("inline" in item for item in self.failures()))

    def test_missing_csp_meta_fails(self) -> None:
        index = VALID_INDEX.replace(
            "        <meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'self'\">\n",
            "",
        )
        (self.site / "index.html").write_text(index, encoding="utf-8")
        self.assertTrue(any("Content-Security-Policy" in item for item in self.failures()))

    def test_missing_language_attribute_fails(self) -> None:
        index = VALID_INDEX.replace('<html lang="en">', "<html>")
        (self.site / "index.html").write_text(index, encoding="utf-8")
        self.assertTrue(any("lang" in item for item in self.failures()))

    def test_root_absolute_asset_path_fails(self) -> None:
        index = VALID_INDEX.replace('href="styles.css"', 'href="/styles.css"')
        (self.site / "index.html").write_text(index, encoding="utf-8")
        self.assertTrue(any("styles.css" in item for item in self.failures()))

    def test_remote_asset_path_fails(self) -> None:
        index = VALID_INDEX.replace(
            'href="styles.css"', 'href="https://example.test/styles.css"'
        )
        (self.site / "index.html").write_text(index, encoding="utf-8")
        self.assertTrue(any("styles.css" in item for item in self.failures()))

    def test_client_script_must_be_referenced(self) -> None:
        index = VALID_INDEX.replace('        <script type="module" src="app.js"></script>\n', "")
        (self.site / "index.html").write_text(index, encoding="utf-8")
        self.assertTrue(any("app.js" in item for item in self.failures()))

    def test_inline_script_fails(self) -> None:
        index = VALID_INDEX.replace(
            '        <script type="module" src="app.js"></script>\n',
            '        <script type="module" src="app.js"></script>\n        <script>boot();</script>\n',
        )
        (self.site / "index.html").write_text(index, encoding="utf-8")
        self.assertTrue(any("inline script" in item for item in self.failures()))

    def test_missing_noscript_fails(self) -> None:
        (self.site / "index.html").write_text(
            VALID_INDEX.replace("<noscript>", "<x>").replace("</noscript>", "</x>"),
            encoding="utf-8",
        )
        self.assertTrue(any("noscript" in item for item in self.failures()))

    def test_unlabelled_query_input_fails(self) -> None:
        (self.site / "index.html").write_text(
            VALID_INDEX.replace('<label for="query">Search</label>', "<label>Search</label>"),
            encoding="utf-8",
        )
        self.assertTrue(any('for="query"' in item for item in self.failures()))

    def test_result_count_must_be_a_polite_atomic_live_region(self) -> None:
        (self.site / "index.html").write_text(
            VALID_INDEX.replace(' aria-live="polite"', ""), encoding="utf-8"
        )
        self.assertTrue(any("aria-live" in item for item in self.failures()))

        (self.site / "index.html").write_text(
            VALID_INDEX.replace(' aria-atomic="true"', ""), encoding="utf-8"
        )
        self.assertTrue(any("aria-atomic" in item for item in self.failures()))

    def test_load_status_must_be_an_alert(self) -> None:
        (self.site / "index.html").write_text(
            VALID_INDEX.replace(' role="alert"', ""), encoding="utf-8"
        )
        self.assertTrue(any("role=\"alert\"" in item for item in self.failures()))

    def test_list_without_role_fails(self) -> None:
        for element_id in ("quote-list", "current-list", "best-list"):
            with self.subTest(element_id=element_id):
                markup = VALID_INDEX.replace(f'id="{element_id}" role="list"', f'id="{element_id}"')
                (self.site / "index.html").write_text(markup, encoding="utf-8")
                self.assertTrue(any(element_id in item for item in self.failures()))

    def test_heading_order_must_ascend(self) -> None:
        (self.site / "index.html").write_text(
            VALID_INDEX.replace("<h2>Quotes</h2>", "<h3>Quotes</h3>").replace(
                "<h3>Current</h3>", "<h2>Current</h2>"
            ),
            encoding="utf-8",
        )
        self.assertTrue(any("headings" in item for item in self.failures()))

    def test_two_h1_elements_fail(self) -> None:
        (self.site / "index.html").write_text(
            VALID_INDEX.replace("<h2>Quotes</h2>", "<h1>Quotes</h1>"), encoding="utf-8"
        )
        self.assertTrue(any("exactly one h1" in item for item in self.failures()))

    def test_non_ascii_index_fails(self) -> None:
        index = VALID_INDEX.replace("site", "s\u00eftte")
        (self.site / "index.html").write_text(index, encoding="utf-8")
        self.assertTrue(any("ASCII" in item for item in self.failures()))

    def test_non_ascii_snapshot_text_is_allowed(self) -> None:
        snapshot = valid_snapshot()
        snapshot["quotes"] = [{"id": 1, "text": "caf\u00e9 \u4f60\u597d", "speaker": None}]
        write_snapshot(self.site, snapshot)
        self.assertEqual(self.failures(), [])

    def test_non_ascii_app_script_fails(self) -> None:
        (self.site / "app.js").write_text(VALID_APP + "const n = 'caf\u00e9';\n", encoding="utf-8")
        self.assertTrue(any("ASCII" in item for item in self.failures()))

    def test_main_reports_success(self) -> None:
        exit_code = main(["--site", str(self.site)])
        self.assertEqual(exit_code, 0)

    def test_main_reports_failure(self) -> None:
        (self.site / "app.js").unlink()
        exit_code = main(["--site", str(self.site)])
        self.assertEqual(exit_code, 1)

    def test_main_rejects_missing_site_directory(self) -> None:
        exit_code = main(["--site", str(self.root / "absent")])
        self.assertEqual(exit_code, 1)


if __name__ == "__main__":
    unittest.main()
