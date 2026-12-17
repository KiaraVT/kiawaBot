import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

import axios from "axios";

const TEMP_DIRECTORY = fs.mkdtempSync(path.join(os.tmpdir(), "shoutout-"));
const COMMAND_FILE = path.join(TEMP_DIRECTORY, "command_List.json");
process.env.NODE_ENV = "test";
process.env.EVENT_MODE_PATH = path.join(TEMP_DIRECTORY, "eventMode.json");
process.env.COMMAND_LIST_PATH = COMMAND_FILE;
fs.writeFileSync(COMMAND_FILE, "[]");

const kiaraBot = await import("../../Kiara_bot.js");
const originalGet = axios.get;

after(() => {
    axios.get = originalGet;
    kiaraBot.setPostMessageOverride(null);
    kiaraBot.closeAuthListener();
    fs.rmSync(TEMP_DIRECTORY, { recursive: true, force: true });
});

/** Run !so as a moderator against synthetic channel info and return the chat replies. */
async function runShoutout(channelInfo) {
    const sent = [];
    const previousReady = kiaraBot.authPipeline.broadcasterAuthReady;
    kiaraBot.authPipeline.broadcasterAuthReady = true;
    kiaraBot.setPostMessageOverride((userId, message) => sent.push(message));
    axios.get = async (url) => {
        const isUserLookup = new URL(url).pathname.endsWith("/users");
        return { data: { data: isUserLookup ? [{ id: "synthetic-streamer-id" }] : channelInfo } };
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
    return sent;
}

test("!so names the category when Twitch returns channel info", async () => {
    assert.deepEqual(await runShoutout([{ game_name: "Celeste" }]), [
        "join us in following @streamer! they were recently streaming Celeste, "
        + "over at twitch.tv/streamer that's neat! kiawaCheer"
    ]);
});

test("!so omits the category when Twitch returns no channel info", async () => {
    assert.deepEqual(await runShoutout([]), [
        "join us in following @streamer over at twitch.tv/streamer that's neat! kiawaCheer"
    ]);
});
