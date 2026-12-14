import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { WebSocket } from "ws";

import {
    ensureWebSocketServer,
    sendToAllChatWidgets,
    sweepStaleChatWidgets,
    websockets
} from "../../Kiara_bot.js";

const WAIT_INTERVAL_MS = 10;
const WAIT_TIMEOUT_MS = 2000;

const server = ensureWebSocketServer({ port: 0 });
await once(server, "listening");
const overlayPort = server.address().port;
const openClients = new Set();

test.after(async () => {
    for (const client of openClients) {
        client.close();
    }
    await new Promise((resolve) => server.close(resolve));
});

/**
 * Waits until the predicate holds, or fails the test after a timeout.
 * @param {() => boolean} predicate
 * @param {string} description
 */
async function waitFor(predicate, description) {
    const deadline = Date.now() + WAIT_TIMEOUT_MS;
    while (!predicate()) {
        if (Date.now() > deadline) {
            assert.fail(`timed out waiting for ${description}`);
        }
        await new Promise((resolve) => setTimeout(resolve, WAIT_INTERVAL_MS));
    }
}

/**
 * Connects an overlay client and waits for the handshake to finish.
 * @returns {Promise<WebSocket>}
 */
async function connectClient() {
    const client = new WebSocket(`ws://127.0.0.1:${overlayPort}`);
    openClients.add(client);
    await once(client, "open");
    return client;
}

/**
 * Closes a client and waits until the socket reports the close.
 * @param {WebSocket} client
 */
async function closeClient(client) {
    if (client.readyState === WebSocket.CLOSED) {
        openClients.delete(client);
        return;
    }
    const closed = once(client, "close");
    client.close();
    await closed;
    openClients.delete(client);
}

/**
 * Closes every tracked client and waits for the registry to empty out.
 */
async function resetRegistry() {
    for (const client of [...openClients]) {
        await closeClient(client);
    }
    await waitFor(() => websockets.length === 0, "the overlay registry to empty out");
}

/**
 * Collects parsed broadcast payloads received by a client.
 * @param {WebSocket} client
 * @returns {Array<object>}
 */
function collectMessages(client) {
    const messages = [];
    client.on("message", (raw) => messages.push(JSON.parse(raw.toString())));
    return messages;
}

/**
 * Waits until the registry holds the expected number of overlay clients.
 * @param {number} expectedCount
 */
async function waitForClientCount(expectedCount) {
    await waitFor(
        () => websockets.length === expectedCount,
        `${expectedCount} registered overlay client(s)`
    );
}

test("overlay broadcast reaches every connected client", async () => {
    await resetRegistry();
    const baseCount = websockets.length;
    const firstClient = await connectClient();
    const secondClient = await connectClient();
    await waitForClientCount(baseCount + 2);

    try {
        const firstMessages = collectMessages(firstClient);
        const secondMessages = collectMessages(secondClient);

        sendToAllChatWidgets({ kiawaAction: "Message", message: "shared broadcast" });
        await waitFor(
            () => firstMessages.length === 1 && secondMessages.length === 1,
            "both overlay clients to receive the broadcast"
        );

        assert.deepEqual(firstMessages, [{ kiawaAction: "Message", message: "shared broadcast" }]);
        assert.deepEqual(secondMessages, [{ kiawaAction: "Message", message: "shared broadcast" }]);
    } finally {
        await closeClient(firstClient);
        await closeClient(secondClient);
    }
});

test("a disconnected client leaves the registry and the rest keep receiving", async () => {
    await resetRegistry();
    const baseCount = websockets.length;
    const leavingClient = await connectClient();
    const remainingClient = await connectClient();
    await waitForClientCount(baseCount + 2);

    try {
        const remainingMessages = collectMessages(remainingClient);

        leavingClient.close();
        await once(leavingClient, "close");
        await waitForClientCount(baseCount + 1);

        sendToAllChatWidgets({ kiawaAction: "Message", message: "after disconnect" });
        await waitFor(
            () => remainingMessages.length === 1,
            "the remaining overlay client to receive the broadcast"
        );

        assert.equal(remainingMessages[0].message, "after disconnect");
        assert.equal(websockets.length, baseCount + 1, "the closed client stays out of the registry");
    } finally {
        await closeClient(remainingClient);
    }
});

test("a client socket error drops only that client", async () => {
    await resetRegistry();
    const baseCount = websockets.length;
    const remainingClient = await connectClient();
    const failingClient = await connectClient();
    await waitForClientCount(baseCount + 2);

    const failingServerSocket = websockets[websockets.length - 1];

    try {
        const remainingMessages = collectMessages(remainingClient);

        assert.doesNotThrow(() => {
            failingServerSocket.emit("error", new Error("synthetic transport reset"));
        });
        await waitForClientCount(baseCount + 1);
        assert.ok(
            !websockets.includes(failingServerSocket),
            "the failing client leaves the registry"
        );

        sendToAllChatWidgets({ kiawaAction: "Message", message: "after error" });
        await waitFor(
            () => remainingMessages.length === 1,
            "the surviving overlay client to receive the broadcast"
        );

        assert.equal(remainingMessages[0].message, "after error");
    } finally {
        await closeClient(remainingClient);
        await closeClient(failingClient);
    }
});

test("the heartbeat sweep terminates clients that stop answering pings", async () => {
    await resetRegistry();
    const baseCount = websockets.length;
    const responsiveClient = await connectClient();
    const stalledClient = await connectClient();
    await waitForClientCount(baseCount + 2);

    const responsiveServerSocket = websockets[websockets.length - 2];
    const stalledServerSocket = websockets[websockets.length - 1];

    try {
        const responsiveMessages = collectMessages(responsiveClient);

        stalledServerSocket.removeAllListeners("pong");
        stalledServerSocket.isAlive = false;
        sweepStaleChatWidgets();

        await waitFor(
            () => !websockets.includes(stalledServerSocket),
            "the stalled client to leave the registry"
        );
        assert.ok(
            websockets.includes(responsiveServerSocket),
            "the responsive client stays registered"
        );
        sendToAllChatWidgets({ kiawaAction: "Message", message: "after sweep" });
        await waitFor(
            () => responsiveMessages.length === 1,
            "the responsive client to receive the broadcast"
        );

        assert.equal(responsiveMessages[0].message, "after sweep");
    } finally {
        await closeClient(responsiveClient);
        await closeClient(stalledClient);
    }
});
