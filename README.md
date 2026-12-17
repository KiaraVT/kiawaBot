# KiaraBot

KiaraBot is an integrated stream companion bot, live overlay, and web dashboard designed for Twitch and YouTube streaming. It provides chat moderation, custom commands, live quote management, viewer streak tracking, donation goal tracking, and an animated OBS browser overlay powered by WebSockets.

---

## Architecture Overview

KiaraBot is built on Node.js 22 (ESM) and consists of four primary components:

```
+-------------------------------------------------------------+
|                     start.js (Supervisor)                   |
+------------------------------+------------------------------+
                               |
            +------------------+------------------+
            |                                     |
            v                                     v
+-------------------------------------+             +-----------------------+
|         Kiara_bot.js (Core)         |             |  webserver/server.js  |
| - Twitch EventSub & Helix API       |             | - Express 5.2.1 REST  |
| - YouTube API Polling               |             | - Web Dashboard Views |
| - WebSocket Broadcaster             |             | - OBS Overlay Host    |
| - Quote / Goal State                |             | - Healthcheck (/health|
+------------------+------------------+             +-----------+-----------+
            |                                     |
            |            WebSocket Feed           |
            +------------------------------------>+
                                                  |
                                                  v
                                      +-----------------------+
                                      | webserver/www/        |
                                      | chatwidget.html (OBS) |
                                      +-----------------------+
```

### 1. Process Supervisor (`start.js`)
Coordinates the application services as managed child processes:
- Spawns and supervises `webserver/server.js` and `Kiara_bot.js`.
- Forwards and prefixes stdout and stderr streams for centralized logging.
- Manages graceful shutdown across all processes upon receiving `SIGTERM` or `SIGINT`.

### 2. Bot Core (`Kiara_bot.js`)
Handles stream platform integration and chat interactivity:
- **Twitch EventSub WebSocket & Helix API**: Ingests chat messages (`channel.chat.message`) and event subscriptions via EventSub WebSocket (`tesjs`) and dispatches bot responses via Twitch Helix REST API (`POST /helix/chat/messages`).
- **Twitch OAuth Lifecycle**: Manages access tokens and automatic refresh routines with `AuthDataHelper.js`.
- **YouTube Data API**: Polls live broadcast status and stream metrics.
- **Overlay Broadcast**: Runs a WebSocket server (`ws`) broadcasting formatted messages, emotes, and badge metadata to connected overlay clients.

### 3. Web Dashboard and REST API (`webserver/server.js`)
Runs an Express 5 web service on port `8081` (configurable via `WEB_PORT`):
- Serves responsive HTML dashboards for inspecting runtime stream state.
- Exposes RESTful JSON endpoints for external tools and automation.
- Hosts the browser source chat overlay for OBS Studio (`/chatwidget`).
- Provides container health monitoring at `/health`.

### 4. OBS Chat Overlay (`webserver/www/chatwidget.html`)
A browser overlay client that connects to the bot WebSocket server, rendering Twitch emotes, subscriber badges, and chatter messages in real time. Any number of overlays can connect at once. Each browser source holds its own connection to the shared feed.

The overlay WebSocket server listens on port `8080` on every interface and accepts up to 64 clients. Both ports live in `webserver/ports.js`, and the dashboard fills the overlay port into the page as it serves it, so the page always dials the port the listener uses. Serve the page from the dashboard. Opening `webserver/www/chatwidget.html` as a file still works, but only through a loopback fallback on the default overlay port. Upgrades pass an Origin allowlist: the dashboard origins on `127.0.0.1`, `localhost`, and `[::1]` for the dashboard port, plus the literal `null` origin that local file sources and sandboxed iframes send. Any other origin is answered with `403 Forbidden`, and the refused origin is logged. Set `OVERLAY_ALLOWED_ORIGINS` to a comma separated list to replace that list. The literal value `*` disables the check and accepts every origin, and an empty value rejects every browser page. A client that sends no Origin header, such as a script, is accepted, so the allowlist constrains browser pages rather than authenticating clients. Clients that stop answering a 30 second heartbeat ping, or let their send buffer pass 8 MiB, are disconnected. A client refused at the cap is terminated if it does not finish the close handshake. A plain HTTP request to the overlay port is answered with `426 Upgrade Required`.

---

## Chat Commands Reference

KiaraBot supports built-in and user-defined chat commands:

| Command | Arguments | Permissions | Description |
|---|---|---|---|
| `!quote` | `[id]` | Everyone | Retrieves a random quote, or a specific quote by numerical ID. |
| `!addquote` | `<text>` | Mods / Streamer | Adds a new quote to the database with an auto-incrementing ID. |
| `!editquote` | `<id> <text>` | Mods / Streamer | Updates the text of an existing quote by ID. |
| `!removequote` | `<id>` | Mods / Streamer | Deletes a quote from the database by ID. |
| `!addcommand` | `<tag> <response>` | Mods / Streamer | Registers a new custom command (invoked via `!<tag>`). |
| `!editcommand` | `<tag> <response>` | Mods / Streamer | Updates an existing custom command's response text. |
| `!so` | `<channel>` | VIPs / Mods | Generates a shoutout link for a featured streamer. |
| `!duel` | `[user]` | Everyone | Initiates or accepts a chat minigame duel between viewers. |
| `!addincentive` | `<amount>` | Mods / Streamer | Adds a contribution amount toward the active stream goal. |
| `!updateincentive` | `<command> <goal>` | Mods / Streamer | Configures the incentive trigger command name and target amount. |
| `!eventon` | None | Broadcaster | Enables event mode for charity and Colo events. |
| `!eventoff` | None | Broadcaster | Disables event mode. |
| `!timeradd` | `<tag> <minutes>` | Broadcaster / Mods | Marks an existing command as timed and sets its interval. |
| `!timerremove` | `<tag>` | Broadcaster / Mods | Removes a command from the timer list. |
| `!timerlist` | None | Broadcaster / Mods | Lists timed commands and their intervals. |

---

## Event Mode

Event mode provides a quieter chat experience during charity and Colo events. Only the broadcaster can enable or disable it with `!eventon` and `!eventoff`.

While event mode is enabled:

- Duel commands are blocked, queued duels are cleared, and pending duel timers are cancelled.
- Timed messages pause and their timers are cleared. Timer management commands stay blocked until event mode ends.
- Custom commands and unrelated chat commands are blocked.
- Quote, timezone, shoutout, quote-management, command-management, and incentive-management commands remain available.

The bot persists the mode in `data/eventMode.json` and restores it after a restart. A failed state write leaves the previous mode unchanged and reports the failure in chat.

---

## Timed Messages

Timed messages repeat an existing command on its own interval. The broadcaster and moderators mark a command with `!timeradd <tag> <minutes>`, so the command response already lives in `data/command_List.json`.

- A timed record carries `Timer: Yes` and a whole-minute `IntervalMinutes` from 1 to 1440. `!timerremove <tag>` clears both, and `!timerlist` shows the current set. Tag matching ignores letter case.
- Intervals below 60 minutes count elapsed time. Intervals of 60 minutes or more keep their local wall-clock slot for the broadcaster timezone, so a daily post stays on its local hour across daylight saving changes. The local label wins over the elapsed count, so a fall-back transition posts the repeated hour once and a spring-forward transition posts the shifted hour once. `!settimezone` moves pending slots to the new zone, including while event mode holds the timers. An unusable timezone logs one warning and falls back to elapsed time.
- The first post of an entry waits one full interval plus a random delay of up to 60 seconds. Posts are spaced at least 20 seconds apart, and at most 20 wait in the gap queue.
- A stall longer than one interval skips the missed slots and posts once at the next future slot instead of replaying the backlog.
- A post runs only while a non-bot chatter sent a message inside the activity window and the stream is live. The bot checks live status every 60 seconds and on stream events, and an unknown status counts as offline. Only stream events and the startup check record stream start streaks, so the minute poll leaves the streak file alone. A blocked post retries every 30 seconds at most three times, then waits for the next interval.
- Event mode clears every timer and resumes fresh intervals when the event ends. Wall-anchored entries resume on their stored slot instead, so a daily post keeps its hour.
- When no usable timed record exists, the bot falls back to the previous built-in rotation of `discord`, `kofi`, `socials2`, `socials1`, `links`, `patreon`, `youtube`, and `archives` every 20 minutes with the same gates.
- Unusable records are skipped with a bot log warning. The first record wins for a duplicated tag.

Set `TIMED_MESSAGES_ENABLED=false` to keep the bot running without timed posts. `TIMED_MESSAGES_ACTIVITY_WINDOW_MINUTES` changes the activity window from 1 to 1440 and defaults to 10. An invalid or out-of-range window logs a warning and uses the default. Both variables appear in the environment table below.

---

## Follow Tracking

The bot keeps current followers in `data/followers.json`. It stores no names, and Git ignores the `data/` directory. No chat command reads the file.

```json
{
  "lastSyncAt": "2026-12-16T12:00:00.000Z",
  "followers": {
    "1234567": "2024-09-11T12:00:00.000Z"
  }
}
```

- `followers` maps Twitch user IDs to UTC follow times.
- Follow times have millisecond precision when a follow event supplied them. Times from the follower list have whole seconds, because Twitch provides no more. A sync keeps the stored milliseconds when both times fall in the same second.
- A leap second, `23:59:60` UTC, is stored as `23:59:59.999`.
- `lastSyncAt` is the last time the records matched the full Twitch list. It is `null` before the first full sync. The bot logs its age at startup, or a clock warning when the time is in the future. The next full sync replaces a future time.

- Follow events add or update one record while the bot runs. They do not affect attendance streaks.
- Each bot startup reads the full follower list from Twitch, adds missing records, and corrects follow times.
- The startup sync deletes people who no longer follow only when every page reports the same total and that total matches the number of followers received. Otherwise it logs a warning, deletes nothing, and keeps the previous `lastSyncAt`. An empty list with a total of zero is a confirmed list, so it clears the file.
- A total that changes between pages restarts the sync, up to three times. If the total still changes, the bot saves the records without deleting anyone.
- A failed sync retries up to three times, then logs the failure and waits for the next startup.
- An unreadable file is renamed with a `.corrupted` suffix and rebuilt from Twitch.
- A file in the earlier flat format, with user IDs at the top level, still loads. The next write converts it.
- The broadcaster token needs `moderator:read:followers`. The bot logs a warning at startup when the token lacks it.

---

## Web Dashboard and API Endpoints

The web server (`http://127.0.0.1:8081`) exposes the following endpoints:

| Endpoint | Method | Format | Description |
|---|---|---|---|
| `/` | `GET` | HTML | Main navigation dashboard. |
| `/streaks` | `GET` | HTML | Viewer attendance streak tracker view. |
| `/quotes` | `GET` | HTML | Quote database dashboard view. |
| `/commands` | `GET` | HTML | Registered custom chat commands view. |
| `/incentives` | `GET` | HTML | Live stream donation goal tracker view (auto-refreshes every 10s). |
| `/chatwidget` | `GET` | HTML | OBS Studio browser source chat overlay. |
| `/health` | `GET` | JSON | Container and service healthcheck (`{ "status": "ok" }`). |
| `/api/streaks` | `GET` | JSON | Programmatic access to streak data (`streaks.json`). |
| `/api/quotes` | `GET` | JSON | Programmatic access to quote records (`quotes.json`). |
| `/api/commands` | `GET` | JSON | Programmatic access to custom command list (`command_List.json`). |

## Public Site

`site/` publishes quote text, quote speakers, a quote total, and attendance streak boards as a static GitHub Pages site at `https://kiaravt.github.io/kiawaBot/`. The page is a reviewed committed snapshot and never reads bot state at runtime.

`npm run export:public` builds the snapshot from `data/quotes.json` and `data/streaks.json`. `scripts/check_public_site.py` enforces the published file and field boundary. Twitch user ids, quote categories, timestamps, and session state stay private.

Publish with the export command, then run `npm run lint` and `python scripts/check_public_site.py`, review the snapshot, and merge. `.github/workflows/pages.yml` validates and deploys `site/` after the merge. `docs/public-site.md` holds the full procedure, rollback, and removal steps.

---

## OBS Studio Overlay Setup

To display the chat widget in OBS Studio:
1. Ensure the web server is running (`npm start` or Docker).
2. In OBS Studio, add a new **Browser Source**.
3. Set the **URL** to:
   ```
   http://127.0.0.1:8081/chatwidget
   ```
   The dashboard fills the overlay port into the page. Opening the HTML file directly falls back to loopback on the default overlay port.
4. Set the recommended dimensions (e.g., Width: `450`, Height: `700`).
5. Check **Shutdown source when not visible** and click **OK**.

The default allowlist covers `http://127.0.0.1:8081`, `http://localhost:8081`, and local file sources. Loading the overlay from another machine (`http://192.168.1.10:8081`) or through a local TLS proxy (`https://localhost:8081`) needs that page origin in `OVERLAY_ALLOWED_ORIGINS`. The server logs each refused origin, so it can be copied into the variable.

### Tuning the message animation

Messages slide in and slide back out when they are removed. Three CSS custom properties control the motion:

| Property | Default | Effect |
| --- | --- | --- |
| `--animation-speed` | `300ms` | Entry duration. |
| `--animation-exit-speed` | `200ms` | Removal duration. |
| `--animation-distance` | `0.5rem` | Travel distance of the slide. |

Set them in the **Custom CSS** field of the browser source. This example turns every animation off:

```css
#chat-messages {
    --animation-speed: 0ms;
    --animation-exit-speed: 0ms;
}
```

The page also honors `prefers-reduced-motion: reduce` and zeroes both durations itself. An OBS browser source follows the host operating system setting. Use the custom CSS override when the source still animates.

---

## Prerequisites

- **Node.js**: 22.0.0 or higher
- **npm**: 10.0.0 or higher
- **Python**: 3.12 or higher (for CI verification scripts and security tooling)
- **Docker & Docker Compose**: Optional, for containerized deployments

---

## Installation and Setup

1. **Clone the repository**:
   ```bash
   git clone https://github.com/KiaraVT/kiawaBot.git
   cd kiawaBot
   ```

2. **Install locked dependencies**:
   ```bash
   npm ci
   ```

3. **Configure Environment Variables**:
   Copy the example environment configuration:
   ```bash
   cp .env.example .env
   ```
   Edit `.env` and fill in the required credentials:

   | Variable | Description |
   |---|---|
   | `CLIENT_ID` | Twitch Developer Application Client ID |
   | `CLIENT_SECRET` | Twitch Developer Application Client Secret |
   | `BOT_NAME` | Twitch username of the bot account |
   | `BOT_ID` | Twitch user ID of the bot account |
   | `BROADCASTER_NAME` | Twitch channel name where the bot operates |
   | `BROADCASTER_ID` | Twitch channel user ID |
   | `WEB_PORT` | Port for the dashboard server (default: `8081`). Also allowlisted for overlay upgrades. |
| `OVERLAY_ALLOWED_ORIGINS` | Comma separated Origin allowlist for the overlay WebSocket server. Replaces the default loopback dashboard origins and local file sources. `*` disables the check and accepts every origin, and an empty value rejects every browser page. |
   | `TIMED_MESSAGES_ENABLED` | Set to `false` to keep the bot running without timed chat messages. Any other value leaves them on. |
   | `TIMED_MESSAGES_ACTIVITY_WINDOW_MINUTES` | Minutes a non-bot chat message keeps timed messages eligible, from 1 to 1440. Defaults to `10`. |
   | `NODE_ENV` | Runtime environment (`production` or `development`) |

---

## Running KiaraBot

### Local Development

Run both the bot and web server under the supervisor:
```bash
npm start
```

Run only the web server with live reload:
```bash
npm run webserver:dev
```

Run only the web server directly:
```bash
npm run webserver
```

### Docker Deployment

Build the container image:
```bash
npm run docker:build
# or: docker build -t kiara-bot .
```

Run with Docker Compose:
```bash
npm run compose:up
```

Stop Docker Compose services:
```bash
npm run compose:down
```

---

## Testing and Quality Verification

The repository enforces automated unit testing, linting, and security audits:

```bash
# Run Node.js unit and integration test suite
npm test

# Run ESLint validation
npm run lint

# Run Python CI verification test suite
python -m unittest discover tests

# Verify dependency security against npm audit baseline
python scripts/check_npm_audit.py

# Run heuristic secret detection on tracked files
python scripts/check_secrets_heuristic.py

# Verify review policies against the upstream agents-personas specifications
python scripts/check_policy_drift.py
```

---

## Automated Pull Request Reviews (agents-personas)

Reviewer personas run on the shared review engine in [abuzucom/agents-personas](https://github.com/abuzucom/agents-personas), pinned at commit `9d9b9e719975ee42e0add010fb51ac068f5eeda8`. The engine resolves the pull request, builds the review case, calls the model, and publishes one check run and one comment per persona.

### Always-on personas

`.github/workflows/persona-review.yml` evaluates every pull request after CI completes:

| Persona | Check name | Policy | Documentation |
|---|---|---|---|
| `euler` | `euler / quality` | `reviewers/euler/QUALITY.md` | [docs/pr-quality-review.md](docs/pr-quality-review.md) |
| `foucault` | `foucault / security` | `reviewers/foucault/AUDIT.md` | [docs/pr-security-review.md](docs/pr-security-review.md) |

Both personas run for every pull request CI outcome. A pull request author cannot suppress a review by changing the CI workflow.

### Label-triggered personas

`.github/workflows/persona-review-labels.yml` evaluates a pull request when a maintainer adds the matching scan label:

| Persona | Check name | Scan label | Policy | Documentation |
|---|---|---|---|---|
| `generay` | `generay / time` | `generay-scan-requested` | `reviewers/generay/TIME.md` and `reviewers/generay/SYNC.md` | [docs/pr-time-review.md](docs/pr-time-review.md) |
| `adorno` | `adorno / ui` | `adorno-scan-requested` | `reviewers/adorno/bundles/ui-full.md` | [docs/pr-ui-review.md](docs/pr-ui-review.md) |
| `havel` | `havel / privacy` | `havel-scan-requested` | `reviewers/havel/bundles/all-full.md` | [docs/pr-privacy-review.md](docs/pr-privacy-review.md) |

Only a person with triage access or higher can add a label. A new push to a labeled pull request reviews again. The `stop-requested` label pauses every persona, and removing it reviews the current head again. The havel persona declares no legal scope, so the review applies the baseline privacy classes alone.

### Model Authentication
The engine supplies its own model adapter. The callers map either `OLLAMA_API_KEY` or `MODEL_API_KEY` to the engine secret `MODEL_API_KEY`.

### Review Gating
Every model review runs through the protected `fork-review` GitHub environment. A maintainer approves the deployment before the provider key reaches a job. The environment holds no secrets. The provider key is the repository-level `OLLAMA_API_KEY` secret.

The annotation job runs outside that gate on purpose. It checks out the default branch, runs trusted composite action code, receives no provider key, and only updates the comment the engine posted.

Pull request files reach the engine as git objects and never execute. The engine reads the pull request title, description, and diff as untrusted text.

### Review Scope
The always-on personas skip pull requests that change only `CHANGELOG.md`, `README.md`, or `docs/**`. The `euler-scan-requested` and `foucault-scan-requested` labels override that filter.

A BLOCK verdict fails the check. A NEEDS-HUMAN verdict warns and concludes neutral.

### Policy Drift Verification
Local policy documentation incorporates exact upstream specifications. Run the drift check script to verify SHA-256 integrity:
```bash
python scripts/check_policy_drift.py
```

The script verifies five documents against the upstream `agents-personas` policy files. It reads the upstream commit from `PERSONAS_REF` and the upstream location from `PERSONAS_BASE_URL`. Both default to the pinned release.

