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

const { FOLLOWER_REQUEST_TIMEOUT_MS, FollowerHelper, hasFollowerScope } = await import("../../FollowerHelper.js");
const { default: IncentiveHelper } = await import("../../IncentiveHelper.js");
const { writeJsonFileAtomicSync } = await import("../../fileUtils.js");
const kiaraBot = await import("../../Kiara_bot.js");

const BROADCASTER_TOKEN = "synthetic-broadcaster-token";
const BROADCASTER_AUTHORIZATION = `Bearer ${BROADCASTER_TOKEN}`;
const originalGet = axios.get;
let storeCount = 0;

after(() => {
    kiaraBot.closeAuthListener();
    fs.rmSync(TEMP_DIRECTORY, { recursive: true, force: true });
});

afterEach(() => {
    axios.get = originalGet;
});

/** Build a helper on its own file with recorded logs and retry delays. */
function createHarness({ stored, fetchPage, replaceFile, writeFile } = {}) {
    storeCount += 1;
    const filePath = path.join(TEMP_DIRECTORY, `followers-${storeCount}.json`);
    if (stored !== undefined) {
        fs.writeFileSync(filePath, typeof stored === "string" ? stored : JSON.stringify(stored));
    }
    const logs = [];
    const record = (...parts) => logs.push(parts.join(" "));
    const helper = new FollowerHelper(filePath, {
        fetchPage,
        replaceFile,
        writeFile,
        retryBaseDelayMs: 0,
        logger: { info: record, warn: record, error: record }
    });
    helper.load();
    return { helper, filePath, logs, read: () => JSON.parse(fs.readFileSync(filePath, "utf8")) };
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

test("a live follow stores only the user ID and follow time", () => {
    const { helper, read } = createHarness();
    helper.recordFollow("1", "2026-12-16T12:00:00.123456789Z");
    helper.recordFollow("2", "2026-12-16T07:00:00-05:00");
    assert.deepEqual(read(), { 1: "2026-12-16T12:00:00Z", 2: "2026-12-16T12:00:00Z" });
});

test("a repeat follow replaces the stored time", () => {
    const { helper, read } = createHarness({ stored: { 1: "2020-01-01T00:00:00Z" } });
    helper.recordFollow("1", "2026-12-16T12:00:00Z");
    assert.deepEqual(read(), { 1: "2026-12-16T12:00:00Z" });
});

test("an unusable live follow is logged without changing the file", () => {
    const { helper, logs, read } = createHarness({ stored: { 1: "2020-01-01T00:00:00Z" } });
    helper.recordFollow("", "2026-12-16T12:00:00Z");
    helper.recordFollow("2", "not-a-date");
    helper.recordFollow("3", undefined);
    assert.equal(logs.length, 3);
    assert.deepEqual(read(), { 1: "2020-01-01T00:00:00Z" });
});

test("a failed live write is logged and does not throw", () => {
    const { helper, logs } = createHarness({ writeFile: () => { throw new Error("disk full"); } });
    helper.recordFollow("1", "2026-12-16T12:00:00Z");
    assert.equal(logs.filter((line) => line.includes("disk full")).length, 1);
});

test("the sync reads every page, corrects dates, and deletes unfollowers", async () => {
    const cursors = [];
    const { helper, read } = createHarness({
        stored: { 1: "2020-01-01T00:00:00Z", 9: "2020-01-01T00:00:00Z" },
        fetchPage: async (cursor) => {
            cursors.push(cursor);
            return cursor
                ? page([follower("2", "2022-01-01T00:00:00Z")], 2)
                : page([follower("1", "2021-01-01T00:00:00Z")], 2, "next");
        }
    });
    assert.equal(await helper.sync(), true);
    assert.deepEqual(cursors, [undefined, "next"]);
    assert.deepEqual(read(), { 1: "2021-01-01T00:00:00Z", 2: "2022-01-01T00:00:00Z" });
});

test("a count mismatch adds records but deletes none", async () => {
    const { helper, logs, read } = createHarness({
        stored: { 9: "2020-01-01T00:00:00Z" },
        fetchPage: async () => page([follower("1", "2021-01-01T00:00:00Z")], 3)
    });
    assert.equal(await helper.sync(), true);
    assert.deepEqual(read(), { 1: "2021-01-01T00:00:00Z", 9: "2020-01-01T00:00:00Z" });
    assert.equal(logs.some((line) => line.includes("No records were deleted")), true);
});

test("an empty list with a nonzero total never wipes the store", async () => {
    const stored = { 9: "2020-01-01T00:00:00Z" };
    const { helper, read } = createHarness({ stored, fetchPage: async () => page([], 50) });
    await helper.sync();
    assert.deepEqual(read(), stored);
});

test("a follow that arrives during the sync survives with its live time", async () => {
    const harness = createHarness({
        stored: { 1: "2020-01-01T00:00:00Z" },
        fetchPage: async () => {
            harness.helper.recordFollow("1", "2026-12-16T12:00:00Z");
            harness.helper.recordFollow("2", "2026-12-16T12:00:01Z");
            return page([follower("3", "2021-01-01T00:00:00Z")], 1);
        }
    });
    await harness.helper.sync();
    assert.deepEqual(harness.read(), {
        1: "2026-12-16T12:00:00Z",
        2: "2026-12-16T12:00:01Z",
        3: "2021-01-01T00:00:00Z"
    });
});

test("a follow recorded between load and sync survives a list that predates it", async () => {
    const { helper, read } = createHarness({
        fetchPage: async () => page([follower("1", "2021-01-01T00:00:00Z")], 1)
    });
    helper.recordFollow("2", "2026-12-16T12:00:00Z");
    await helper.sync();
    assert.deepEqual(read(), { 1: "2021-01-01T00:00:00Z", 2: "2026-12-16T12:00:00Z" });
});

test("a later sync can delete a follower recorded live before an earlier one", async () => {
    const { helper, read } = createHarness({
        fetchPage: async () => page([follower("1", "2021-01-01T00:00:00Z")], 1)
    });
    helper.recordFollow("2", "2026-12-16T12:00:00Z");
    await helper.sync();
    await helper.sync();
    assert.deepEqual(read(), { 1: "2021-01-01T00:00:00Z" });
});

test("a failed write during the sync leaves the file and memory unchanged", async () => {
    let failWrites = true;
    const { helper, logs, read } = createHarness({
        stored: { 9: "2020-01-01T00:00:00Z" },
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
    assert.deepEqual(read(), { 9: "2020-01-01T00:00:00Z" });

    failWrites = false;
    helper.recordFollow("2", "2026-12-16T12:00:00Z");
    assert.deepEqual(read(), { 2: "2026-12-16T12:00:00Z", 9: "2020-01-01T00:00:00Z" });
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
    const stored = { 9: "2020-01-01T00:00:00Z" };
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
    assert.deepEqual(read(), { 1: "2021-01-01T00:00:00Z" });
});

test("an unreadable file is set aside and replaced", () => {
    for (const stored of ["{invalid", "[]", "null", '{"1":5}', '{"1":"not-a-date"}']) {
        const { filePath, read } = createHarness({ stored });
        assert.deepEqual(read(), {});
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
        assert.deepEqual(JSON.parse(fs.readFileSync(followerHelper.filePath, "utf8")), {
            1: "2021-01-01T00:00:00Z",
            2: "2022-01-01T00:00:00Z"
        });
    } finally {
        followerHelper.filePath = originalPath;
        authPipeline.broadcasterAuthReady = previousReady;
    }
});

test("the startup check warns when the follower permission is missing or unknown", async (t) => {
    mockTokens(t);
    const requestConfigs = [];
    const originalWarn = console.warn;
    const warnings = [];
    console.warn = (...parts) => warnings.push(parts.join(" "));
    try {
        axios.get = async (url, config) => {
            requestConfigs.push(config);
            return { data: { scopes: ["moderator:read:followers"] } };
        };
        await kiaraBot.checkFollowerScope();
        assert.equal(warnings.length, 0);
        assert.equal(requestConfigs.length, 1);
        assert.equal(requestConfigs[0].headers.Authorization, BROADCASTER_AUTHORIZATION);
        assert.equal(requestConfigs[0].timeout, FOLLOWER_REQUEST_TIMEOUT_MS);

        axios.get = async () => ({ data: { scopes: ["bits:read"] } });
        await kiaraBot.checkFollowerScope();
        assert.match(warnings[0], /lacks moderator:read:followers/);

        axios.get = async () => { throw new Error("network down"); };
        await kiaraBot.checkFollowerScope();
        assert.match(warnings[1], /Could not check/);
        assert.equal(warnings.length, 2);
    } finally {
        console.warn = originalWarn;
    }
});

test("startup loads the store, checks the permission, and syncs once", async (t) => {
    const { authPipeline, followerHelper, startBot, tesManager } = kiaraBot;
    const originalPath = followerHelper.filePath;
    const previousReady = [authPipeline.broadcasterAuthReady, authPipeline.botAuthReady];
    const warnings = [];
    let followerRequests = 0;
    mockTokens(t);
    t.mock.method(authPipeline.authData, "loadData", () => {});
    t.mock.method(IncentiveHelper.prototype, "loadData", () => {});
    t.mock.method(tesManager, "start", () => {});
    t.mock.method(console, "warn", (...parts) => warnings.push(parts.join(" ")));
    t.mock.method(console, "info", () => {});
    axios.get = async (url) => {
        const { pathname } = new URL(url);
        if (pathname.endsWith("/validate")) {
            return { data: { scopes: ["bits:read"] } };
        }
        if (pathname.endsWith("/channels/followers")) {
            followerRequests += 1;
            // The count mismatch keeps stored records, so the result shows whether load ran.
            return { data: page([follower("1", "2021-01-01T00:00:00Z")], 5) };
        }
        return { data: { data: [] } };
    };
    followerHelper.filePath = path.join(TEMP_DIRECTORY, "startup-followers.json");
    fs.writeFileSync(followerHelper.filePath, JSON.stringify({ 9: "2020-01-01T00:00:00Z" }));
    try {
        await startBot({ autoStartListener: false, setIntervalFn: () => null, clearIntervalFn: () => {} });
        await flushPromises();
        assert.deepEqual(JSON.parse(fs.readFileSync(followerHelper.filePath, "utf8")), {
            1: "2021-01-01T00:00:00Z",
            9: "2020-01-01T00:00:00Z"
        });
        assert.equal(warnings.some((line) => line.includes("lacks moderator:read:followers")), true);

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
        assert.deepEqual(JSON.parse(fs.readFileSync(followerHelper.filePath, "utf8")), {
            7: "2026-12-16T12:00:00Z"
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
