import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
    EventModeState,
    canManageEventMode,
    parseChatCommand,
    shouldProcessChatCommand
} from "../../EventModeHelper.js";
import {
    getStreamerTimezone,
    resetStreamerTimezone
} from "../../timeUtils.js";

test("parseChatCommand normalizes case and accepts leading whitespace", () => {
    assert.deepEqual(parseChatCommand("  !AddQuote hello world"), {
        command: "!addquote",
        args: ["!addquote", "hello", "world"]
    });
});

test("parseChatCommand rejects empty and non-string messages", () => {
    assert.deepEqual(parseChatCommand(""), { command: undefined, args: [] });
    assert.deepEqual(parseChatCommand(null), { command: undefined, args: [] });
    assert.deepEqual(parseChatCommand("hello"), { command: undefined, args: [] });
});

test("event mode preserves read-only commands and filters meme commands", () => {
    const allowedCommands = [
        "!eventon",
        "!eventoff",
        "!addcommand",
        "!editcommand",
        "!addquote",
        "!editquote",
        "!removequote",
        "!quote",
        "!timezone",
        "!settimezone",
        "!so",
        "!addincentive",
        "!updateincentive"
    ];

    for (const command of allowedCommands) {
        assert.equal(shouldProcessChatCommand(command, true), true, `${command} must remain available`);
    }
    assert.equal(shouldProcessChatCommand("!duel", true), false);
    assert.equal(shouldProcessChatCommand("!duel", false), true);
});

test("event mode control requires the verified broadcaster role", () => {
    assert.equal(canManageEventMode(true), true);
    assert.equal(canManageEventMode(false), false);
});

test("EventModeState persists an enabled state", () => {
    const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "event-mode-state-"));
    const statePath = path.join(tempDirectory, "eventMode.json");
    try {
        const state = new EventModeState(statePath);
        state.load();
        assert.equal(state.isEnabled(), false);

        state.setEnabled(true);
        assert.equal(state.isEnabled(), true);
        assert.deepEqual(JSON.parse(fs.readFileSync(statePath, "utf8")), { enabled: true });
    } finally {
        fs.rmSync(tempDirectory, { recursive: true, force: true });
    }
});

test("EventModeState quarantines corrupt state and restores a disabled state", () => {
    const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "event-mode-corrupt-"));
    const statePath = path.join(tempDirectory, "eventMode.json");
    try {
        fs.writeFileSync(statePath, "{invalid", "utf8");
        const state = new EventModeState(statePath);

        assert.equal(state.load(), false);
        assert.equal(state.isEnabled(), false);
        assert.deepEqual(JSON.parse(fs.readFileSync(statePath, "utf8")), { enabled: false });
        assert.equal(fs.readdirSync(tempDirectory).some((name) => name.startsWith("eventMode.json.corrupted.")), true);
    } finally {
        fs.rmSync(tempDirectory, { recursive: true, force: true });
    }
});

test("EventModeState keeps its previous state when persistence fails", () => {
    const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "event-mode-write-failure-"));
    const statePath = path.join(tempDirectory, "eventMode.json");
    try {
        fs.writeFileSync(statePath, JSON.stringify({ enabled: true }), "utf8");
        const state = new EventModeState(statePath, {
            writeFileSync() {
                throw new Error("write failed");
            }
        });
        state.load();

        assert.equal(state.isEnabled(), true);
        assert.throws(() => state.setEnabled(false), /write failed/);
        assert.equal(state.isEnabled(), true);
    } finally {
        fs.rmSync(tempDirectory, { recursive: true, force: true });
    }
});

test("EventModeState restores an in-memory value after a failed write", () => {
    const state = new EventModeState("unused.json");

    assert.throws(() => state.restoreEnabled("true"), /must be a boolean/);
    assert.equal(state.restoreEnabled(true), true);
    assert.equal(state.isEnabled(), true);
    assert.equal(state.restoreEnabled(false), false);
    assert.equal(state.isEnabled(), false);
});

test("EventModeState contains a failed corrupt-state recovery", () => {
    const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "event-mode-recovery-failure-"));
    const statePath = path.join(tempDirectory, "eventMode.json");
    const errors = [];
    try {
        fs.writeFileSync(statePath, "{invalid", "utf8");
        const state = new EventModeState(statePath, {
            replaceFile() {
                throw new Error("restore failed");
            },
            logger: {
                warn() {},
                error(message) {
                    errors.push(message);
                }
            }
        });

        assert.equal(state.load(), false);
        assert.equal(state.isEnabled(), false);
        assert.equal(errors.some((message) => message.includes("Could not restore the disabled state file")), true);
    } finally {
        fs.rmSync(tempDirectory, { recursive: true, force: true });
    }
});

test("Kiara_bot isolates event mode state and enforces broadcaster control", async (t) => {
    const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "event-mode-integration-"));
    const statePath = path.join(tempDirectory, "eventMode.json");
    const previousNodeEnvironment = process.env.NODE_ENV;
    const previousEventModePath = process.env.EVENT_MODE_PATH;
    process.env.NODE_ENV = "test";
    process.env.EVENT_MODE_PATH = statePath;
    fs.writeFileSync(statePath, JSON.stringify({ enabled: true }), "utf8");

    let closeAuthListener;
    try {
        const kiaraBot = await import("../../Kiara_bot.js");
        closeAuthListener = kiaraBot.closeAuthListener;
        const {
            eventModeState,
            getActiveDuelTimeoutCount,
            getDuelQueueLength,
            handleChatMessage,
            handleTimedCommandsInterval,
            messageHandler,
            processDuelQueue,
            resolveEventModePath,
            setStreamLive
        } = kiaraBot;

        setStreamLive(true);

        assert.equal(eventModeState.isEnabled(), true, "The configured state path must be loaded");
        assert.deepEqual(JSON.parse(fs.readFileSync(statePath, "utf8")), { enabled: true });

        const outsidePath = path.join(process.cwd(), "outside-event-mode.json");
        process.env.EVENT_MODE_PATH = outsidePath;
        assert.throws(() => resolveEventModePath(), /temporary directory/);

        process.env.NODE_ENV = "development";
        const originalWarn = console.warn;
        const warnings = [];
        console.warn = (...args) => warnings.push(args.join(" "));
        try {
            assert.equal(resolveEventModePath(), "./data/eventMode.json");
        } finally {
            console.warn = originalWarn;
            process.env.NODE_ENV = "test";
        }
        assert.equal(warnings.some((warning) => warning.includes("Ignoring EVENT_MODE_PATH")), true);

        eventModeState.setEnabled(false);
        assert.deepEqual(JSON.parse(fs.readFileSync(statePath, "utf8")), { enabled: false });

        const denialAnnouncements = [];
        await handleChatMessage({
            chatter_user_id: "synthetic-moderator",
            chatter_user_name: "synthetic-moderator",
            chatter_user_login: "synthetic-moderator",
            message: { text: "!eventon" },
            badges: [{ set_id: "moderator", id: "1" }]
        }, messageHandler, { notify: async (message) => denialAnnouncements.push(message) });
        assert.equal(eventModeState.isEnabled(), false);
        assert.equal(denialAnnouncements.at(-1), "@synthetic-moderator, only the broadcaster can change event mode.");

        const announcements = [];
        await handleChatMessage({
            chatter_user_id: "synthetic-broadcaster",
            chatter_user_name: "synthetic-broadcaster",
            chatter_user_login: "synthetic-broadcaster",
            message: { text: "!eventon" },
            badges: [{ set_id: "broadcaster", id: "1" }]
        }, messageHandler, { notify: async (message) => announcements.push(message) });
        assert.equal(eventModeState.isEnabled(), true);
        assert.equal(announcements.at(-1), "Event mode ON kiawaCheer");
        assert.deepEqual(JSON.parse(fs.readFileSync(statePath, "utf8")), { enabled: true });

        let timedCommandCount = 0;
        handleTimedCommandsInterval({ postCommandFn: () => { timedCommandCount += 1; } });
        assert.equal(timedCommandCount, 0, "Event mode must suppress timed advertising");

        await handleChatMessage({
            chatter_user_id: "synthetic-broadcaster",
            chatter_user_name: "synthetic-broadcaster",
            chatter_user_login: "synthetic-broadcaster",
            message: { text: "!eventoff" },
            badges: [{ set_id: "broadcaster", id: "1" }]
        }, messageHandler, { notify: async (message) => announcements.push(message) });
        assert.equal(eventModeState.isEnabled(), false);
        assert.equal(announcements.at(-1), "Event mode OFF kiawaYay");
        assert.deepEqual(JSON.parse(fs.readFileSync(statePath, "utf8")), { enabled: false });

        handleTimedCommandsInterval({ postCommandFn: () => { timedCommandCount += 1; } });
        assert.equal(timedCommandCount, 1, "Timed advertising must resume after event mode ends");

        await handleChatMessage({
            chatter_user_id: "synthetic-duelist-one",
            chatter_user_name: "synthetic-duelist-one",
            chatter_user_login: "synthetic-duelist-one",
            message: { text: "!duel sword" },
            badges: [{ set_id: "broadcaster", id: "1" }]
        });
        await handleChatMessage({
            chatter_user_id: "synthetic-duelist-two",
            chatter_user_name: "synthetic-duelist-two",
            chatter_user_login: "synthetic-duelist-two",
            message: { text: "!duel shield" },
            badges: [{ set_id: "broadcaster", id: "1" }]
        });
        assert.equal(getDuelQueueLength(), 2);
        processDuelQueue();
        assert.equal(getActiveDuelTimeoutCount() > 0, true);

        await handleChatMessage({
            chatter_user_id: "synthetic-broadcaster",
            chatter_user_name: "synthetic-broadcaster",
            chatter_user_login: "synthetic-broadcaster",
            message: { text: "!eventon" },
            badges: [{ set_id: "broadcaster", id: "1" }]
        });
        assert.equal(getDuelQueueLength(), 0, "Enabling event mode must clear queued duels");
        assert.equal(getActiveDuelTimeoutCount(), 0, "Enabling event mode must cancel duel timers");

        eventModeState.setEnabled(false);
        await handleChatMessage({
            chatter_user_id: "synthetic-queue-drop-one",
            chatter_user_name: "synthetic-queue-drop-one",
            chatter_user_login: "synthetic-queue-drop-one",
            message: { text: "!duel sword" },
            badges: [{ set_id: "broadcaster", id: "1" }]
        });
        await handleChatMessage({
            chatter_user_id: "synthetic-queue-drop-two",
            chatter_user_name: "synthetic-queue-drop-two",
            chatter_user_login: "synthetic-queue-drop-two",
            message: { text: "!duel shield" },
            badges: [{ set_id: "broadcaster", id: "1" }]
        });
        eventModeState.setEnabled(true);
        processDuelQueue({ notify: () => {}, serverBoopFn: () => {} });
        assert.equal(getDuelQueueLength(), 0, "Event mode must drop a pending duel queue");

        eventModeState.setEnabled(false);
        await handleChatMessage({
            chatter_user_id: "synthetic-timer-guard-one",
            chatter_user_name: "synthetic-timer-guard-one",
            chatter_user_login: "synthetic-timer-guard-one",
            message: { text: "!duel sword" },
            badges: [{ set_id: "broadcaster", id: "1" }]
        });
        await handleChatMessage({
            chatter_user_id: "synthetic-timer-guard-two",
            chatter_user_name: "synthetic-timer-guard-two",
            chatter_user_login: "synthetic-timer-guard-two",
            message: { text: "!duel shield" },
            badges: [{ set_id: "broadcaster", id: "1" }]
        });

        const suppressedNotifications = [];
        const suppressedServerBoopCalls = [];
        const resolvedNotifications = [];
        const resolvedServerBoopCalls = [];
        const countdownMessages = (notifications) => notifications.filter((message) => (
            message.includes("will ") || ["Fire in 3!", "2!", "1!"].includes(message)
        ));

        t.mock.timers.enable({ apis: ["setTimeout"] });
        try {
            processDuelQueue({
                notify: (message) => suppressedNotifications.push(message),
                serverBoopFn: (...args) => suppressedServerBoopCalls.push(args)
            });
            eventModeState.setEnabled(true);
            t.mock.timers.tick(6000);
        } finally {
            t.mock.timers.reset();
        }

        assert.equal(countdownMessages(suppressedNotifications).length, 4, "The mocked clock must execute every countdown callback");
        assert.equal(suppressedNotifications.some((message) => message.includes("obliterated")), false);
        assert.equal(suppressedServerBoopCalls.length, 0, "A duel resolved during event mode must not time out a participant");

        eventModeState.setEnabled(false);
        await handleChatMessage({
            chatter_user_id: "synthetic-resolved-duelist-one",
            chatter_user_name: "synthetic-resolved-duelist-one",
            chatter_user_login: "synthetic-resolved-duelist-one",
            message: { text: "!duel sword" },
            badges: [{ set_id: "broadcaster", id: "1" }]
        });
        await handleChatMessage({
            chatter_user_id: "synthetic-resolved-duelist-two",
            chatter_user_name: "synthetic-resolved-duelist-two",
            chatter_user_login: "synthetic-resolved-duelist-two",
            message: { text: "!duel shield" },
            badges: [{ set_id: "broadcaster", id: "1" }]
        });

        t.mock.timers.enable({ apis: ["setTimeout"] });
        try {
            processDuelQueue({
                notify: (message) => resolvedNotifications.push(message),
                serverBoopFn: (...args) => resolvedServerBoopCalls.push(args)
            });
            t.mock.timers.tick(6000);
        } finally {
            t.mock.timers.reset();
        }

        assert.equal(countdownMessages(resolvedNotifications).length, 4);
        assert.equal(resolvedNotifications.filter((message) => message.includes("obliterated")).length, 1);
        assert.equal(resolvedServerBoopCalls.length, 1, "A resolved duel must time out its loser");
        assert.equal(resolvedServerBoopCalls[0][1], 300, "The loser timeout must last five minutes");

        const failureAnnouncements = [];
        let cancelledDuels = false;
        let failedStateEnabled = false;
        const failingState = {
            isEnabled: () => failedStateEnabled,
            setEnabled() {
                failedStateEnabled = true;
                throw new Error("synthetic write failure");
            },
            restoreEnabled(enabled) {
                failedStateEnabled = enabled;
            }
        };
        await handleChatMessage({
            chatter_user_id: "synthetic-broadcaster",
            chatter_user_name: "synthetic-broadcaster",
            chatter_user_login: "synthetic-broadcaster",
            message: { text: "!eventon" },
            badges: [{ set_id: "broadcaster", id: "1" }]
        }, messageHandler, {
            state: failingState,
            cancelDuels: () => { cancelledDuels = true; },
            notify: async (message) => failureAnnouncements.push(message)
        });
        assert.equal(failingState.isEnabled(), false);
        assert.equal(cancelledDuels, false, "A failed write must not cancel duels");
        assert.equal(failureAnnouncements.at(-1), "Event mode could not be changed. Check the bot logs.");

        eventModeState.setEnabled(true);
        await handleChatMessage({
            chatter_user_id: "synthetic-broadcaster",
            chatter_user_name: "synthetic-broadcaster",
            chatter_user_login: "synthetic-broadcaster",
            message: { text: "!duel sword" },
            badges: [{ set_id: "broadcaster", id: "1" }]
        });
        assert.equal(getDuelQueueLength(), 0, "Filtered commands must not reach the duel handler");

        resetStreamerTimezone();
        await handleChatMessage({
            chatter_user_id: "synthetic-broadcaster",
            chatter_user_name: "synthetic-broadcaster",
            chatter_user_login: "synthetic-broadcaster",
            message: { text: "!settimezone Asia/Tokyo" },
            badges: [{ set_id: "broadcaster", id: "1" }]
        });
        assert.equal(getStreamerTimezone(), "Asia/Tokyo", "Allowed commands must reach the message handler");
    } finally {
        resetStreamerTimezone();
        if (closeAuthListener) {
            await closeAuthListener();
        }
        if (previousNodeEnvironment === undefined) {
            delete process.env.NODE_ENV;
        } else {
            process.env.NODE_ENV = previousNodeEnvironment;
        }
        if (previousEventModePath === undefined) {
            delete process.env.EVENT_MODE_PATH;
        } else {
            process.env.EVENT_MODE_PATH = previousEventModePath;
        }
        fs.rmSync(tempDirectory, { recursive: true, force: true });
    }
});

test("Kiara_bot catches rejected chat handler promises", async () => {
    const { handleChatMessage } = await import("../../Kiara_bot.js");
    const handled = await handleChatMessage({}, async () => {
        throw new TypeError("synthetic rejected promise");
    });

    assert.equal(handled, false);
});

test("messageHandler forwards resolved badges in the overlay payload", async () => {
    const {
        getBadgeVersion,
        messageHandler,
        resetBadgeCache,
        setBadgeFetchDefaults,
        websockets
    } = await import("../../Kiara_bot.js");
    const badgeImage = "https://example.test/subscriber-badge.png";
    const sentPayloads = [];
    const connection = {
        readyState: WebSocket.OPEN,
        send(payload) {
            sentPayloads.push(JSON.parse(payload));
        }
    };

    websockets.push(connection);
    resetBadgeCache();
    setBadgeFetchDefaults({
        async channel() {
            return [{ set_id: "subscriber", versions: [{ id: "1", image_url_4x: badgeImage }] }];
        },
        async global() {
            return [];
        }
    });

    try {
        await getBadgeVersion("subscriber", "1");

        await messageHandler({
            chatter_user_id: "synthetic-chatter",
            chatter_user_name: "synthetic-chatter",
            chatter_user_login: "kiawa_bot",
            message: { text: "hello overlay" },
            badges: [
                { set_id: "subscriber", id: "1" },
                { set_id: "unknown", id: "9" }
            ]
        }, { notify: async () => {} });
    } finally {
        websockets.splice(websockets.indexOf(connection), 1);
        setBadgeFetchDefaults();
        resetBadgeCache();
    }

    const overlayMessage = sentPayloads.find((payload) => payload.kiawaAction === "Message");
    assert.ok(overlayMessage, "the overlay must receive the chat message");
    assert.equal(overlayMessage.messageBadges.length, 1, "unknown badge versions must be filtered out");
    assert.equal(overlayMessage.messageBadges[0].image_url_4x, badgeImage);
});
