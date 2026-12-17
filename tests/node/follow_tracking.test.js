import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, afterEach } from "node:test";

import axios from "axios";
import TES from "tesjs";

const BROADCASTER_ID = "synthetic-broadcaster-id";
const TEMP_DIRECTORY = fs.mkdtempSync(path.join(os.tmpdir(), "follow-tracking-"));
process.env.NODE_ENV = "test";
process.env.BROADCASTER_ID = BROADCASTER_ID;
process.env.AUTO_START_AUTH_LISTENER = "false";
process.env.EVENT_MODE_PATH = path.join(TEMP_DIRECTORY, "eventMode.json");

const {
    FOLLOWER_REQUEST_TIMEOUT_MS,
    FollowerHelper,
    hasFollowerScope,
    mergeFollowerList
} = await import("../../FollowerHelper.js");
const { default: IncentiveHelper } = await import("../../IncentiveHelper.js");
const { writeJsonFileAtomicSync } = await import("../../fileUtils.js");
const { TOKEN_VALIDATION_TIMEOUT_MS } = await import("../../pipelineUtils.js");
const kiaraBot = await import("../../Kiara_bot.js");

const BROADCASTER_TOKEN = "synthetic-broadcaster-token";
const BROADCASTER_AUTHORIZATION = `Bearer ${BROADCASTER_TOKEN}`;
const originalGet = axios.get;
const NOW = "2026-12-16T12:00:00.000Z";
let storeCount = 0;

after(() => {
    kiaraBot.closeAuthListener();
    fs.rmSync(TEMP_DIRECTORY, { recursive: true, force: true });
});

afterEach(() => {
    axios.get = originalGet;
});

/** Build the stored file contents around a map of follow times. */
const store = (followers, lastSyncAt = null) => ({ lastSyncAt, followers });
const readJson = (filePath) => JSON.parse(fs.readFileSync(filePath, "utf8"));

/** Build a helper on its own file with recorded logs and retry delays. */
function createHarness({ stored, lastSyncAt, fetchPage, replaceFile, writeFile } = {}) {
    storeCount += 1;
    const filePath = path.join(TEMP_DIRECTORY, `followers-${storeCount}.json`);
    if (stored !== undefined) {
        fs.writeFileSync(filePath, typeof stored === "string" ? stored : JSON.stringify(store(stored, lastSyncAt)));
    }
    const logs = [];
    const record = (...parts) => logs.push(parts.join(" "));
    const helper = new FollowerHelper(filePath, {
        fetchPage,
        replaceFile,
        writeFile,
        retryBaseDelayMs: 0,
        utcNow: () => NOW,
        logger: { info: record, warn: record, error: record }
    });
    helper.load();
    return { helper, filePath, logs, read: () => readJson(filePath).followers };
}

const flushPromises = () => new Promise((resolve) => setImmediate(resolve));

/** Give each account its own token, so a request with the wrong one is visible. */
function mockTokens(t) {
    const tokens = new Map([
        ["twitchBroadcaster.access_token", BROADCASTER_TOKEN],
        ["twitchBot.access_token", "synthetic-bot-token"]
    ]);
    t.mock.method(kiaraBot.authPipeline.authData, "read", (field) => tokens.get(field));
}

const follower = (userId, followedAt) => ({ user_id: userId, user_name: "Private Name", followed_at: followedAt });
const page = (followers, total, cursor) => ({ data: followers, total, pagination: cursor ? { cursor } : {} });

test("a live follow stores only the user ID and follow time to the millisecond", () => {
    const { helper, filePath } = createHarness();
    helper.recordFollow("1", "2026-12-16T12:00:00.123456789Z");
    helper.recordFollow("2", "2026-12-16T07:00:00-05:00");
    helper.recordFollow("3", "2026-12-15T23:30:00-05:00");
    assert.deepEqual(readJson(filePath), store({
        1: "2026-12-16T12:00:00.123Z",
        2: "2026-12-16T12:00:00.000Z",
        3: "2026-12-16T04:30:00.000Z"
    }));
});

test("a repeat follow replaces the stored time", () => {
    const { helper, read } = createHarness({ stored: { 1: "2020-01-01T00:00:00.000Z" } });
    helper.recordFollow("1", "2026-12-16T12:00:00Z");
    assert.deepEqual(read(), { 1: "2026-12-16T12:00:00.000Z" });
});

test("an unusable live follow is logged without changing the file", () => {
    const { helper, logs, read } = createHarness({ stored: { 1: "2020-01-01T00:00:00.000Z" } });
    helper.recordFollow("", "2026-12-16T12:00:00Z");
    helper.recordFollow("2", "not-a-date");
    helper.recordFollow("3", undefined);
    assert.equal(logs.filter((line) => line.includes("Could not record a follow")).length, 3);
    assert.deepEqual(read(), { 1: "2020-01-01T00:00:00.000Z" });
});

test("a failed live write is logged and does not throw", () => {
    const { helper, logs } = createHarness({ writeFile: () => { throw new Error("disk full"); } });
    helper.recordFollow("1", "2026-12-16T12:00:00Z");
    assert.equal(logs.filter((line) => line.includes("disk full")).length, 1);
});

test("the sync reads every page, corrects dates, and deletes unfollowers", async () => {
    const cursors = [];
    const { helper, logs, read } = createHarness({
        stored: { 1: "2020-01-01T00:00:00.000Z", 9: "2020-01-01T00:00:00.000Z" },
        fetchPage: async (cursor) => {
            cursors.push(cursor);
            return cursor
                ? page([follower("2", "2022-01-01T00:00:00Z")], 2)
                : page([follower("1", "2021-01-01T00:00:00Z")], 2, "next");
        }
    });
    assert.equal(await helper.sync(), true);
    assert.deepEqual(cursors, [undefined, "next"]);
    assert.equal(logs.includes("[Followers] Sync stored 2 followers and deleted 1."), true);
    assert.deepEqual(read(), { 1: "2021-01-01T00:00:00.000Z", 2: "2022-01-01T00:00:00.000Z" });
});

test("a count mismatch adds records but deletes none", async () => {
    const { helper, logs, read } = createHarness({
        stored: { 9: "2020-01-01T00:00:00.000Z" },
        fetchPage: async () => page([follower("1", "2021-01-01T00:00:00Z")], 3)
    });
    assert.equal(await helper.sync(), true);
    assert.deepEqual(read(), { 1: "2021-01-01T00:00:00.000Z", 9: "2020-01-01T00:00:00.000Z" });
    assert.equal(logs.some((line) => line.includes("kept the total between pages. No records were deleted.")), true);
});

test("an empty list with a nonzero total never wipes the store", async () => {
    const stored = { 9: "2020-01-01T00:00:00.000Z" };
    const { helper, read } = createHarness({ stored, fetchPage: async () => page([], 50) });
    await helper.sync();
    assert.deepEqual(read(), stored);
});

test("a follow that arrives during the sync survives with its live time", async () => {
    const harness = createHarness({
        stored: { 1: "2020-01-01T00:00:00.000Z" },
        fetchPage: async () => {
            harness.helper.recordFollow("1", "2026-12-16T12:00:00Z");
            harness.helper.recordFollow("2", "2026-12-16T12:00:01Z");
            return page([follower("3", "2021-01-01T00:00:00Z")], 1);
        }
    });
    await harness.helper.sync();
    assert.deepEqual(harness.read(), {
        1: "2026-12-16T12:00:00.000Z",
        2: "2026-12-16T12:00:01.000Z",
        3: "2021-01-01T00:00:00.000Z"
    });
});

test("a follow recorded between load and sync survives a list that predates it", async () => {
    const { helper, read } = createHarness({
        fetchPage: async () => page([follower("1", "2021-01-01T00:00:00Z")], 1)
    });
    helper.recordFollow("2", "2026-12-16T12:00:00Z");
    await helper.sync();
    assert.deepEqual(read(), { 1: "2021-01-01T00:00:00.000Z", 2: "2026-12-16T12:00:00.000Z" });
});

test("a later sync can delete a follower recorded live before an earlier one", async () => {
    const { helper, read } = createHarness({
        fetchPage: async () => page([follower("1", "2021-01-01T00:00:00Z")], 1)
    });
    helper.recordFollow("2", "2026-12-16T12:00:00Z");
    await helper.sync();
    await helper.sync();
    assert.deepEqual(read(), { 1: "2021-01-01T00:00:00.000Z" });
});

test("a failed write during the sync leaves the file and memory unchanged", async () => {
    let failWrites = true;
    const { helper, logs, read } = createHarness({
        stored: { 9: "2020-01-01T00:00:00.000Z" },
        fetchPage: async () => page([follower("1", "2021-01-01T00:00:00Z")], 1),
        writeFile: (...writeArguments) => {
            if (failWrites) {
                throw new Error("disk full");
            }
            writeJsonFileAtomicSync(...writeArguments);
        }
    });
    assert.equal(await helper.sync(), false);
    assert.equal(logs.some((line) => line.includes("Sync failed") && line.includes("disk full")), true);
    assert.deepEqual(read(), { 9: "2020-01-01T00:00:00.000Z" });

    failWrites = false;
    helper.recordFollow("2", "2026-12-16T12:00:00Z");
    assert.deepEqual(read(), { 2: "2026-12-16T12:00:00.000Z", 9: "2020-01-01T00:00:00.000Z" });
});

test("sync retries wait exactly 1, 2, and 4 seconds", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.mock.method(Math, "random", () => 0);
    let attempts = 0;
    const helper = new FollowerHelper(path.join(TEMP_DIRECTORY, "cadence.json"), {
        fetchPage: async () => {
            attempts += 1;
            throw new Error("network down");
        },
        logger: { info() {}, warn() {}, error() {} }
    });
    helper.load();
    const syncResult = helper.sync();
    for (const [i, delayMs] of [1000, 2000, 4000].entries()) {
        await flushPromises();
        t.mock.timers.tick(delayMs - 1);
        await flushPromises();
        assert.equal(attempts, i + 1, `no retry before ${delayMs}ms`);
        t.mock.timers.tick(1);
        await flushPromises();
        assert.equal(attempts, i + 2, `retry at ${delayMs}ms`);
    }
    assert.equal(await syncResult, false);
});

test("a failing sync retries three times and keeps the stored records", async () => {
    const stored = { 9: "2020-01-01T00:00:00.000Z" };
    const failures = [
        async () => { throw Object.assign(new Error("denied"), { response: { status: 401 } }); },
        async () => undefined,
        async () => ({ data: [], pagination: {} }),
        async () => page([{ user_id: "1" }], 1),
        async () => page([follower("1", "2021-01-01T00:00:00Z")], 5, "same-cursor")
    ];
    for (const failure of failures) {
        let attempts = 0;
        const { helper, logs, read } = createHarness({
            stored,
            fetchPage: async (cursor) => {
                attempts += cursor ? 0 : 1;
                return failure();
            }
        });
        assert.equal(await helper.sync(), false);
        assert.equal(attempts, 4);
        assert.deepEqual(read(), stored);
        assert.equal(logs.some((line) => line.includes("Sync failed")), true);
    }
});

test("a sync recovers when a retry succeeds", async () => {
    let attempts = 0;
    const { helper, read } = createHarness({
        fetchPage: async () => {
            attempts += 1;
            if (attempts < 3) {
                throw new Error("network down");
            }
            return page([follower("1", "2021-01-01T00:00:00Z")], 1);
        }
    });
    assert.equal(await helper.sync(), true);
    assert.deepEqual(read(), { 1: "2021-01-01T00:00:00.000Z" });
});

test("a full sync records its time, exposes it, and logs its age at the next load", async () => {
    const { helper, filePath, logs } = createHarness({
        fetchPage: async () => page([follower("1", "2021-01-01T00:00:00Z")], 1)
    });
    assert.equal(helper.lastSyncAt, null);
    assert.equal(logs.some((line) => line.includes("No full sync has been recorded")), true);

    await helper.sync();
    assert.equal(helper.lastSyncAt, NOW);
    assert.deepEqual(readJson(filePath), store({ 1: "2021-01-01T00:00:00.000Z" }, NOW));

    const { helper: reloaded, logs: reloadLogs } = createHarness({
        stored: {},
        lastSyncAt: "2026-12-14T12:00:00.000Z"
    });
    assert.equal(reloaded.lastSyncAt, "2026-12-14T12:00:00.000Z");
    assert.equal(reloadLogs.some((line) => line.includes("2026-12-14T12:00:00.000Z (2 days ago)")), true);
});

test("live follows, partial syncs, and failed syncs keep the previous sync time", async () => {
    const lastSyncAt = "2026-12-01T00:00:00.000Z";
    const responses = [
        async () => page([follower("1", "2021-01-01T00:00:00Z")], 5),
        async () => { throw new Error("network down"); }
    ];
    for (const fetchPage of responses) {
        const { helper, filePath } = createHarness({ stored: {}, lastSyncAt, fetchPage });
        helper.recordFollow("2", "2026-12-16T12:00:00Z");
        await helper.sync();
        assert.equal(helper.lastSyncAt, lastSyncAt);
        assert.equal(readJson(filePath).lastSyncAt, lastSyncAt);
    }
});

test("a flat file loads without a sync time and converts at the next write", () => {
    const flat = '{"1":"2020-01-01T00:00:00Z"}';
    const { helper, filePath } = createHarness({ stored: flat });
    assert.equal(helper.lastSyncAt, null);
    assert.equal(fs.readFileSync(filePath, "utf8"), flat);
    helper.recordFollow("2", "2026-12-16T12:00:00Z");
    assert.deepEqual(readJson(filePath), store({
        1: "2020-01-01T00:00:00.000Z",
        2: "2026-12-16T12:00:00.000Z"
    }));
});

test("the sync keeps stored milliseconds only when the list shows the same second", async () => {
    const { helper, read } = createHarness({
        stored: { 1: "2021-01-01T00:00:00.123Z", 2: "2021-01-01T00:00:00.123Z" },
        fetchPage: async () => page([
            follower("1", "2021-01-01T00:00:00Z"),
            follower("2", "2021-01-01T00:00:01Z")
        ], 2)
    });
    await helper.sync();
    assert.deepEqual(read(), { 1: "2021-01-01T00:00:00.123Z", 2: "2021-01-01T00:00:01.000Z" });
});

test("leap seconds are clamped in live follows, Twitch pages, and stored files", async () => {
    const clamped = "2016-12-31T23:59:59.999Z";
    const { helper, read } = createHarness({
        stored: '{"1":"2016-12-31T23:59:60Z"}',
        fetchPage: async () => page(["1", "2", "3", "4"].map((id) => follower(id, "2016-12-31T23:59:60Z")), 4)
    });
    helper.recordFollow("2", "2016-12-31T23:59:60.5Z");
    helper.recordFollow("3", "2016-12-31T18:59:60-05:00");
    assert.deepEqual(read(), { 1: clamped, 2: clamped, 3: clamped });
    assert.equal(await helper.sync(), true);
    assert.deepEqual(read(), { 1: clamped, 2: clamped, 3: clamped, 4: clamped });
});

test("leap seconds accept padding and lowercase letters like other times", () => {
    const clamped = "2016-12-31T23:59:59.999Z";
    const { helper, read } = createHarness({ stored: '{"1":" 2016-12-31T23:59:60Z "}' });
    helper.recordFollow("2", " 2016-12-31T23:59:60Z ");
    helper.recordFollow("3", "2016-12-31T23:59:60z");
    helper.recordFollow("4", "2016-12-31t23:59:60Z");
    assert.deepEqual(read(), { 1: clamped, 2: clamped, 3: clamped, 4: clamped });
});

test("a future sync time is reported as a clock problem and replaced by a full sync", async () => {
    const futureSyncAt = "2026-12-22T12:00:00.000Z";
    const { helper, filePath, logs } = createHarness({
        stored: {},
        lastSyncAt: futureSyncAt,
        fetchPage: async () => page([follower("1", "2021-01-01T00:00:00Z")], 1)
    });
    assert.equal(logs.some((line) => line.includes(`${futureSyncAt} (in the future; check the host clock)`)), true);
    assert.equal(await helper.sync(), true);
    assert.equal(helper.lastSyncAt, NOW);
    assert.deepEqual(readJson(filePath), store({ 1: "2021-01-01T00:00:00.000Z" }, NOW));
});

test("a full sync advances an earlier sync time", async () => {
    const { helper } = createHarness({
        stored: {},
        lastSyncAt: "2026-12-01T00:00:00.000Z",
        fetchPage: async () => page([follower("1", "2021-01-01T00:00:00Z")], 1)
    });
    await helper.sync();
    assert.equal(helper.lastSyncAt, NOW);
});

test("an empty list with a zero total clears the store and records the sync time", async () => {
    const { helper, filePath } = createHarness({
        stored: { 9: "2020-01-01T00:00:00.000Z" },
        fetchPage: async () => page([], 0)
    });
    assert.equal(await helper.sync(), true);
    assert.deepEqual(readJson(filePath), store({}, NOW));
});

test("a :60 time outside a real leap second is rejected", () => {
    const { helper, filePath, logs } = createHarness();
    const errorsBefore = logs.length;
    helper.recordFollow("1", "2026-12-16T12:30:60Z");
    helper.recordFollow("2", "2016-12-31T23:59:60-05:00");
    assert.equal(logs.length - errorsBefore, 2);
    assert.equal(fs.existsSync(filePath), false);
});

test("a total that changes between pages retries, then saves without deleting", async () => {
    let walks = 0;
    const { helper, filePath, logs } = createHarness({
        stored: { 9: "2020-01-01T00:00:00.000Z" },
        // The last total equals the number received, so only the change reveals the shift.
        fetchPage: async (cursor) => {
            walks += cursor ? 0 : 1;
            return cursor
                ? page([follower("2", "2022-01-01T00:00:00Z")], 2)
                : page([follower("1", "2021-01-01T00:00:00Z")], 3, "next");
        }
    });
    assert.equal(await helper.sync(), true);
    assert.equal(walks, 4);
    assert.deepEqual(readJson(filePath), store({
        1: "2021-01-01T00:00:00.000Z",
        2: "2022-01-01T00:00:00.000Z",
        9: "2020-01-01T00:00:00.000Z"
    }));
    assert.equal(logs.some((line) => line.includes("changed the total between pages. No records were deleted.")), true);
});

test("a total that settles on a retry allows deletions", async () => {
    let walks = 0;
    const { helper, filePath } = createHarness({
        stored: { 9: "2020-01-01T00:00:00.000Z" },
        fetchPage: async (cursor) => {
            walks += cursor ? 0 : 1;
            return cursor
                ? page([follower("2", "2022-01-01T00:00:00Z")], 2)
                : page([follower("1", "2021-01-01T00:00:00Z")], walks === 1 ? 3 : 2, "next");
        }
    });
    await helper.sync();
    assert.equal(walks, 2);
    assert.deepEqual(readJson(filePath), store({
        1: "2021-01-01T00:00:00.000Z",
        2: "2022-01-01T00:00:00.000Z"
    }, NOW));
});

test("an unreadable file is set aside and replaced", () => {
    const unreadable = [
        "{invalid",
        "[]",
        "null",
        '{"1":5}',
        '{"1":"not-a-date"}',
        '{"1":"2026-12-16T12:30:60Z"}',
        '{"lastSyncAt":null,"followers":[]}',
        '{"lastSyncAt":null,"followers":null}',
        '{"lastSyncAt":"not-a-date","followers":{}}',
        '{"followers":{}}'
    ];
    for (const stored of unreadable) {
        const { filePath } = createHarness({ stored });
        assert.deepEqual(readJson(filePath), store({}));
        const prefix = `${path.basename(filePath)}.corrupted.`;
        const asideName = fs.readdirSync(TEMP_DIRECTORY).find((name) => name.startsWith(prefix));
        assert.equal(fs.readFileSync(path.join(TEMP_DIRECTORY, asideName), "utf8"), stored);
    }
});

test("a file that cannot be set aside is never overwritten", async () => {
    const { helper, filePath } = createHarness({
        stored: "{invalid",
        replaceFile: () => { throw new Error("rename failed"); },
        fetchPage: async () => page([follower("1", "2021-01-01T00:00:00Z")], 1)
    });
    helper.recordFollow("1", "2026-12-16T12:00:00Z");
    assert.equal(await helper.sync(), false);
    assert.equal(fs.readFileSync(filePath, "utf8"), "{invalid");
});

test("mergeFollowerList applies a confirmed list without changing its inputs", () => {
    const stored = new Map([
        ["1", "2021-01-01T00:00:00.123Z"],
        ["2", "2020-01-01T00:00:00.000Z"],
        ["3", "2026-12-16T12:00:00.000Z"],
        ["9", "2020-01-01T00:00:00.000Z"]
    ]);
    const fetched = new Map([
        ["1", "2021-01-01T00:00:00.000Z"],
        ["2", "2022-01-01T00:00:00.000Z"],
        ["4", "2023-01-01T00:00:00.000Z"]
    ]);
    const before = [[...stored], [...fetched]];
    const result = mergeFollowerList({ stored, fetched, total: 3, isSettled: true, liveUserIds: new Set(["3"]) });
    assert.deepEqual(Object.fromEntries(result.followers), {
        1: "2021-01-01T00:00:00.123Z",
        2: "2022-01-01T00:00:00.000Z",
        3: "2026-12-16T12:00:00.000Z",
        4: "2023-01-01T00:00:00.000Z"
    });
    assert.equal(result.isConfirmed, true);
    assert.equal(result.deletedCount, 1);
    assert.deepEqual([[...stored], [...fetched]], before);
});

test("mergeFollowerList deletes nothing without one steady, matching total", () => {
    const stored = new Map([["9", "2020-01-01T00:00:00.000Z"]]);
    const fetched = new Map([["1", "2021-01-01T00:00:00.000Z"]]);
    for (const [total, isSettled] of [[2, true], [1, false], [2, false]]) {
        const result = mergeFollowerList({ stored, fetched, total, isSettled, liveUserIds: new Set() });
        assert.deepEqual([...result.followers.keys()].sort(), ["1", "9"]);
        assert.equal(result.isConfirmed, false);
        assert.equal(result.deletedCount, 0);
    }
});

test("hasFollowerScope reads the validated scope list", () => {
    assert.equal(hasFollowerScope({ scopes: ["bits:read", "moderator:read:followers"] }), true);
    assert.equal(hasFollowerScope({ scopes: ["bits:read"] }), false);
    assert.equal(hasFollowerScope({ scopes: null }), false);
    assert.equal(hasFollowerScope(undefined), false);
});

test("the bot stores followers in the documented, Git-ignored location", () => {
    assert.equal(kiaraBot.followerHelper.filePath, "./data/followers.json");
});

test("the bot sync requests follower pages through the broadcaster token", async (t) => {
    mockTokens(t);
    const { followerHelper, authPipeline } = kiaraBot;
    const originalPath = followerHelper.filePath;
    const previousReady = authPipeline.broadcasterAuthReady;
    const requests = [];
    followerHelper.filePath = path.join(TEMP_DIRECTORY, "bot-followers.json");
    followerHelper.load();
    authPipeline.broadcasterAuthReady = true;
    axios.get = async (url, config) => {
        const requestUrl = new URL(url);
        requests.push({ requestUrl, config });
        return {
            data: requestUrl.searchParams.has("after")
                ? page([follower("2", "2022-01-01T00:00:00Z")], 2)
                : page([follower("1", "2021-01-01T00:00:00Z")], 2, "next")
        };
    };
    try {
        assert.equal(await followerHelper.sync(), true);
        assert.equal(requests.length, 2);
        const [{ requestUrl, config }, second] = requests;
        assert.equal(requestUrl.pathname.endsWith("/channels/followers"), true);
        assert.equal(requestUrl.searchParams.get("broadcaster_id"), BROADCASTER_ID);
        assert.equal(requestUrl.searchParams.get("first"), "100");
        assert.equal(requestUrl.searchParams.has("after"), false);
        assert.equal(second.requestUrl.searchParams.get("after"), "next");
        for (const request of requests) {
            assert.equal(request.config.headers.Authorization, BROADCASTER_AUTHORIZATION);
        }
        assert.equal(config.timeout, FOLLOWER_REQUEST_TIMEOUT_MS);
        assert.equal(FOLLOWER_REQUEST_TIMEOUT_MS, 10000);
        assert.deepEqual(readJson(followerHelper.filePath).followers, {
            1: "2021-01-01T00:00:00.000Z",
            2: "2022-01-01T00:00:00.000Z"
        });
    } finally {
        followerHelper.filePath = originalPath;
        authPipeline.broadcasterAuthReady = previousReady;
    }
});

test("the startup check warns when the follower permission is missing or unknown", (t) => {
    const warnings = [];
    t.mock.method(console, "warn", (...parts) => warnings.push(parts.join(" ")));
    kiaraBot.checkFollowerScope({ scopes: ["moderator:read:followers"] });
    assert.equal(warnings.length, 0);

    kiaraBot.checkFollowerScope({ scopes: ["bits:read"] });
    assert.match(warnings[0], /lacks moderator:read:followers/);

    kiaraBot.checkFollowerScope(null);
    assert.match(warnings[1], /Could not check/);
    assert.equal(warnings.length, 2);
});

test("startup loads the store, checks the permission, and syncs once", async (t) => {
    const { authPipeline, followerHelper, startBot, tesManager } = kiaraBot;
    const originalPath = followerHelper.filePath;
    const previousReady = [authPipeline.broadcasterAuthReady, authPipeline.botAuthReady];
    const warnings = [];
    const validationConfigs = [];
    let followerRequests = 0;
    mockTokens(t);
    t.mock.method(authPipeline.authData, "loadData", () => {});
    t.mock.method(IncentiveHelper.prototype, "loadData", () => {});
    t.mock.method(tesManager, "start", () => {});
    t.mock.method(console, "warn", (...parts) => warnings.push(parts.join(" ")));
    t.mock.method(console, "info", () => {});
    axios.get = async (url, config) => {
        const { pathname } = new URL(url);
        if (pathname.endsWith("/validate")) {
            validationConfigs.push(config);
            const isBroadcaster = config.headers.Authorization === BROADCASTER_AUTHORIZATION;
            // Only the bot token has the permission, so using its result would hide the warning.
            return { data: { scopes: [isBroadcaster ? "bits:read" : "moderator:read:followers"] } };
        }
        if (pathname.endsWith("/channels/followers")) {
            followerRequests += 1;
            // The count mismatch keeps stored records, so the result shows whether load ran.
            return { data: page([follower("1", "2021-01-01T00:00:00Z")], 5) };
        }
        return { data: { data: [] } };
    };
    followerHelper.filePath = path.join(TEMP_DIRECTORY, "startup-followers.json");
    fs.writeFileSync(followerHelper.filePath, JSON.stringify({ 9: "2020-01-01T00:00:00.000Z" }));
    try {
        await startBot({ autoStartListener: false, setIntervalFn: () => null, clearIntervalFn: () => {} });
        await flushPromises();
        assert.deepEqual(readJson(followerHelper.filePath).followers, {
            1: "2021-01-01T00:00:00.000Z",
            9: "2020-01-01T00:00:00.000Z"
        });
        assert.equal(warnings.some((line) => line.includes("lacks moderator:read:followers")), true);
        assert.deepEqual(
            validationConfigs.map((config) => config.headers.Authorization),
            [BROADCASTER_AUTHORIZATION, "Bearer synthetic-bot-token"],
            "startup must validate each token once"
        );
        assert.equal(validationConfigs.every((config) => config.timeout === TOKEN_VALIDATION_TIMEOUT_MS), true);
        assert.equal(TOKEN_VALIDATION_TIMEOUT_MS, 10000);

        await authPipeline.validateAccessToken();
        await flushPromises();
        assert.equal(followerRequests, 1, "later token validations must not sync again");
    } finally {
        followerHelper.filePath = originalPath;
        [authPipeline.broadcasterAuthReady, authPipeline.botAuthReady] = previousReady;
    }
});

test("the bot subscribes to version 2 follow events, stores them, and repairs at version 2", async (t) => {
    const { authPipeline, followerHelper, tesManager } = kiaraBot;
    const previousReady = authPipeline.broadcasterAuthReady;
    const followCondition = { broadcaster_user_id: BROADCASTER_ID, moderator_user_id: BROADCASTER_ID };
    const originalPath = followerHelper.filePath;
    const subscriptions = new Map();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.mock.method(console, "log", () => {});
    const listeners = new Map();
    const previousInstance = TES._instance;
    // The TES constructor returns an existing instance, so no connection opens here.
    TES._instance = {
        on: (type, callback) => listeners.set(type, callback),
        subscribe: async (type, condition, version) => {
            subscriptions.set(type, { condition, version });
            return { id: type, type, condition };
        },
        getSubscriptions: async () => ({
            data: [{
                id: "channel.follow",
                type: "channel.follow",
                condition: followCondition,
                status: "websocket_disconnected"
            }]
        }),
        unsubscribe: async () => {}
    };
    let requestCount = 0;
    axios.get = async () => {
        requestCount += 1;
        return { data: { data: [] } };
    };
    authPipeline.broadcasterAuthReady = true;

    followerHelper.filePath = path.join(TEMP_DIRECTORY, "event-followers.json");
    followerHelper.load();
    try {
        tesManager.start();
        for (let i = 0; i < 100 && !(subscriptions.has("channel.follow") && subscriptions.has("channel.cheer")); i++) {
            await new Promise((resolve) => setImmediate(resolve));
            t.mock.timers.tick(60000);
        }
        assert.deepEqual(subscriptions.get("channel.follow"), {
            condition: followCondition,
            version: "2"
        });
        assert.equal(subscriptions.get("channel.cheer").version, undefined);

        listeners.get("channel.follow")(
            { user_id: "7", user_name: "Private Name", followed_at: "2026-12-16T12:00:00.5Z" },
            { type: "channel.follow" }
        );
        assert.deepEqual(readJson(followerHelper.filePath).followers, {
            7: "2026-12-16T12:00:00.500Z"
        });
        await flushPromises();
        assert.equal(requestCount, 0, "a follow must not start the streak update, which requests stream status");

        subscriptions.delete("channel.follow");
        listeners.get("connection_lost")({ "channel.follow": { type: "channel.follow", condition: followCondition } });
        await flushPromises();
        assert.deepEqual(subscriptions.get("channel.follow"), { condition: followCondition, version: "2" });
    } finally {
        authPipeline.broadcasterAuthReady = previousReady;
        TES._instance = previousInstance;
        followerHelper.filePath = originalPath;
    }
});
