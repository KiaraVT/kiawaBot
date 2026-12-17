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
const originalGet = axios.get;

after(() => {
    kiaraBot.closeAuthListener();
    fs.rmSync(TEMP_DIRECTORY, { recursive: true, force: true });
});

/**
 * Run !so as a moderator and return the chat replies. The overrides are safe
 * because the Node test runner gives each test file its own process.
 */
async function runShoutout(channelInfo, users = [{ id: "synthetic-streamer-id" }]) {
    const sent = [];
    const previousReady = kiaraBot.authPipeline.broadcasterAuthReady;
    kiaraBot.authPipeline.broadcasterAuthReady = true;
    kiaraBot.setPostMessageOverride((userId, message) => sent.push(message));
    const requests = [];
    const responses = new Map([["/helix/users", users], ["/helix/channels", channelInfo]]);
    axios.get = async (url, config) => {
        const { pathname, search } = new URL(url);
        if (pathname.startsWith("/helix/chat/badges")) {
            return { data: { data: [] } };
        }
        requests.push({ path: pathname + search, clientId: config.headers["Client-Id"] });
        assert.equal(responses.has(pathname), true, `unexpected request to ${pathname}`);
        return { data: { data: responses.get(pathname) } };
    };
    try {
        await kiaraBot.handleChatMessage({
            chatter_user_id: "synthetic-moderator",
            chatter_user_name: "synthetic-moderator",
            // the bot login skips streak bookkeeping, which writes the real data file
            chatter_user_login: "kiawa_bot",
            message: { text: "!so @streamer" },
            badges: [{ set_id: "moderator", id: "1" }]
        });
    } finally {
        axios.get = originalGet;
        kiaraBot.authPipeline.broadcasterAuthReady = previousReady;
        kiaraBot.setPostMessageOverride(null);
    }
    return { sent, requests };
}

const SHOUTOUT_WITHOUT_CATEGORY = "join us in following @streamer over at twitch.tv/streamer that's neat! kiawaCheer";

test("!so names the category when Twitch returns channel info", async () => {
    const { sent, requests } = await runShoutout([{ game_name: "Celeste" }]);
    assert.deepEqual(sent, [
        "join us in following @streamer! they were recently streaming Celeste, "
        + "over at twitch.tv/streamer that's neat! kiawaCheer"
    ]);
    assert.deepEqual(requests, [
        { path: "/helix/users?login=streamer", clientId: "synthetic-client-id" },
        { path: "/helix/channels?broadcaster_id=synthetic-streamer-id", clientId: "synthetic-client-id" }
    ]);
});

test("!so omits the category when Twitch returns no usable channel info", async () => {
    for (const channelInfo of [[], undefined, null, {}, [null], [{}], [{ game_name: "" }]]) {
        const { sent } = await runShoutout(channelInfo);
        assert.deepEqual(sent, [SHOUTOUT_WITHOUT_CATEGORY], JSON.stringify(channelInfo));
    }
});

test("!so reports an unknown user without a channel lookup", async () => {
    const { sent, requests } = await runShoutout([], []);
    assert.deepEqual(sent, ["Sorry, no idea who that is kiawaDed"]);
    assert.equal(requests.length, 1);
});
