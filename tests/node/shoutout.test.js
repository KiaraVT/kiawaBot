import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

import axios from "axios";

const TEMP_DIRECTORY = fs.mkdtempSync(path.join(os.tmpdir(), "shoutout-"));
const COMMAND_FILE = path.join(TEMP_DIRECTORY, "command_List.json");
process.env.NODE_ENV = "test";
process.env.CLIENT_ID = "synthetic-client-id";
process.env.EVENT_MODE_PATH = path.join(TEMP_DIRECTORY, "eventMode.json");
process.env.COMMAND_LIST_PATH = COMMAND_FILE;
fs.writeFileSync(COMMAND_FILE, "[]");

// Kiara_bot.js reads the variables above at import time, so this import must follow them.
const kiaraBot = await import("../../Kiara_bot.js");
const TOKENS = new Map([
    ["twitchBroadcaster.access_token", "synthetic-broadcaster-token"],
    ["twitchBot.access_token", "synthetic-bot-token"]
]);

after(() => {
    kiaraBot.closeAuthListener();
    fs.rmSync(TEMP_DIRECTORY, { recursive: true, force: true });
});

/**
 * Run !so as a moderator and return the chat replies, Twitch requests, and
 * logged errors. The overrides are safe because the Node test runner gives each
 * test file its own process.
 */
async function runShoutout(t, { text = "!so @streamer", users = [{ id: "synthetic-streamer-id" }], channelInfo }) {
    const sent = [];
    const requests = [];
    const errors = [];
    const previousReady = kiaraBot.authPipeline.broadcasterAuthReady;
    const responses = new Map([["/helix/users", users], ["/helix/channels", channelInfo]]);
    const mocks = [
        t.mock.method(kiaraBot.authPipeline.authData, "read", (field) => TOKENS.get(field)),
        t.mock.method(console, "error", (...parts) => errors.push(parts.join(" "))),
        t.mock.method(axios, "get", async (url, config) => {
            const { pathname, search } = new URL(url);
            if (pathname.startsWith("/helix/chat/badges")) {
                return { data: { data: [] } };
            }
            const { "Client-Id": clientId, Authorization: authorization } = config.headers;
            requests.push({ path: pathname + search, clientId, authorization });
            assert.equal(responses.has(pathname), true, `unexpected request to ${pathname}`);
            const response = responses.get(pathname);
            if (response instanceof Error) {
                throw response;
            }
            return { data: { data: response } };
        })
    ];
    kiaraBot.authPipeline.broadcasterAuthReady = true;
    kiaraBot.setPostMessageOverride((userId, message) => sent.push(message));
    try {
        await kiaraBot.handleChatMessage({
            chatter_user_id: "synthetic-moderator",
            chatter_user_name: "synthetic-moderator",
            // the bot login skips streak bookkeeping, which writes the real data file
            chatter_user_login: "kiawa_bot",
            message: { text },
            badges: [{ set_id: "moderator", id: "1" }]
        });
    } finally {
        mocks.forEach((mock) => mock.mock.restore());
        kiaraBot.authPipeline.broadcasterAuthReady = previousReady;
        kiaraBot.setPostMessageOverride(null);
    }
    return { sent, requests, errors };
}

const SHOUTOUT_WITHOUT_CATEGORY = "join us in following @streamer over at twitch.tv/streamer that's neat! kiawaCheer";

test("!so names the category when Twitch returns channel info", async (t) => {
    const { sent, requests } = await runShoutout(t, { channelInfo: [{ game_name: "Celeste" }] });
    assert.deepEqual(sent, [
        "join us in following @streamer! they were recently streaming Celeste, "
        + "over at twitch.tv/streamer that's neat! kiawaCheer"
    ]);
    const identity = { clientId: "synthetic-client-id", authorization: "Bearer synthetic-broadcaster-token" };
    assert.deepEqual(requests, [
        { path: "/helix/users?login=streamer", ...identity },
        { path: "/helix/channels?broadcaster_id=synthetic-streamer-id", ...identity }
    ]);
});

test("!so omits the category when Twitch returns no usable channel info", async (t) => {
    const unusable = [[], undefined, null, {}, [null], [{}], [{ game_name: "" }], [{ game_name: " " }]];
    for (const channelInfo of unusable) {
        const { sent } = await runShoutout(t, { channelInfo });
        assert.deepEqual(sent, [SHOUTOUT_WITHOUT_CATEGORY], JSON.stringify(channelInfo));
    }
});

test("!so logs a failed channel lookup and stays silent", async (t) => {
    const channelInfo = Object.assign(new Error("synthetic channel failure"), { response: { status: 500 } });
    const { sent, errors, requests } = await runShoutout(t, { channelInfo });
    assert.deepEqual(sent, []);
    assert.equal(requests.length, 2);
    const shoutoutErrors = errors.filter((line) => line.includes("Failed to execute !so shoutout"));
    assert.equal(shoutoutErrors.length, 1);
    assert.match(shoutoutErrors[0], /synthetic channel failure/);
});

test("!so without a name asks for one and makes no request", async (t) => {
    const { sent, requests } = await runShoutout(t, { text: "!so" });
    assert.deepEqual(sent, ["You need to give me someone to shoutout silly!"]);
    assert.deepEqual(requests, []);
});

test("!so reports an unknown user without a channel lookup", async (t) => {
    const { sent, requests } = await runShoutout(t, { users: [] });
    assert.deepEqual(sent, ["Sorry, no idea who that is kiawaDed"]);
    assert.equal(requests.length, 1);
});
