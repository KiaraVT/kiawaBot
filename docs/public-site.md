# Public Site

`site/` is the GitHub Pages artifact for `https://kiaravt.github.io/kiawaBot/`. It is a
static, manual snapshot. The page never reads bot state at runtime.

## Artifact boundary

The published artifact holds exactly these files:

- `site/index.html`, `site/styles.css`, `site/app.js`, `site/favicon.svg`
- `site/data/public.json`
- `site/fonts/*.woff2` and the matching SIL Open Font License copies

`scripts/check_public_site.py` enforces the boundary. It fails on any other file, on any
snapshot field outside the allowlist, on an oversized snapshot, on a non-ASCII text file, and
on client code that renders markup instead of using `textContent`.

The snapshot publishes only quote ids, quote text, quote speakers, a quote total, a tracked
viewer count, and two streak boards of up to ten rows each. Twitch user ids, quote categories,
timestamps, timezone, and stream session state stay private.

The page renders text only, wraps long tokens, and keeps list semantics. A failed load shows a
fixed message with a retry control, and a `noscript` notice covers blocked scripts. The
snapshot may hold up to 500 quotes, so the search row labels a truncated list as the newest
entries of the archive total.

## Export

Run `npm run export:public` on the trusted bot host. The export reads `data/quotes.json` and
`data/streaks.json` and writes `site/data/public.json`.

`site/data/public.json` is a committed artifact. The `.gitignore` rule `data/` covers the
runtime stores, so the rules `!site/data/` and `!site/data/public.json` keep the snapshot
tracked. `tests/test_check_public_site.py` fails when the file is untracked, because a local
copy otherwise masks the defect.

The export refuses to write when a store is missing or malformed, so a broken store never
publishes half a snapshot. Paths can be overridden with `--quotes`, `--streaks`, `--out`, and
`--root`. Every path must resolve inside the repository root.

Publishing caps are `MAX_QUOTES` at 500 newest quotes, 500 characters of quote text, 100
characters of a name, ten rows per streak board, and 384 KiB of snapshot. The caps and the
allowed field sets live in `scripts/public_site_schema.json`, which the exporter and the
checker both read.

## Review And Publish

1. Run `npm run export:public`.
2. Run `npm run lint` and `python scripts/check_public_site.py`.
3. Review `site/data/public.json` for unexpected names and quote bodies.
4. Commit the reviewed snapshot and open a pull request.
5. Merge. `.github/workflows/pages.yml` validates and deploys `site/`.

The workflow holds `contents: read` in the validate job and grants `pages: write` and
`id-token: write` only to the deploy job. The deploy job publishes the exact artifact that
validation checked.

## Rollback

Revert the published site commit and let the workflow deploy the restored artifact.

## Removal

Remove an entry from its private store, run the export again, review the snapshot, and
publish. A deployment cannot remove copies that third parties saved or that caches hold
outside GitHub Pages.

## First deploy

The repository needs a Pages site once. The deploy job passes `enablement: true` to
`actions/configure-pages`, which creates the site when the token may change settings. When it
cannot, a maintainer enables Pages once under Settings, source GitHub Actions.

## Fonts

`site/fonts/` self-hosts Libre Franklin and Cousine under the SIL Open Font License 1.1. The
license copies are `LibreFranklin-OFL.txt` and `Cousine-OFL.txt`. Keep them with the fonts.
