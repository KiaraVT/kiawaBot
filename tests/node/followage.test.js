import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, beforeEach } from "node:test";

import axios from "axios";

const BROADCASTER_ID = "synthetic-broadcaster-id";
const TEMP_DIRECTORY = fs.mkdtempSync(path.join(os.tmpdir(), "followage-"));
const COMMAND_FILE = path.join(TEMP_DIRECTORY, "command_List.json");
process.env.NODE_ENV = "test";
process.env.BROADCASTER_ID = BROADCASTER_ID;
process.env.EVENT_MODE_PATH = path.join(TEMP_DIRECTORY, "eventMode.json");
process.env.COMMAND_LIST_PATH = COMMAND_FILE;
fs.writeFileSync(COMMAND_FILE, JSON.stringify([
    { Index: "1", Tag: "followage", Response: "custom followage text", Timer: "No" }
]));

const {
    FOLLOWAGE_COOLDOWN_MS,
    FOLLOWAGE_REQUEST_TIMEOUT_MS,
    FollowageHelper,
    formatFollowage,
    hasFollowerScope
} = await import("../../FollowageHelper.js");
const kiaraBot = await import("../../Kiara_bot.js");

const NOW = "2026-12-16T12:00:00Z";
const FOLLOWED_AT = "2024-09-11T12:00:00Z";
const originalGet = axios.get;

after(() => {
    axios.get = originalGet;
    kiaraBot.setPostMessageOverride(null);
    kiaraBot.closeAuthListener();
    fs.rmSync(TEMP_DIRECTORY, { recursive: true, force: true });
});

beforeEach(() => {
    axios.get = originalGet;
});

/** Build a helper with a controllable clock and recorded calls. */
function createHarness(fetchFollowers) {
    const state = { clock: 1000, replies: [], errors: [], lookups: [] };
    const helper = new FollowageHelper({
        fetchFollowers: async (userId) => {
            state.lookups.push(userId);
            return fetchFollowers(userId);
        },
        monotonicNow: () => state.clock,
        utcNow: () => NOW,
        logger: { error: (...parts) => state.errors.push(parts.join(" ")) }
    });
    const run = (overrides = {}) => helper.handle({
        userId: "user-1",
        userName: "Viewer",
        isBroadcaster: false,
        notify: (message) => state.replies.push(message),
        ...overrides
    });
    return { state, run };
}

const followerResponse = (followedAt) => ({ total: 1, data: [{ followed_at: followedAt }] });

test("formatFollowage picks units by age and appends the UTC date", () => {
    const cases = [
        ["2024-09-11T12:00:00Z", "2 years, 3 months, 5 days (since 2024-09-11)"],
        ["2025-12-16T12:00:00Z", "1 year (since 2025-12-16)"],
        ["2026-11-15T12:00:00Z", "1 month, 1 day (since 2026-11-15)"],
        ["2026-12-15T12:00:00Z", "1 day (since 2026-12-15)"],
        ["2026-12-15T12:00:01Z", "23 hours, 59 minutes (since 2026-12-15)"],
        ["2026-12-16T08:48:00Z", "3 hours, 12 minutes (since 2026-12-16)"],
        ["2026-12-16T11:00:00Z", "1 hour (since 2026-12-16)"],
        ["2026-12-16T11:59:00Z", "1 minute (since 2026-12-16)"],
        ["2026-12-16T11:59:01Z", "59 seconds (since 2026-12-16)"],
        ["2026-12-16T11:59:59Z", "1 second (since 2026-12-16)"],
        [NOW, "0 seconds (since 2026-12-16)"],
        ["2026-12-15T23:30:00-05:00", "7 hours, 30 minutes (since 2026-12-16)"]
    ];
    for (const [followedAt, expected] of cases) {
        assert.equal(formatFollowage(followedAt, NOW), expected, followedAt);
    }
});

test("formatFollowage rejects missing, invalid, and future follow times", () => {
    for (const followedAt of [undefined, null, "", "not-a-date", "2026-12-16T12:00:01Z"]) {
        assert.throws(() => formatFollowage(followedAt, NOW), RangeError, String(followedAt));
    }
});

test("a follower gets a reply and repeat use stays silent for five minutes", async () => {
    const { state, run } = createHarness(async () => followerResponse(FOLLOWED_AT));
    const expected = "@Viewer has been following for 2 years, 3 months, 5 days (since 2024-09-11)!";

    await run();
    state.clock += FOLLOWAGE_COOLDOWN_MS - 1;
    await run();
    assert.deepEqual(state.replies, [expected]);
    assert.equal(state.lookups.length, 1);

    state.clock += 1;
    await run();
    assert.deepEqual(state.replies, [expected, expected]);
    assert.equal(FOLLOWAGE_COOLDOWN_MS, 300000);
});

test("two rapid uses trigger one lookup and other users are unaffected", async () => {
    const { state, run } = createHarness(async () => followerResponse(FOLLOWED_AT));
    await Promise.all([run(), run(), run({ userId: "user-2", userName: "Other" })]);
    assert.deepEqual(state.lookups, ["user-1", "user-2"]);
    assert.equal(state.replies.length, 2);
});

test("a non-follower gets no reply and starts the cooldown", async () => {
    const { state, run } = createHarness(async () => ({ total: 1, data: [] }));
    await run();
    await run();
    assert.deepEqual(state.replies, []);
    assert.deepEqual(state.errors, []);
    assert.equal(state.lookups.length, 1);
});

test("failed lookups are logged silently and can be retried at once", async () => {
    const failures = [
        async () => { throw new Error("network\ndown"); },
        async () => undefined,
        async () => ({ data: null }),
        async () => ({ data: [null] }),
        async () => followerResponse("not-a-date"),
        async () => followerResponse("2026-12-16T12:00:01Z")
    ];
    for (const failure of failures) {
        const { state, run } = createHarness(failure);
        await run();
        await run();
        assert.deepEqual(state.replies, []);
        assert.equal(state.lookups.length, 2);
        assert.equal(state.errors.length, 2);
        assert.equal(state.errors.some((line) => line.includes("\n") || line.includes("user-1")), false);
    }
});

test("the broadcaster and a missing user id never reach Twitch", async () => {
    const { state, run } = createHarness(async () => followerResponse(FOLLOWED_AT));
    await run({ isBroadcaster: true });
    assert.deepEqual(state.errors, []);
    await run({ userId: undefined });
    assert.equal(state.errors.length, 1);
    assert.deepEqual(state.lookups, []);
    assert.deepEqual(state.replies, []);
});

test("hasFollowerScope reads the validated scope list", () => {
    assert.equal(hasFollowerScope({ scopes: ["bits:read", "moderator:read:followers"] }), true);
    assert.equal(hasFollowerScope({ scopes: ["bits:read"] }), false);
    assert.equal(hasFollowerScope({ scopes: null }), false);
    assert.equal(hasFollowerScope(undefined), false);
});

/** Send one chat message through the real handler. */
async function sendChat(text, userId, badges = []) {
    const handled = await kiaraBot.handleChatMessage({
        chatter_user_id: userId,
        chatter_user_name: "Viewer",
        // the bot login skips streak bookkeeping, which writes the real data file
        chatter_user_login: "kiawa_bot",
        message: { text },
        badges
    });
    assert.equal(handled, true);
}

test("the chat handler answers only the bare command, outside event mode", async () => {
    const sent = [];
    const requests = [];
    const previousReady = kiaraBot.authPipeline.broadcasterAuthReady;
    axios.get = async (url, config) => {
        requests.push({ url: new URL(url), config });
        return { data: followerResponse("2020-01-01T00:00:00Z") };
    };
    kiaraBot.authPipeline.broadcasterAuthReady = true;
    kiaraBot.setPostMessageOverride((userId, message) => sent.push(message));
    try {
        await sendChat("!followage @someone", "chat-user");
        assert.deepEqual([sent.length, requests.length], [0, 0]);

        kiaraBot.eventModeState.setEnabled(true);
        await sendChat("!followage", "chat-user");
        assert.deepEqual([sent.length, requests.length], [0, 0]);
        kiaraBot.eventModeState.setEnabled(false);

        await sendChat(" !FollowAge ", "chat-user");
        assert.equal(requests.length, 1);
        const { url, config } = requests[0];
        assert.equal(url.pathname.endsWith("/channels/followers"), true);
        assert.equal(url.searchParams.get("broadcaster_id"), BROADCASTER_ID);
        assert.equal(url.searchParams.get("user_id"), "chat-user");
        assert.equal(config.timeout, FOLLOWAGE_REQUEST_TIMEOUT_MS);
        assert.equal(FOLLOWAGE_REQUEST_TIMEOUT_MS, 10000);
        assert.equal(sent.length, 1);
        assert.match(sent[0], /^@Viewer has been following for \d+ years.* \(since 2020-01-01\)!$/);
    } finally {
        kiaraBot.eventModeState.setEnabled(false);
        kiaraBot.authPipeline.broadcasterAuthReady = previousReady;
        kiaraBot.setPostMessageOverride(null);
    }
});

test("the startup check warns when the follower permission is missing or unknown", async () => {
    const originalWarn = console.warn;
    const warnings = [];
    console.warn = (...parts) => warnings.push(parts.join(" "));
    try {
        axios.get = async () => ({ data: { scopes: ["moderator:read:followers"] } });
        await kiaraBot.checkFollowerScope();
        assert.equal(warnings.length, 0);

        axios.get = async () => ({ data: { scopes: ["bits:read"] } });
        await kiaraBot.checkFollowerScope();
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /moderator:read:followers/);

        axios.get = async () => { throw new Error("network down"); };
        await kiaraBot.checkFollowerScope();
        assert.equal(warnings.length, 2);
        assert.match(warnings[1], /Could not check/);
    } finally {
        console.warn = originalWarn;
    }
});
