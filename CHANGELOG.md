# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Added a slide and fade to incoming overlay messages and to removed ones. Moderator deletes, timeouts, bans, and the message cap all play the exit before the row leaves. A reduced motion query turns both animations off, and the entry speed, exit speed, and travel distance are CSS custom properties.
- Added a GitHub Pages site under `site/` that publishes chat quotes, a quote total, and attendance streak boards. `npm run export:public` builds the committed snapshot from the private stores, and `scripts/check_public_site.py` enforces the published field set. The caps and field sets live in `scripts/public_site_schema.json`, shared by the exporter and the checker.
- Added the `.github/workflows/pages.yml` deploy workflow. Validation holds read-only permissions, and deploy holds `pages: write` and `id-token: write` only.
- Added `docs/public-site.md` and a pull request checklist for snapshot exports.
- Extended `AGENTS.md` with a workflow section, commit attribution requirements, a label-change prohibition, and prose style guidance adopted from `abuzucom/agents` and `abuzucom/portableops`.
- Added configurable timed chat messages. A command record marked `Timer: Yes` with an `IntervalMinutes` value posts on its own interval while chat is active and the stream is live. The broadcaster and mods manage entries with `!timeradd`, `!timerremove`, and `!timerlist`. Event mode pauses all timers, and the built-in 20-minute rotation remains when no timer exists.
- Timed intervals of an hour or more keep their local wall-clock slot for the broadcaster timezone, so daily posts hold their hour across daylight saving changes. Shorter intervals count elapsed time. A late fire skips missed slots instead of replaying the backlog.
- The bot refreshes live status every 60 seconds and treats an unknown status as offline, so a failed check no longer blocks or enables timed posts indefinitely. Tag management matches records without regard to letter case.
- Added scheduler coverage for the chat command path through to a delivered post, the `resolveCommandPath` guards, the event-mode pause and resume wiring, command read failures, the `!settimezone` re-anchor, a failed command list read, the unusable-zone warning latch, the jitter draw and its non-positive budget, the resume fallback for an unusable zone, and a rejecting post that must log and keep the queue draining. The timer list and pending queue tests now assert order, labels, and the dropped tag, and the graceful-exit test restores the shared scheduler. The chat-level tests wait on the post chain instead of a fixed delay, and an after hook closes the live handles so a filtered run exits.
- `!timerlist` and `!timeradd` now share the scheduler record rules through `selectTimedRecords` and `hasTimerResponse`, so a record with a blank response is refused and no longer listed. The interval bounds in the replies come from `MIN_INTERVAL_MINUTES` and `MAX_INTERVAL_MINUTES`.
- Added overlay render coverage for channel badge tiers and global Twitch emotes. A rendered page proves the channel tier wins over a colliding global tier through the real chat handler, badges keep the tag order, emote fragments become Twitch CDN images in place, gigantified redeems add the large class, and unicode text stays intact with its angle brackets escaped.
- Added follow tracking in `data/followers.json`, which maps Twitch user IDs to UTC follow times with up to millisecond precision. Follow events update it while the bot runs, and each startup syncs it with the full Twitch follower list. The sync deletes unfollowers only when every page reports the same total and that total matches the received count. `lastSyncAt` records the last such sync, and the bot logs its age at startup. The bot warns at startup when the broadcaster token lacks `moderator:read:followers`.

### Changed
- Twitch token checks now fail after 10 seconds without a reply. A timeout counts as a failed check, so the bot renews the login. The checks run at startup and every 10 minutes for both accounts.
- Updated the `abuzucom/agents-personas` review engine from `v1.0.0` to `v1.6.2`, pinned at commit `9d9b9e719975ee42e0add010fb51ac068f5eeda8`. The `uses:` pins and the `personas_ref` inputs in both persona callers now carry that commit.
- Refreshed the embedded `QUALITY.md` and `AUDIT.md` policy text to match the `agents-personas` `v1.6.2` release, and updated the policy drift digests for both files. The `generay`, `adorno`, and `havel` policy files did not change upstream.
- Documented the upstream failure comment. The engine posts one comment with the marker `persona-review-failed: <check name>` when a review ends without a verdict. The annotation job does not annotate that comment.
- Bumped Axios from 1.21.1 to 1.22.0. The release rejects a nullish request URL and a negative timeout, and it vendors the proxy environment helper, which drops the `proxy-from-env` dependency.
- Bumped `ws` from 8.23.0 to 8.23.1. The release rejects an invalid `Sec-WebSocket-Version` header and a non-decimal `windowBits` value, and it no longer masks a `SharedArrayBuffer` in place. The `ws` override moves to the same version.
- Bumped ESLint from 10.15.0 to 10.16.0 and `@eslint/config-array` from 0.23.6 to 0.23.7. The release adds editor suggestions to three rules and fixes rule behavior in several others. It changes no lint result in this repository.
- Bumped `actions/setup-node` from 7.1.0 to 7.2.0. The release adds an optional `allow-alpha` input and filters prereleases when resolving version aliases. The workflow pins an exact Node.js version, so neither change applies.
- Added `jsdom` 31.3.0 as a devDependency so the overlay test can render `webserver/www/chatwidget.html` and assert that a chat message reaches the page.

### Fixed
- `!so` now omits the category when Twitch finds the user but returns no channel info or an empty category. Chat gets `join us in following @name over at twitch.tv/name that's neat! kiawaCheer`. Previously missing channel info made the command fail without a reply.
- Kept a `!settimezone` re-anchor effective while event mode holds the timers. A paused slot is rebuilt in the new zone and armed on resume, and wall-anchored entries resume on their stored slot instead of a fresh interval.
- Kept the wall anchor when a zone is unusable at arm time, so an entry returns to a wall-clock slot once the zone resolves instead of staying on elapsed time.
- Kept one post per local hour for wall-anchored timed intervals across a fall-back transition. The local label now wins over the elapsed count, so the repeated hour fires once and a spring-forward hour fires once. `!settimezone` re-anchors pending slots to the new zone.
- Stopped the 60 second live-status poll from running stream start streak bookkeeping. An unchanged stream no longer warns on every tick or rereads the streak file, and the poll reads stay silent. Only stream events and the startup check record streaks.
- Allowed any number of overlay clients to share the chat feed at once. The overlay WebSocket server now tracks every connected browser source, removes a client when its socket closes or errors, and drops clients that stop answering a 30 second heartbeat ping. A socket error now terminates the client instead of leaving it unmanaged, and a closed server is rebuilt with a fresh heartbeat on the next start. The server caps concurrent clients at 64, caps a client frame at 4 KiB, and disconnects a client whose send buffer passes 8 MiB. A bind failure now exits non-zero so the supervisor restarts the bot.
- Resolved badge identifier collisions between global and channel Twitch badges. The badge cache now keeps each scope apart, and a channel badge wins over a global badge with the same set and version. Global versions still resolve when the channel set lacks them. Cached badges refresh every five minutes so mid-stream badge uploads reach the overlay, and failed refreshes retry at most every 30 seconds while the cached badges stay in service. A warm cache answers chat messages immediately while the refresh runs in the background, and each badge request carries a 10 second timeout. Failed refreshes log the snapshot age and warn once after 30 minutes without a successful refresh.
- Moved the overlay port to `webserver/ports.js` and injected it into the overlay page as the dashboard serves it, so the listener and every OBS source cannot drift apart. A page opened directly as a file falls back to loopback on the default overlay port. A plain HTTP request to the overlay port is answered with `426 Upgrade Required`.

### Security
- Bumped the transitive development dependency `semver` from 7.7.3 to 7.8.6. The release fixes a regular expression denial of service in range parsing (`GHSA-rfgr-cjwv-66j6`). Only `nodemon` and its update notifier use the package.
- Restricted the overlay WebSocket upgrade to an Origin allowlist. The default list accepts the loopback dashboard origins and the `null` origin sent by local file sources. `OVERLAY_ALLOWED_ORIGINS` replaces the list, `*` disables the check and accepts every origin, and an empty value rejects every browser page. A foreign origin is answered with `403 Forbidden`, the refused origin is logged, and the refusal socket is dropped after five seconds. Repeats of one refused origin are logged once per minute. A client that sends no Origin header is still accepted, so the allowlist constrains browser pages rather than authenticating clients.

## [2.5.0] - 2026-12-09

### Added
- Added a persistent broadcaster-controlled event mode for charity and Colo events. Event mode suppresses meme commands, duels, and timed advertising while preserving quote and timezone commands.

### Security
- Updated Axios to 1.21.1 and forced ws to 8.23.0 to include upstream security fixes.
- Forced Cross-spawn to 7.1.1 and Minimatch to 11.0.12 to resolve development-tool advisories.

### Changed
- Updated Express to 5.3.0 and `actions/setup-node` to 7.1.0.
- Pinned the CI Node.js runtime to 26.13.1 to match the container runtime.
- Pull request review workflows now run for every CI outcome and group concurrency by the workflow run head revision.
- The CI workflow no longer runs validation for a `safe-to-review` label event. The label no longer gates a review. Label events still start a workflow run so the persona review workflows re-resolve their state.
- Replaced the `abuzucom/euler` and `abuzucom/foucault` review integrations with the `abuzucom/agents-personas` review engine, pinned at commit `1649e5c9710fd85d6cca12006e344af27a5404a6`.
- Consolidated the two review callers into `.github/workflows/persona-review.yml`. The check run names are now `euler / quality` and `foucault / security`.
- Every model review now runs through the protected `fork-review` environment. A maintainer approves the deployment before the provider key reaches a job. The annotation job stays outside that gate and never receives the provider key. The `safe-to-review` maintainer label gate is no longer used.
- A NEEDS-HUMAN verdict now concludes neutral and blocks no merge. Only a BLOCK verdict fails the check.
- Both personas skip pull requests that change only `CHANGELOG.md`, `README.md`, or `docs/**`. The `euler-scan-requested` and `foucault-scan-requested` labels override that filter, and `stop-requested` pauses both personas.
- The euler deterministic prescan skips `tests/**`, which hold flagged patterns on purpose.
- The policy drift check now verifies the embedded policy against `abuzucom/agents-personas` and uses the `PERSONAS_QUALITY_URL`, `PERSONAS_QUALITY_REF`, `PERSONAS_AUDIT_URL`, and `PERSONAS_AUDIT_REF` environment names.
- The embedded `QUALITY.md` and `AUDIT.md` policy text now matches the `agents-personas` release `v1.0.0`.
- Added the `generay` time persona, the `adorno` user interface persona, and the `havel` privacy persona. A maintainer requests each review with the matching `generay-scan-requested`, `adorno-scan-requested`, or `havel-scan-requested` label. The caller workflow is `.github/workflows/persona-review-labels.yml`.
- The havel persona declares no legal scope. The review applies the baseline privacy classes alone and marks every regime-conditional finding NEEDS-HUMAN.
- The policy drift check now verifies five documents against the upstream `agents-personas` policy files. Each document embeds its upstream files behind a `<!-- upstream-policy: ... -->` marker. The override names are `PERSONAS_REF` and `PERSONAS_BASE_URL`.

### Removed
- Removed the `ci/` model adapter directory. The `agents-personas` engine supplies the case builder, the model adapter, the model provider configuration, and the reply validator.
- Removed `scripts/check_pr_review_response.py`. The engine validates each model reply.
- Removed the `quality-review-pr.yml` and `security-review-pr.yml` caller workflows.

### Fixed
- Consolidated atomic JSON writes and corrupt-file preservation into a shared file utility.
- Restored bounded retry backoff for atomic writes and kept streak persistence failures non-fatal.
- Closed the OAuth callback listener during test cleanup to prevent CI test runs from reaching the job timeout.
- Added explicit OAuth listener state tracking so stopped listeners close without waiting indefinitely.
- Added a two-minute timeout to the Node.js unit test step.

## [2.4.0] - 2026-10-09

### Added
- Support for Euler quality review and Foucault security review on fork pull requests.
- Gating for fork reviews requiring maintainer `safe-to-review` label application.
- Environment protection gate requiring maintainer deployment approval in `fork-review` before model credential access.
- Comprehensive PR review architecture and lifecycle documentation in `docs/pr-quality-review.md` and `docs/pr-security-review.md`.
- Automated PR reviews and policy drift check instructions in `README.md`.

### Changed
- Configured CI workflow to trigger validation on `pull_request` labeled events when tagged with `safe-to-review`, canceling obsolete in-progress runs to avoid concurrency overlap.
- Review workflows fetch current pull request labels, fail closed when label lookup fails, and preserve resolved pull request metadata for diagnostic continuity.
- Both same-repository and fork review jobs support both `OLLAMA_API_KEY` and `MODEL_API_KEY` secrets.
- Updated Euler pin to `aac2d3fbc76e8671c32c54b4aa1a7c41c05b3f44` and Foucault pin to `f58255c8d75658e62e7cff9b607c13aeab5f5e18`, routing fork reviews via `fork_review: true` in the protected `fork-review` environment while same-repository reviews omit `fork_review`.
- Documented that Foucault `AUDIT.md` policy specification and SHA-256 digest remain unchanged from `f59866d`.
- Updated policy documentation and drift verification for latest upstream Euler `QUALITY.md` and Foucault specifications.
- Annotation runs after the review job for the resolved repository type completes on success or failure.
- Formatted `annotate` job conditions in review workflows as literal block scalars
  without expression delimiters to prevent parser evaluation errors.
- Enforced resolution success and found checks across review and skip jobs in
  review workflows to prevent masked failures.
- Configured CI workflow to handle `pull_request` `unlabeled` events, canceling in-progress runs on label removal.
- Sanitized ASCII control characters from pull request descriptions prior to output assignment in review workflows.
- Removed invalid environment keys from review caller jobs to adhere to reusable workflow syntax.
- Resolved security review pull requests by matching open pull request head revisions.
- Granted actions: read permission to quality review caller jobs for artifact download access.
- Verified adopter review scripts on security review base revision with fallback to default branch for older forks.
- Normalized model evaluator output formatting and finding categories in call adapter to satisfy reviewer structural contract.
- Resolved model API key from `MODEL_API_KEY` or `OLLAMA_API_KEY` in call adapter and forwarded both keys in runner environment.

## [2.3.0] - 2026-10-08

### Added
- Automated unit test suites for `AuthDataHelper`, `IncentiveHelper`, `QuoteHelper`, and webserver endpoints.
- Continuous integration pipelines running secret detection, dependency audit gating, ESLint, and policy drift verification.
- Comprehensive repository documentation (`README.md` and `AGENTS.md`).

### Changed
- Upgraded web framework from Express 4.21 to Express 5.2.
- Updated Twitch chat integration documentation to reflect EventSub WebSocket (`tesjs`) and Helix REST API.

### Fixed
- Fixed unreachable default file creation conditional branch in `getStreamInfo()`.
- Fixed `ReferenceError` on undeclared `replacementSub` in `TesManager.#repairSubscriptions()`.
- Fixed early-return control flow bug in `.forEach()` loops across `AuthDataHelper` and `IncentiveHelper` by migrating to `for...of` loops.
- Fixed redundant duplicate message dispatch in `updateStreaks()`.

### Removed
- Removed unused `tmi.js` (Twitch IRC) dependency and `IRC_OAUTH` environment variable.
- Deleted orphaned dead file `FileCacheService.js` and removed unreferenced `constructorIncentive()` method.

## [2.2.0] - 2026-08-08

### Security
- Bound web server listeners explicitly to local loopback interface (`127.0.0.1`).
- Enforced input validation and numeric bounds on incentive and quote parameters.
- Sanitized HTML dashboard output and restricted CORS headers to prevent cross-site scripting (XSS).
- Added duel queue length bounds and transitioned coin flips to cryptographically secure PRNG (`crypto.randomInt`).

## [2.1.0] - 2026-06-27

### Added
- Broadcaster-only `!removequote` chat command.
- Streamer shoutout command (`!so`).
- Animated and horizontal overlay layouts for the OBS Studio browser widget.
- Atomic sync file writing (`writeAtomicSync`) for stream streak persistence.

## [2.0.0] - 2026-01-16

### Changed
- Migrated codebase architecture from CommonJS (`require`) to ECMAScript Modules (ESM `import`).
- Replaced `dotenv` dependency with Node.js native `--env-file` configuration loading.
- Relocated OBS chat overlay asset to `webserver/www/chatwidget.html`.
- Added Docker containerization and Docker Compose supervisor configurations.

## [1.0.0] - 2025-05-06

### Added
- Initial KiaraBot release featuring Twitch chat interactivity and OBS browser source overlay.
- Quote management system (`!quote`, `!addquote`, `!editquote`).
- Viewer attendance stream streak tracking (`streaks.json`).
- Live stream donation goal incentive tracking (`!addincentive`, `!updateincentive`).
- Twitch EventSub WebSocket integration (`tesjs`) and OAuth authorization flow.
