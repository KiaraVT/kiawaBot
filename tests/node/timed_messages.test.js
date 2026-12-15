import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DateTime } from "luxon";

import {
    getStreamerTimezone,
    setStreamerTimezone
} from "../../timeUtils.js";
import {
    DEFAULT_ACTIVITY_WINDOW_MINUTES,
    FALLBACK_COMMANDS,
    MAX_INTERVAL_MINUTES,
    MAX_QUEUE_LENGTH,
    MIN_INTERVAL_MINUTES,
    TimedMessagesScheduler,
    formatTimerList,
    isTimersEnabled,
    isValidIntervalMinutes,
    parseActivityWindowMinutes
} from "../../TimedMessagesHelper.js";

const MINUTE_MS = 60 * 1000;
const GAP_MS = 20 * 1000;
const RETRY_MS = 30 * 1000;

const TEMP_DIRECTORY = fs.mkdtempSync(path.join(os.tmpdir(), "timed-messages-"));
const COMMAND_FILE = path.join(TEMP_DIRECTORY, "command_List.json");
process.env.NODE_ENV = "test";
process.env.EVENT_MODE_PATH = path.join(TEMP_DIRECTORY, "eventMode.json");
process.env.COMMAND_LIST_PATH = COMMAND_FILE;

const kiaraBot = await import("../../Kiara_bot.js");

/**
 * Build deterministic timer fakes, a controllable monotonic clock, and a wall
 * clock that advances in step with it.
 *
 * @param {number} [startWallMs]
 * @returns {{clock: {value: number}, wallNowMs: Function, setTimeoutFn: Function, clearTimeoutFn: Function, advance: Function, pending: Function}}
 */
function createFakeTimers(startWallMs = Date.UTC(2026, 0, 1, 12, 0, 0)) {
    const clock = { value: 0 };
    let nextId = 1;
    const timers = new Map();

    const setTimeoutFn = (callback, delay) => {
        const id = nextId;
        nextId += 1;
        timers.set(id, { callback, due: clock.value + delay });
        return id;
    };

    const clearTimeoutFn = (id) => {
        timers.delete(id);
    };

    const advance = (milliseconds) => {
        clock.value += milliseconds;
        let processed = 0;
        let dueTimer = true;
        while (dueTimer && processed < 1000) {
            dueTimer = false;
            for (const [id, timer] of [...timers]) {
                if (timer.due <= clock.value) {
                    timers.delete(id);
                    timer.callback();
                    processed += 1;
                    dueTimer = true;
                    break;
                }
            }
        }
        if (processed >= 1000) {
            throw new Error("Fake timers did not settle");
        }
    };

    return {
        clock,
        wallNowMs: () => startWallMs + clock.value,
        setTimeoutFn,
        clearTimeoutFn,
        advance,
        pending: () => timers.size
    };
}

/**
 * Build a scheduler wired to fakes.
 *
 * @param {object} [overrides]
 * @returns {{scheduler: TimedMessagesScheduler, timers: object, posted: string[], warnings: string[]}}
 */
function createScheduler(overrides = {}) {
    const { startWallMs, ...schedulerOptions } = overrides;
    const timers = createFakeTimers(startWallMs);
    const posted = [];
    const warnings = [];
    const logger = {
        info: () => {},
        warn: (message) => warnings.push(String(message)),
        error: (message) => warnings.push(String(message))
    };
    const scheduler = new TimedMessagesScheduler({
        post: (tag) => { posted.push(tag); },
        isLive: () => true,
        isActivityFresh: () => true,
        isEventMode: () => false,
        now: () => timers.clock.value,
        wallNowMs: timers.wallNowMs,
        zone: () => "UTC",
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
        random: () => 0,
        logger,
        ...schedulerOptions
    });
    return { scheduler, timers, posted, warnings };
}

/**
 * Wait for a condition on the real event loop, so an asynchronous post chain
 * settles without a fixed sleep.
 *
 * @param {() => boolean} check
 * @param {string} description
 * @returns {Promise<void>}
 */
async function waitFor(check, description) {
    const deadline = Date.now() + 2000;
    while (!check()) {
        if (Date.now() > deadline) {
            assert.fail(`timed out waiting for ${description}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
}

/**
 * Wait until a value stops changing, so an asynchronous post chain has finished
 * before a count is asserted.
 *
 * @param {() => number} read
 * @param {string} description
 * @returns {Promise<void>}
 */
async function waitForStable(read, description) {
    const settleMs = 25;
    const deadline = Date.now() + 2000;
    let last = read();
    let stableSince = Date.now();
    while (Date.now() - stableSince < settleMs) {
        if (Date.now() > deadline) {
            assert.fail(`timed out waiting for ${description}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
        const value = read();
        if (value !== last) {
            last = value;
            stableSince = Date.now();
        }
    }
}

function timedRecord(tag, intervalMinutes, extra = {}) {
    return { Index: "1", Tag: tag, Response: `Response ${tag}`, Timer: "Yes", IntervalMinutes: intervalMinutes, ...extra };
}

test.beforeEach(() => {
    fs.writeFileSync(COMMAND_FILE, "[]");
});

test.afterEach(() => {
    kiaraBot.timedMessagesScheduler.stop();
});

test.after(async () => {
    await kiaraBot.performGracefulExit({ exitProcess: false });
});

test("isValidIntervalMinutes enforces whole minutes inside the bounds", () => {
    assert.equal(isValidIntervalMinutes(MIN_INTERVAL_MINUTES), true);
    assert.equal(isValidIntervalMinutes(MAX_INTERVAL_MINUTES), true);
    assert.equal(isValidIntervalMinutes(0), false);
    assert.equal(isValidIntervalMinutes(MAX_INTERVAL_MINUTES + 1), false);
    assert.equal(isValidIntervalMinutes(1.5), false);
    assert.equal(isValidIntervalMinutes("10"), false);
});

test("isTimersEnabled disables only the exact false value", () => {
    assert.equal(isTimersEnabled(undefined), true);
    assert.equal(isTimersEnabled(""), true);
    assert.equal(isTimersEnabled("true"), true);
    assert.equal(isTimersEnabled("FALSE"), false);
    assert.equal(isTimersEnabled("false"), false);
});

test("parseActivityWindowMinutes accepts positive integers and warns on invalid input", () => {
    const warnings = [];
    const logger = { warn: (message) => warnings.push(message) };

    assert.equal(parseActivityWindowMinutes(undefined, logger), DEFAULT_ACTIVITY_WINDOW_MINUTES);
    assert.equal(parseActivityWindowMinutes("", logger), DEFAULT_ACTIVITY_WINDOW_MINUTES);
    assert.equal(parseActivityWindowMinutes("25", logger), 25);
    assert.equal(parseActivityWindowMinutes("1440", logger), 1440);

    assert.equal(parseActivityWindowMinutes("0", logger), DEFAULT_ACTIVITY_WINDOW_MINUTES);
    assert.equal(parseActivityWindowMinutes("1.5", logger), DEFAULT_ACTIVITY_WINDOW_MINUTES);
    assert.equal(parseActivityWindowMinutes("abc", logger), DEFAULT_ACTIVITY_WINDOW_MINUTES);
    assert.equal(parseActivityWindowMinutes("1441", logger), DEFAULT_ACTIVITY_WINDOW_MINUTES);
    assert.equal(parseActivityWindowMinutes("9".repeat(400), logger), DEFAULT_ACTIVITY_WINDOW_MINUTES);
    assert.equal(warnings.length, 5);
});

test("resolveCommandPath keeps the test list inside the temporary root", () => {
    const previousListPath = process.env.COMMAND_LIST_PATH;
    const previousEnvironment = process.env.NODE_ENV;
    try {
        process.env.COMMAND_LIST_PATH = path.join(process.cwd(), "outside-command-list.json");
        assert.throws(() => kiaraBot.resolveCommandPath(), /temporary directory/);

        process.env.NODE_ENV = "development";
        const originalWarn = console.warn;
        const warnings = [];
        console.warn = (message) => warnings.push(String(message));
        try {
            assert.equal(kiaraBot.resolveCommandPath(), "./data/command_List.json");
        } finally {
            console.warn = originalWarn;
        }
        assert.equal(warnings.some((warning) => warning.includes("Ignoring COMMAND_LIST_PATH")), true);

        process.env.NODE_ENV = "test";
        process.env.COMMAND_LIST_PATH = previousListPath;
        assert.equal(kiaraBot.resolveCommandPath(), path.resolve(COMMAND_FILE));

        process.env.COMMAND_LIST_PATH = "";
        assert.equal(kiaraBot.resolveCommandPath(), "./data/command_List.json");
    } finally {
        process.env.COMMAND_LIST_PATH = previousListPath;
        process.env.NODE_ENV = previousEnvironment;
    }
});

test("load keeps the first duplicate and skips unusable records with a warning", async () => {
    const { scheduler, warnings } = createScheduler();
    const result = await scheduler.start([
        timedRecord("alpha", 10),
        { Tag: "plain", Response: "Plain", Timer: "No" },
        timedRecord("zero", 0),
        timedRecord("string", "30"),
        timedRecord("empty", 5, { Response: "   " }),
        timedRecord("alpha", 20, { Response: "Duplicate" }),
        { Response: "No tag", Timer: "Yes", IntervalMinutes: 10 }
    ]);

    assert.deepEqual(result.entries, [{ tag: "alpha", intervalMinutes: 10 }]);
    assert.equal(result.usedFallback, false);
    assert.equal(warnings.length, 5);
});

test("start with no timed records arms the fallback rotation", async () => {
    const { scheduler, timers, posted } = createScheduler();
    const result = await scheduler.start([]);

    assert.equal(result.usedFallback, true);
    assert.equal(scheduler.isFallbackActive(), true);

    timers.advance(20 * MINUTE_MS);
    assert.deepEqual(posted, [FALLBACK_COMMANDS[0]]);

    timers.advance(20 * MINUTE_MS);
    assert.deepEqual(posted, [FALLBACK_COMMANDS[0], FALLBACK_COMMANDS[1]]);

    scheduler.stop();
});

test("an injected fallback interval replaces the built-in one", async () => {
    const { scheduler, timers, posted } = createScheduler({ fallbackIntervalMs: 5 * MINUTE_MS });
    await scheduler.start([]);

    timers.advance(5 * MINUTE_MS);
    assert.deepEqual(posted, [FALLBACK_COMMANDS[0]]);

    timers.advance(5 * MINUTE_MS);
    assert.deepEqual(posted, [FALLBACK_COMMANDS[0], FALLBACK_COMMANDS[1]]);

    scheduler.stop();
});

test("start falls back to the rotation when the command list cannot be read", async () => {
    const failures = [
        {
            name: "a failed read",
            readRecords: async () => { throw new Error("boom"); },
            warning: "Could not read the command list"
        },
        {
            name: "a non-array read",
            readRecords: async () => ({ tags: [] }),
            warning: "not an array"
        }
    ];

    for (const { name, readRecords, warning } of failures) {
        const { scheduler, timers, posted, warnings } = createScheduler({ readRecords });
        const result = await scheduler.start();

        assert.equal(result.usedFallback, true, name);
        assert.deepEqual(result.entries, [], name);
        assert.equal(warnings.some((message) => message.includes(warning)), true, name);

        timers.advance(20 * MINUTE_MS);
        assert.deepEqual(posted, [FALLBACK_COMMANDS[0]], name);

        scheduler.stop();
    }
});

test("an entry posts only while chat activity is fresh", async () => {
    let activityFresh = false;
    const { scheduler, timers, posted } = createScheduler({ isActivityFresh: () => activityFresh });
    await scheduler.start([timedRecord("links", 10)]);

    timers.advance(10 * MINUTE_MS);
    assert.deepEqual(posted, []);

    activityFresh = true;
    timers.advance(RETRY_MS);
    assert.deepEqual(posted, ["links"]);

    scheduler.stop();
});

test("a closed gate retries three times and then waits for the next interval", async () => {
    let live = false;
    const { scheduler, timers, posted, warnings } = createScheduler({ isLive: () => live });
    await scheduler.start([timedRecord("links", 10)]);

    timers.advance(10 * MINUTE_MS);
    assert.deepEqual(posted, []);
    assert.equal(timers.pending(), 1);

    timers.advance(RETRY_MS);
    timers.advance(RETRY_MS);
    assert.deepEqual(posted, []);

    timers.advance(RETRY_MS);
    assert.deepEqual(posted, []);
    assert.equal(warnings.some((warning) => warning.includes("dropped")), true);

    live = true;
    timers.advance(10 * MINUTE_MS);
    assert.deepEqual(posted, ["links"]);

    scheduler.stop();
});

test("a stall past several intervals posts once and skips the missed slots", async () => {
    const { scheduler, timers, posted } = createScheduler();
    await scheduler.start([timedRecord("links", 10)]);

    timers.advance(50 * MINUTE_MS);
    assert.deepEqual(posted, ["links"]);

    timers.advance(9 * MINUTE_MS);
    assert.deepEqual(posted, ["links"], "the next slot is 60 minutes, not 20");

    timers.advance(MINUTE_MS);
    assert.deepEqual(posted, ["links", "links"]);

    scheduler.stop();
});

test("a stall with a closed gate drops one post and skips the missed slots", async () => {
    let live = false;
    const { scheduler, timers, posted, warnings } = createScheduler({ isLive: () => live });
    await scheduler.start([timedRecord("links", 10)]);

    timers.advance(50 * MINUTE_MS);
    assert.deepEqual(posted, []);
    for (let attempt = 0; attempt < 3; attempt += 1) {
        timers.advance(RETRY_MS);
    }
    assert.equal(warnings.some((warning) => warning.includes("dropped")), true);

    live = true;
    timers.advance(8 * MINUTE_MS);
    assert.deepEqual(posted, []);

    timers.advance(90 * 1000);
    assert.deepEqual(posted, ["links"], "the backlog is not replayed");

    scheduler.stop();
});

test("intervals of an hour or more keep their local wall-clock slot", async () => {
    const zone = "America/New_York";
    const start = DateTime.fromObject({ year: 2026, month: 3, day: 8, hour: 0, minute: 0 }, { zone });
    const { scheduler, timers, posted } = createScheduler({
        zone: () => zone,
        startWallMs: start.toMillis()
    });
    await scheduler.start([timedRecord("links", 60)]);

    const firedLocalTimes = [];
    const runTo = async (milliseconds) => {
        timers.advance(milliseconds);
        if (posted.length > firedLocalTimes.length) {
            const local = DateTime.fromMillis(timers.wallNowMs(), { zone });
            firedLocalTimes.push(local.toFormat("HH:mm"));
        }
    };

    await runTo(60 * MINUTE_MS);
    await runTo(60 * MINUTE_MS);
    await runTo(60 * MINUTE_MS);

    assert.deepEqual(firedLocalTimes, ["01:00", "03:00", "04:00"]);
    assert.equal(posted.length, 3);

    scheduler.stop();
});

test("an hourly interval keeps one post per local hour over a fall-back", async () => {
    const zone = "America/New_York";
    const start = DateTime.fromObject({ year: 2026, month: 11, day: 1, hour: 0, minute: 0 }, { zone });
    const { scheduler, timers, posted } = createScheduler({
        zone: () => zone,
        startWallMs: start.toMillis()
    });
    await scheduler.start([timedRecord("links", 60)]);

    const firedLocalTimes = [];
    const runTo = async (milliseconds) => {
        timers.advance(milliseconds);
        if (posted.length > firedLocalTimes.length) {
            const local = DateTime.fromMillis(timers.wallNowMs(), { zone });
            firedLocalTimes.push(local.toFormat("HH:mm"));
        }
    };

    await runTo(60 * MINUTE_MS);
    await runTo(60 * MINUTE_MS);
    await runTo(60 * MINUTE_MS);
    await runTo(60 * MINUTE_MS);

    assert.deepEqual(firedLocalTimes, ["01:00", "02:00", "03:00"]);
    assert.equal(posted.length, 3, "the repeated hour is posted once");

    scheduler.stop();
});

test("a 1440-minute interval holds its local hour across a DST change", async () => {
    const zone = "America/New_York";
    const start = DateTime.fromObject({ year: 2026, month: 3, day: 7, hour: 20, minute: 0 }, { zone });
    const { scheduler, timers, posted } = createScheduler({ zone: () => zone, startWallMs: start.toMillis() });
    await scheduler.start([timedRecord("links", MAX_INTERVAL_MINUTES)]);

    timers.advance(23 * 60 * MINUTE_MS - 1);
    assert.deepEqual(posted, []);

    timers.advance(1);
    assert.deepEqual(posted, ["links"]);
    const local = DateTime.fromMillis(timers.wallNowMs(), { zone });
    assert.equal(local.toFormat("yyyy-MM-dd HH:mm"), "2026-03-08 20:00");

    scheduler.stop();
});

test("a timezone change re-anchors pending wall slots to the new zone", async () => {
    let zone = "UTC";
    const start = DateTime.fromObject({ year: 2026, month: 1, day: 1, hour: 0, minute: 0 }, { zone: "UTC" });
    const { scheduler, timers, posted } = createScheduler({
        zone: () => zone,
        startWallMs: start.toMillis()
    });
    await scheduler.start([timedRecord("links", 60)]);

    timers.advance(60 * MINUTE_MS);
    assert.deepEqual(posted, ["links"]);

    zone = "Asia/Tokyo";
    scheduler.reanchorWallSlots();

    timers.advance(59 * MINUTE_MS);
    assert.deepEqual(posted, ["links"]);
    timers.advance(MINUTE_MS);
    assert.deepEqual(posted, ["links", "links"]);

    const local = DateTime.fromMillis(timers.wallNowMs(), { zone });
    assert.equal(local.toFormat("HH:mm"), "11:00", "the slot keeps the whole-hour label");

    scheduler.stop();
});

test("a timezone change during a pause re-anchors the slot that resume arms", async () => {
    let zone = "UTC";
    const start = DateTime.fromObject({ year: 2026, month: 1, day: 1, hour: 0, minute: 0 }, { zone: "UTC" });
    const { scheduler, timers, posted } = createScheduler({
        zone: () => zone,
        startWallMs: start.toMillis()
    });
    await scheduler.start([timedRecord("links", 60)]);

    timers.advance(60 * MINUTE_MS);
    assert.deepEqual(posted, ["links"]);

    scheduler.pause();
    zone = "Asia/Tokyo";
    assert.equal(scheduler.reanchorWallSlots(), 1, "the paused slot is still re-anchored");

    scheduler.resume();
    timers.advance(59 * MINUTE_MS);
    assert.deepEqual(posted, ["links"]);
    timers.advance(MINUTE_MS);
    assert.deepEqual(posted, ["links", "links"]);

    const local = DateTime.fromMillis(timers.wallNowMs(), { zone });
    assert.equal(local.toFormat("HH:mm"), "11:00", "resume arms the re-anchored slot");

    scheduler.stop();
});

test("an entry armed in an unusable zone re-anchors once the zone resolves", async () => {
    let zone = "Not/AZone";
    const start = DateTime.fromObject({ year: 2026, month: 1, day: 1, hour: 0, minute: 0 }, { zone: "UTC" });
    const { scheduler, timers, posted, warnings } = createScheduler({
        zone: () => zone,
        startWallMs: start.toMillis()
    });
    await scheduler.start([timedRecord("links", 60)]);

    zone = "Asia/Tokyo";
    assert.equal(scheduler.reanchorWallSlots(), 1, "the anchor survived the unusable zone");

    timers.advance(60 * MINUTE_MS);
    assert.deepEqual(posted, ["links"]);
    const local = DateTime.fromMillis(timers.wallNowMs(), { zone });
    assert.equal(local.toFormat("HH:mm"), "10:00", "the entry returns to a wall-clock slot");
    assert.equal(warnings.filter((warning) => warning.includes("unusable")).length, 1);

    scheduler.stop();
});

test("an unusable zone warns once and falls back to elapsed time", async () => {
    const { scheduler, timers, posted, warnings } = createScheduler({ zone: () => "Not/AZone" });
    await scheduler.start([timedRecord("links", 60)]);

    const unusableWarnings = () => warnings.filter((warning) => warning.includes("unusable"));
    assert.equal(unusableWarnings().length, 1);

    timers.advance(60 * MINUTE_MS);
    assert.deepEqual(posted, ["links"], "the interval still elapses without a zone");

    assert.equal(scheduler.reanchorWallSlots(), 0);
    assert.equal(unusableWarnings().length, 1, "a re-anchor must not repeat the warning");

    timers.advance(60 * MINUTE_MS);
    assert.deepEqual(posted, ["links", "links"]);
    assert.equal(unusableWarnings().length, 1, "later arms must not repeat the warning");

    scheduler.stop();
});

test("a resume in an unusable zone falls back to elapsed time", async () => {
    let zone = "UTC";
    const start = DateTime.fromObject({ year: 2026, month: 1, day: 1, hour: 0, minute: 0 }, { zone: "UTC" });
    const { scheduler, timers, posted, warnings } = createScheduler({
        zone: () => zone,
        startWallMs: start.toMillis()
    });
    await scheduler.start([timedRecord("links", 60)]);

    scheduler.pause();
    timers.advance(60 * MINUTE_MS);
    zone = "Not/AZone";
    assert.equal(scheduler.reanchorWallSlots(), 0, "the paused slot cannot resolve");

    scheduler.resume();
    timers.advance(59 * MINUTE_MS);
    assert.deepEqual(posted, [], "the stale slot does not fire on resume");
    timers.advance(MINUTE_MS);
    assert.deepEqual(posted, ["links"], "the entry still posts on elapsed time");
    assert.equal(warnings.filter((warning) => warning.includes("unusable")).length, 1);

    scheduler.stop();
});

test("a resume after a pause in retries restores the whole allowance", async () => {
    let live = false;
    const { scheduler, timers, posted, warnings } = createScheduler({ isLive: () => live });
    await scheduler.start([timedRecord("links", 10)]);

    timers.advance(10 * MINUTE_MS);
    timers.advance(RETRY_MS);
    timers.advance(RETRY_MS);
    assert.equal(warnings.filter((warning) => warning.includes("retry")).length, 3);

    scheduler.pause();
    scheduler.resume();

    timers.advance(10 * MINUTE_MS);
    assert.deepEqual(posted, []);

    for (let attempt = 1; attempt <= 3; attempt += 1) {
        timers.advance(RETRY_MS);
        assert.deepEqual(posted, []);
        assert.equal(warnings.some((warning) => warning.includes(`retry ${attempt} of 3`)), true);
    }

    timers.advance(RETRY_MS);
    assert.equal(warnings.some((warning) => warning.includes("dropped")), true);

    live = true;
    timers.advance(10 * MINUTE_MS);
    assert.deepEqual(posted, ["links"]);

    scheduler.stop();
});

test("near-simultaneous posts are spaced by the minimum gap", async () => {
    const { scheduler, timers, posted } = createScheduler();
    await scheduler.start([timedRecord("one", 10), timedRecord("two", 10)]);

    timers.advance(10 * MINUTE_MS);
    assert.deepEqual(posted, ["one"]);

    timers.advance(GAP_MS - 1);
    assert.deepEqual(posted, ["one"]);

    timers.advance(1);
    assert.deepEqual(posted, ["one", "two"]);

    scheduler.stop();
});

test("the first arm shifts the delay by the jitter draw", async () => {
    const { scheduler, timers, posted } = createScheduler({ random: () => 0.5 });

    await scheduler.start([timedRecord("links", 10)]);
    timers.advance(10 * MINUTE_MS + 29999);
    assert.deepEqual(posted, [], "half of the one minute budget is still pending");

    timers.advance(1);
    assert.deepEqual(posted, ["links"], "the draw adds 30 seconds to the interval");

    scheduler.stop();
});

test("a non-positive jitter budget arms the bare interval", async () => {
    const { scheduler, timers, posted } = createScheduler({ random: () => 0.5, maxJitterMs: -1 });

    await scheduler.start([timedRecord("links", 10)]);
    timers.advance(10 * MINUTE_MS - 1);
    assert.deepEqual(posted, [], "a negative budget must not pull the fire earlier");

    timers.advance(1);
    assert.deepEqual(posted, ["links"]);

    scheduler.stop();
});

test("a rejecting post logs and the queue keeps draining", async () => {
    const postedTags = [];
    const { scheduler, timers, warnings } = createScheduler({
        maxJitterMs: 0,
        post: (tag) => {
            postedTags.push(tag);
            return tag === "one" ? Promise.reject(new Error("chat down")) : undefined;
        }
    });
    await scheduler.start([timedRecord("one", 10), timedRecord("two", 10), timedRecord("three", 10)]);

    timers.advance(10 * MINUTE_MS);
    await waitFor(() => warnings.some((warning) => warning.includes('Failed to post "!one"')), "the failure log");
    assert.deepEqual(postedTags, ["one"]);

    timers.advance(GAP_MS);
    await waitFor(() => postedTags.length === 2, "the next queued post");
    timers.advance(GAP_MS);
    await waitFor(() => postedTags.length === 3, "the last queued post");
    assert.deepEqual(postedTags, ["one", "two", "three"], "the queue keeps draining after a rejection");

    scheduler.stop();
});

test("the pending queue is bounded by arrival order and overflow drops the newest", async () => {
    const { scheduler, timers, posted, warnings } = createScheduler();
    const records = [];
    for (let index = 0; index <= MAX_QUEUE_LENGTH + 1; index += 1) {
        records.push(timedRecord(`tag${index}`, 10));
    }

    await scheduler.start(records);
    timers.advance(10 * MINUTE_MS);

    for (let index = 0; index < MAX_QUEUE_LENGTH; index += 1) {
        timers.advance(GAP_MS);
    }

    const keptTags = records.slice(0, MAX_QUEUE_LENGTH + 1).map((record) => record.Tag);
    assert.deepEqual(posted, keptTags, "the queue drains in arrival order");
    assert.equal(warnings.some((warning) => warning.includes(`Post for "!tag${MAX_QUEUE_LENGTH + 1}" dropped`)), true);

    scheduler.stop();
});

test("pause clears entry timers and the queue, and resume re-arms a full interval", async () => {
    const { scheduler, timers, posted } = createScheduler();
    await scheduler.start([timedRecord("one", 10), timedRecord("two", 10)]);

    timers.advance(10 * MINUTE_MS);
    assert.deepEqual(posted, ["one"]);

    scheduler.pause();
    assert.equal(timers.pending(), 0);

    timers.advance(30 * MINUTE_MS);
    assert.deepEqual(posted, ["one"]);

    scheduler.resume();
    timers.advance(10 * MINUTE_MS);
    assert.equal(posted.length, 2);

    scheduler.stop();
});

test("removing an entry drops its queued post and the last removal restores the fallback", async () => {
    const { scheduler, timers, posted } = createScheduler();
    await scheduler.start([timedRecord("one", 10), timedRecord("two", 10)]);

    timers.advance(10 * MINUTE_MS);
    assert.deepEqual(posted, ["one"]);

    scheduler.stopEntry("two");
    timers.advance(GAP_MS);
    assert.deepEqual(posted, ["one"]);
    assert.equal(scheduler.isFallbackActive(), false);

    scheduler.stopEntry("one");
    assert.equal(scheduler.isFallbackActive(), true);

    scheduler.stop();
});

test("stop clears everything", async () => {
    const { scheduler, timers, posted } = createScheduler();
    await scheduler.start([timedRecord("one", 10)]);

    scheduler.stop();
    assert.equal(timers.pending(), 0);

    timers.advance(60 * MINUTE_MS);
    assert.deepEqual(posted, []);
});

test("the live poll sets, clears, and recovers the flag", async () => {
    let reply = { online: true, data: [] };
    let failing = false;
    const fetchInfo = async () => {
        if (failing) {
            throw new Error("api down");
        }
        return reply;
    };
    const originalError = console.error;
    console.error = () => {};
    try {
        await kiaraBot.refreshStreamLive({ fetchInfo });
        assert.equal(kiaraBot.isStreamLive(), true);

        failing = true;
        await kiaraBot.refreshStreamLive({ fetchInfo });
        assert.equal(kiaraBot.isStreamLive(), false, "unknown status counts as offline");

        failing = false;
        reply = { online: false, data: [] };
        await kiaraBot.refreshStreamLive({ fetchInfo });
        assert.equal(kiaraBot.isStreamLive(), false);

        reply = { online: true, data: [] };
        await kiaraBot.refreshStreamLive({ fetchInfo });
        assert.equal(kiaraBot.isStreamLive(), true);
    } finally {
        console.error = originalError;
    }
});

test("a live poll tick asks the reader to skip streak bookkeeping", async () => {
    const received = [];
    const fetchInfo = async (id, type, first, options) => {
        received.push(options);
        return { online: true, data: [] };
    };

    await kiaraBot.pollStreamLive({ fetchInfo });
    assert.equal(received[0].trackStreak, false);
    assert.equal(kiaraBot.isStreamLive(), true);

    await kiaraBot.refreshStreamLive({ fetchInfo });
    assert.equal(received[1].trackStreak, true, "the startup check still records the streak");
});

test("a poll tick leaves the streak state and its warning alone", async () => {
    const streakPath = path.join(TEMP_DIRECTORY, "streaks.json");
    const startedAt = "2026-12-14T09:00:00Z";
    fs.writeFileSync(streakPath, JSON.stringify({
        Last_Stream: { Start: "2026-12-13T09:00:00Z", End: "2026-12-13T12:00:00Z" },
        Current_Stream: { Start: startedAt },
        Users: {}
    }, null, 2));
    const before = fs.readFileSync(streakPath, "utf8");
    const fetch = async () => ({ data: [{ started_at: startedAt }] });
    const warnings = [];
    const originalInfo = console.info;
    const originalWarn = console.warn;
    console.info = () => {};
    console.warn = (message) => warnings.push(String(message));
    try {
        const polled = await kiaraBot.getStreamInfo("1", "all", "1", { trackStreak: false, fetch, streakPath });
        assert.equal(polled.online, true);
        assert.deepEqual(warnings, [], "the poll stays quiet");
        assert.equal(fs.readFileSync(streakPath, "utf8"), before, "the poll leaves the streak file alone");

        await kiaraBot.getStreamInfo("1", "all", "1", { fetch, streakPath });
        assert.equal(
            warnings.some((warning) => warning.includes("restarted_within_window")),
            true,
            "the tracked check still reports the restart window"
        );
    } finally {
        console.info = originalInfo;
        console.warn = originalWarn;
    }
});

test("a broadcaster !timeradd reaches chat with the command response", async () => {
    const scheduler = kiaraBot.timedMessagesScheduler;
    const timers = createFakeTimers();
    const originalTiming = {
        now: scheduler.now,
        wallNowMs: scheduler.wallNowMs,
        setTimeoutFn: scheduler.setTimeoutFn,
        clearTimeoutFn: scheduler.clearTimeoutFn,
        random: scheduler.random
    };
    const sent = [];
    const replies = [];
    fs.writeFileSync(COMMAND_FILE, JSON.stringify([
        { Index: "1", Tag: "links", Response: "Links here", Timer: "No" }
    ], null, 2));

    kiaraBot.setPostMessageOverride((userId, message) => {
        sent.push(message);
        return Promise.resolve({ ok: true, data: {} });
    });
    kiaraBot.setStreamLive(true);
    try {
        scheduler.now = () => timers.clock.value;
        scheduler.wallNowMs = timers.wallNowMs;
        scheduler.setTimeoutFn = timers.setTimeoutFn;
        scheduler.clearTimeoutFn = timers.clearTimeoutFn;
        scheduler.random = () => 0;
        await scheduler.start([]);

        await kiaraBot.handleChatMessage({
            chatter_user_id: "broadcaster",
            chatter_user_name: "broadcaster",
            chatter_user_login: "broadcaster",
            message: { text: "!timeradd links 1" },
            badges: [{ set_id: "broadcaster", id: "1" }]
        }, undefined, { notify: (message) => replies.push(message) });

        assert.equal(replies.at(-1), "@broadcaster !links: every 1 min.");
        assert.deepEqual(scheduler.list(), [{ tag: "links", intervalMinutes: 1 }]);

        timers.advance(MINUTE_MS);
        await waitFor(() => sent.includes("Links here"), "the armed entry to post");
        assert.deepEqual(sent, ["Links here"], "the armed entry posts the stored response");
    } finally {
        scheduler.now = originalTiming.now;
        scheduler.wallNowMs = originalTiming.wallNowMs;
        scheduler.setTimeoutFn = originalTiming.setTimeoutFn;
        scheduler.clearTimeoutFn = originalTiming.clearTimeoutFn;
        scheduler.random = originalTiming.random;
        kiaraBot.setPostMessageOverride(null);
        kiaraBot.setStreamLive(false);
    }
});

test("event mode pauses the armed entries and resume re-arms them", async () => {
    const scheduler = kiaraBot.timedMessagesScheduler;
    const timers = createFakeTimers();
    const originalTiming = {
        now: scheduler.now,
        wallNowMs: scheduler.wallNowMs,
        setTimeoutFn: scheduler.setTimeoutFn,
        clearTimeoutFn: scheduler.clearTimeoutFn,
        random: scheduler.random
    };
    const replies = [];
    fs.writeFileSync(COMMAND_FILE, JSON.stringify([
        { Index: "1", Tag: "links", Response: "Links here", Timer: "No" }
    ], null, 2));

    const broadcasterMessage = (text) => ({
        chatter_user_id: "broadcaster",
        chatter_user_name: "broadcaster",
        chatter_user_login: "broadcaster",
        message: { text },
        badges: [{ set_id: "broadcaster", id: "1" }]
    });

    kiaraBot.setStreamLive(true);
    try {
        scheduler.now = () => timers.clock.value;
        scheduler.wallNowMs = timers.wallNowMs;
        scheduler.setTimeoutFn = timers.setTimeoutFn;
        scheduler.clearTimeoutFn = timers.clearTimeoutFn;
        scheduler.random = () => 0;
        await scheduler.start([]);

        await kiaraBot.handleChatMessage(broadcasterMessage("!timeradd links 1"), undefined, {
            notify: (message) => replies.push(message)
        });
        assert.equal(timers.pending(), 1);

        await kiaraBot.handleChatMessage(broadcasterMessage("!eventon"), undefined, {
            notify: (message) => replies.push(message)
        });
        assert.equal(kiaraBot.eventModeState.isEnabled(), true);
        assert.equal(timers.pending(), 0, "event mode must clear the entry timer");
        assert.equal(timers.advance(5 * MINUTE_MS), undefined);
        assert.equal(timers.pending(), 0, "nothing re-arms while event mode holds");

        await kiaraBot.handleChatMessage(broadcasterMessage("!eventoff"), undefined, {
            notify: (message) => replies.push(message)
        });
        assert.equal(kiaraBot.eventModeState.isEnabled(), false);
        assert.equal(timers.pending(), 1, "the entry must arm again after event mode");
        assert.deepEqual(scheduler.list(), [{ tag: "links", intervalMinutes: 1 }]);
        assert.equal(replies.at(-1), "Event mode OFF kiawaYay");
    } finally {
        scheduler.now = originalTiming.now;
        scheduler.wallNowMs = originalTiming.wallNowMs;
        scheduler.setTimeoutFn = originalTiming.setTimeoutFn;
        scheduler.clearTimeoutFn = originalTiming.clearTimeoutFn;
        scheduler.random = originalTiming.random;
        kiaraBot.eventModeState.setEnabled(false);
        kiaraBot.setStreamLive(false);
    }
});

test("a broadcaster !settimezone re-anchors the pending timer slot", async () => {
    const scheduler = kiaraBot.timedMessagesScheduler;
    const timers = createFakeTimers(Date.UTC(2026, 0, 1, 0, 0, 0));
    const originalTiming = {
        now: scheduler.now,
        wallNowMs: scheduler.wallNowMs,
        setTimeoutFn: scheduler.setTimeoutFn,
        clearTimeoutFn: scheduler.clearTimeoutFn,
        random: scheduler.random
    };
    const originalInfo = console.info;
    const replies = [];
    const infos = [];
    const sent = [];
    fs.writeFileSync(COMMAND_FILE, JSON.stringify([
        { Index: "1", Tag: "links", Response: "Links here", Timer: "No" }
    ], null, 2));

    // The handler writes the zone to the streak file; keep the next test independent.
    const previousZone = getStreamerTimezone();

    const broadcasterMessage = (text) => ({
        chatter_user_id: "broadcaster",
        chatter_user_name: "broadcaster",
        chatter_user_login: "broadcaster",
        message: { text },
        badges: [{ set_id: "broadcaster", id: "1" }]
    });

    setStreamerTimezone("UTC");
    kiaraBot.setStreamLive(true);
    kiaraBot.setPostMessageOverride((userId, message) => {
        sent.push(message);
        return Promise.resolve({ ok: true, data: {} });
    });
    console.info = (message) => infos.push(String(message));
    try {
        scheduler.now = () => timers.clock.value;
        scheduler.wallNowMs = timers.wallNowMs;
        scheduler.setTimeoutFn = timers.setTimeoutFn;
        scheduler.clearTimeoutFn = timers.clearTimeoutFn;
        scheduler.random = () => 0;
        await scheduler.start([]);

        await kiaraBot.handleChatMessage(broadcasterMessage("!timeradd links 60"), undefined, {
            notify: (message) => replies.push(message)
        });
        timers.advance(60 * MINUTE_MS);
        await waitFor(() => sent.includes("Links here"), "the first timer post");
        assert.deepEqual(sent, ["Links here"]);

        await kiaraBot.handleChatMessage(broadcasterMessage("!settimezone Asia/Tokyo"), undefined, {
            notify: (message) => replies.push(message)
        });
        assert.equal(getStreamerTimezone(), "Asia/Tokyo");
        assert.equal(infos.some((info) => info.includes("Re-anchored 1 pending timer slot")), true);

        const linksPosts = () => sent.filter((message) => message === "Links here");
        timers.advance(59 * MINUTE_MS);
        await waitForStable(() => linksPosts().length, "the post count to settle");
        assert.equal(linksPosts().length, 1, "the old UTC slot must not fire");
        timers.advance(MINUTE_MS);
        await waitFor(() => linksPosts().length === 2, "the re-anchored post");
        assert.equal(linksPosts().length, 2);

        const local = DateTime.fromMillis(timers.wallNowMs(), { zone: "Asia/Tokyo" });
        assert.equal(local.toFormat("HH:mm"), "11:00", "the slot keeps its local hour in the new zone");
    } finally {
        scheduler.now = originalTiming.now;
        scheduler.wallNowMs = originalTiming.wallNowMs;
        scheduler.setTimeoutFn = originalTiming.setTimeoutFn;
        scheduler.clearTimeoutFn = originalTiming.clearTimeoutFn;
        scheduler.random = originalTiming.random;
        console.info = originalInfo;
        kiaraBot.setPostMessageOverride(null);
        kiaraBot.setStreamLive(false);
        setStreamerTimezone(previousZone);
    }
});

test("timer commands match a stored tag that keeps capitals", async () => {
    fs.writeFileSync(COMMAND_FILE, JSON.stringify([
        { Index: "1", Tag: "Links", Response: "Links here", Timer: "No" }
    ], null, 2));
    const replies = [];
    const context = { channel: "broadcaster", ismod: true, notify: (message) => replies.push(message) };

    await kiaraBot.handleTimerCommand("!timeradd", ["!timeradd", "links", "15"], context);
    assert.equal(replies.at(-1), "@broadcaster !links: every 15 min.");
    assert.deepEqual(kiaraBot.timedMessagesScheduler.list(), [{ tag: "Links", intervalMinutes: 15 }]);

    await kiaraBot.handleTimerCommand("!timerlist", ["!timerlist"], context);
    assert.equal(replies.at(-1), "@broadcaster timers: !Links (15 min)");

    await kiaraBot.handleTimerCommand("!timerremove", ["!timerremove", "LINKS"], context);
    assert.equal(replies.at(-1), "@broadcaster !links off. Built-in rotation is active.");
    assert.deepEqual(kiaraBot.timedMessagesScheduler.list(), []);
});

test("formatTimerList truncates near the chat budget", () => {
    const entries = [];
    for (let index = 0; index < 40; index += 1) {
        entries.push({ tag: `command-tag-${index}`, intervalMinutes: 10 });
    }

    const line = formatTimerList(entries, 400);
    assert.equal(line.length <= 400, true);
    assert.equal(line.startsWith("!command-tag-0 (10 min), "), true, "the list starts with the first tag");
    const overflow = Number(line.match(/\+(\d+) more$/)[1]);
    const rendered = line.split(", ").slice(0, -1);
    assert.deepEqual(
        rendered,
        entries.slice(0, rendered.length).map((entry) => `!${entry.tag} (${entry.intervalMinutes} min)`),
        "the rendered tags keep their order and labels"
    );
    assert.equal(rendered.length + overflow, entries.length, "the counts add up to every tag");

    const narrow = formatTimerList(entries, 20);
    assert.equal(narrow, "!command-t, +39 more", "a tight budget keeps the marker inside the limit");

    assert.equal(formatTimerList([], 400), "");
});

test("the event-mode allowlist still blocks timer commands", async () => {
    const { shouldProcessChatCommand } = await import("../../EventModeHelper.js");

    for (const command of ["!timeradd", "!timerremove", "!timerlist"]) {
        assert.equal(shouldProcessChatCommand(command, true), false);
        assert.equal(shouldProcessChatCommand(command, false), true);
    }
});

test("performGracefulExit stops the timed message scheduler and restores the shared one", async () => {
    const originalScheduler = kiaraBot.timedMessagesScheduler;
    const { scheduler, timers } = createScheduler();
    try {
        kiaraBot.setTimedMessagesScheduler(scheduler);
        await scheduler.start([timedRecord("one", 10)]);
        assert.equal(timers.pending() > 0, true);

        await kiaraBot.performGracefulExit({ exitProcess: false });
        assert.equal(timers.pending(), 0);
    } finally {
        kiaraBot.setTimedMessagesScheduler(originalScheduler);
        assert.equal(kiaraBot.timedMessagesScheduler, originalScheduler, "the shared scheduler is restored");
    }
});

test("timer commands reject unauthorized callers silently", async () => {
    const replies = [];

    for (const command of ["!timeradd", "!timerremove", "!timerlist"]) {
        await kiaraBot.handleTimerCommand(command, [command], {
            channel: "viewer",
            ismod: false,
            notify: (message) => replies.push(message)
        });
    }

    assert.deepEqual(replies, []);
});

test("timer commands manage the command file", async () => {
    fs.writeFileSync(COMMAND_FILE, JSON.stringify([
        { Index: "1", Tag: "links", Response: "Links here", Timer: "No", Command_Count: "1" }
    ], null, 2));
    await kiaraBot.timedMessagesScheduler.start([]);

    const replies = [];
    const notify = (message) => replies.push(message);
    const context = { channel: "moderator", ismod: true, notify };

    await kiaraBot.handleTimerCommand("!timeradd", ["!timeradd", "!Links", "15"], context);
    let records = JSON.parse(fs.readFileSync(COMMAND_FILE, "utf8"));
    assert.equal(records[0].Timer, "Yes");
    assert.equal(records[0].IntervalMinutes, 15);
    assert.equal(replies.at(-1), "@moderator !links: every 15 min.");

    await kiaraBot.handleTimerCommand("!timerlist", ["!timerlist"], context);
    assert.equal(replies.at(-1), "@moderator timers: !links (15 min)");

    await kiaraBot.handleTimerCommand("!timerremove", ["!timerremove", "links"], context);
    records = JSON.parse(fs.readFileSync(COMMAND_FILE, "utf8"));
    assert.equal(records[0].Timer, "No");
    assert.equal("IntervalMinutes" in records[0], false);
    assert.equal(replies.at(-1), "@moderator !links off. Built-in rotation is active.");
});

test("!timerlist lists only the records the scheduler would arm", async () => {
    fs.writeFileSync(COMMAND_FILE, JSON.stringify([
        { Index: "1", Tag: "live", Response: "Links here", Timer: "Yes", IntervalMinutes: 10 },
        { Index: "2", Tag: "blank", Response: "   ", Timer: "Yes", IntervalMinutes: 10 },
        { Index: "3", Tag: "untimed", Response: "Plain", Timer: "No" },
        { Index: "4", Tag: "wide", Response: "Wide", Timer: "Yes", IntervalMinutes: MAX_INTERVAL_MINUTES + 1 },
        { Index: "5", Tag: "live", Response: "Duplicate", Timer: "Yes", IntervalMinutes: 20 },
        { Index: "6", Response: "No tag", Timer: "Yes", IntervalMinutes: 10 }
    ], null, 2));

    const replies = [];
    await kiaraBot.handleTimerCommand("!timerlist", ["!timerlist"], {
        channel: "broadcaster",
        ismod: true,
        notify: (message) => replies.push(message)
    });

    assert.deepEqual(replies, ["@broadcaster timers: !live (10 min)"]);
});

test("timer command errors are specific and do not write", async () => {
    const originalRecords = [
        { Index: "1", Tag: "plain", Response: "Plain", Timer: "No" },
        { Index: "2", Tag: "silent", Response: "  ", Timer: "No" }
    ];
    fs.writeFileSync(COMMAND_FILE, JSON.stringify(originalRecords, null, 2));

    const replies = [];
    const context = { channel: "broadcaster", ismod: true, notify: (message) => replies.push(message) };

    await kiaraBot.handleTimerCommand("!timeradd", ["!timeradd"], context);
    assert.equal(replies.at(-1), `@broadcaster usage: !timeradd <tag> <${MIN_INTERVAL_MINUTES}-${MAX_INTERVAL_MINUTES}>`);

    await kiaraBot.handleTimerCommand("!timeradd", ["!timeradd", "missing", "10"], context);
    assert.equal(replies.at(-1), "@broadcaster unknown tag !missing.");

    await kiaraBot.handleTimerCommand("!timeradd", ["!timeradd", "silent", "10"], context);
    assert.equal(replies.at(-1), "@broadcaster !silent has no response.");

    await kiaraBot.handleTimerCommand("!timeradd", ["!timeradd", "plain", "0"], context);
    assert.equal(replies.at(-1), `@broadcaster interval ${MIN_INTERVAL_MINUTES}-${MAX_INTERVAL_MINUTES}.`);

    await kiaraBot.handleTimerCommand("!timerremove", ["!timerremove", "plain"], context);
    assert.equal(replies.at(-1), "@broadcaster !plain not timed.");

    const records = JSON.parse(fs.readFileSync(COMMAND_FILE, "utf8"));
    assert.deepEqual(records, originalRecords);
});

test("timer commands report an unreadable command list and leave it alone", async () => {
    const replies = [];
    const context = { channel: "broadcaster", ismod: true, notify: (message) => replies.push(message) };
    const originalError = console.error;
    console.error = () => {};
    try {
        fs.writeFileSync(COMMAND_FILE, "{invalid", "utf8");
        const commands = [
            ["!timeradd", ["!timeradd", "links", "10"]],
            ["!timerremove", ["!timerremove", "links"]],
            ["!timerlist", ["!timerlist"]]
        ];
        for (const [command, args] of commands) {
            await kiaraBot.handleTimerCommand(command, args, context);
            assert.equal(replies.at(-1), "@broadcaster timer update failed, check the bot logs.", command);
            assert.equal(fs.readFileSync(COMMAND_FILE, "utf8"), "{invalid", `${command} must not write`);
        }

        fs.rmSync(COMMAND_FILE, { force: true });
        await kiaraBot.handleTimerCommand("!timeradd", ["!timeradd", "links", "10"], context);
        assert.equal(replies.at(-1), "@broadcaster timer update failed, check the bot logs.");
        assert.equal(fs.existsSync(COMMAND_FILE), false, "a missing list must not be created");
    } finally {
        console.error = originalError;
    }
});

test("concurrent timer writes through the shared lock keep both records", async () => {
    fs.writeFileSync(COMMAND_FILE, JSON.stringify([
        { Index: "1", Tag: "one", Response: "One", Timer: "No" },
        { Index: "2", Tag: "two", Response: "Two", Timer: "No" }
    ], null, 2));

    const context = { channel: "broadcaster", ismod: true, notify: () => {} };

    await Promise.all([
        kiaraBot.handleTimerCommand("!timeradd", ["!timeradd", "one", "5"], context),
        kiaraBot.handleTimerCommand("!timeradd", ["!timeradd", "two", "6"], context)
    ]);

    const records = JSON.parse(fs.readFileSync(COMMAND_FILE, "utf8"));
    assert.equal(records[0].IntervalMinutes, 5);
    assert.equal(records[1].IntervalMinutes, 6);
});

test("timer commands reply disabled when the kill switch is off", async () => {
    const replies = [];
    const previous = process.env.TIMED_MESSAGES_ENABLED;
    process.env.TIMED_MESSAGES_ENABLED = "false";

    try {
        await kiaraBot.handleTimerCommand("!timerlist", ["!timerlist"], {
            channel: "moderator",
            ismod: true,
            notify: (message) => replies.push(message)
        });
        assert.equal(replies.at(-1), "@moderator timers are disabled.");
    } finally {
        if (previous === undefined) {
            delete process.env.TIMED_MESSAGES_ENABLED;
        } else {
            process.env.TIMED_MESSAGES_ENABLED = previous;
        }
    }
});
