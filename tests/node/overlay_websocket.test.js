import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter, once } from "node:events";
import net from "node:net";
import test from "node:test";
import { WebSocket } from "ws";

import {
    ensureWebSocketServer,
    rejectChatWidget,
    resetRejectedOriginLog,
    sendToAllChatWidgets,
    sweepStaleChatWidgets,
    websockets
} from "../../Kiara_bot.js";

const WAIT_INTERVAL_MS = 10;
const WAIT_TIMEOUT_MS = 2000;
const SLOW_BUFFER_BYTES = 8 * 1024 * 1024 + 1;
const OVERSIZED_FRAME_BYTES = 5000;
const LOOPBACK_ORIGIN = "http://127.0.0.1:8081";
const OVERRIDE_ORIGIN = "http://overlay.test:9000";

const openClients = new Set();
let server = ensureWebSocketServer({ port: 0, exitOnServerError: false });
await once(server, "listening");
let overlayPort = server.address().port;

test.after(async () => {
    await stopServer();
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
 * @param {{origin?: string}} [handshake]
 * @returns {Promise<WebSocket>}
 */
async function connectClient(handshake = {}) {
    const options = handshake.origin === undefined ? undefined : { origin: handshake.origin };
    const client = new WebSocket(`ws://127.0.0.1:${overlayPort}`, options);
    openClients.add(client);
    await once(client, "open");
    return client;
}

/**
 * Asserts that the server rejects an upgrade from a foreign origin.
 * @param {string} origin
 */
async function expectRejectedOrigin(origin) {
    resetRejectedOriginLog();
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(" "));
    const client = new WebSocket(`ws://127.0.0.1:${overlayPort}`, { origin });
    try {
        await assert.rejects(once(client, "open"), /Unexpected server response: 403/);
    } finally {
        console.warn = originalWarn;
        client.terminate();
    }
    assert.ok(
        warnings.some((warning) => warning.includes(origin)),
        "the refused origin is logged for the operator"
    );
}

/**
 * Opens a raw TCP connection and sends an upgrade for the given origin without reading the reply.
 * @param {string | null} origin
 * @returns {Promise<net.Socket>}
 */
async function rawUpgrade(origin) {
    const socket = net.connect(overlayPort, "127.0.0.1");
    socket.on("error", () => {});
    await once(socket, "connect");
    socket.write([
        "GET / HTTP/1.1",
        `Host: 127.0.0.1:${overlayPort}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString("base64")}`,
        "Sec-WebSocket-Version: 13",
        ...(origin === null ? [] : [`Origin: ${origin}`]),
        "",
        ""
    ].join("\r\n"));
    return socket;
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
 * Stops the running server and its heartbeat.
 */
async function stopServer() {
    await resetRegistry();
    if (!server) {
        return;
    }
    const current = server;
    server = null;
    const closed = once(current, "close");
    current.close();
    await closed;
}

/**
 * Replaces the running server with one that uses the given options.
 * @param {object} [options]
 */
async function restartServer(options = {}) {
    await stopServer();
    server = ensureWebSocketServer({ port: 0, exitOnServerError: false, ...options });
    await once(server, "listening");
    overlayPort = server.address().port;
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
 * Opens a raw TCP upgrade, then sends one text frame without the client mask bit.
 * @returns {Promise<{socket: net.Socket, closed: Promise<unknown[]>}>}
 */
async function rawUpgradeWithUnmaskedFrame() {
    const socket = net.connect(overlayPort, "127.0.0.1");
    socket.on("error", () => {});
    await once(socket, "connect");
    socket.write([
        "GET / HTTP/1.1",
        `Host: 127.0.0.1:${overlayPort}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString("base64")}`,
        "Sec-WebSocket-Version: 13",
        "",
        ""
    ].join("\r\n"));
    await once(socket, "data");
    const closed = once(socket, "close");
    // RFC 6455 requires client frames to be masked; 0x81 0x02 then "hi" leaves the mask bit clear.
    socket.write(Buffer.from([0x81, 0x02, 0x68, 0x69]));
    return { socket, closed };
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
        await waitFor(
            () => failingClient.readyState === WebSocket.CLOSED,
            "the failing socket to terminate"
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

test("the heartbeat sweep drops a client only after two missed pings", async () => {
    await resetRegistry();
    const responsiveClient = await connectClient();
    const stalledClient = await connectClient();
    await waitForClientCount(2);

    const responsiveServerSocket = websockets[websockets.length - 2];
    const stalledServerSocket = websockets[websockets.length - 1];

    try {
        const responsiveMessages = collectMessages(responsiveClient);
        // The stalled client stops answering pings; the live one keeps the real pong handler.
        stalledServerSocket.removeAllListeners("pong");

        sweepStaleChatWidgets();
        assert.ok(
            websockets.includes(stalledServerSocket),
            "one unanswered ping does not drop the client"
        );
        await waitFor(
            () => responsiveServerSocket.isAlive === true,
            "the live client to answer the first ping"
        );

        sweepStaleChatWidgets();
        await waitFor(
            () => !websockets.includes(stalledServerSocket),
            "the stalled client to leave the registry after the second sweep"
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

test("the default allowlist accepts the dashboard origin, local file sources, and clients with no Origin", async () => {
    await resetRegistry();
    const loopbackClient = await connectClient({ origin: LOOPBACK_ORIGIN });
    const fileClient = await connectClient({ origin: "null" });
    // A script or non-browser client sends no Origin header at all.
    const headerlessClient = await connectClient();
    await waitForClientCount(3);

    try {
        const loopbackMessages = collectMessages(loopbackClient);
        const headerlessMessages = collectMessages(headerlessClient);
        sendToAllChatWidgets({ kiawaAction: "Message", message: "allowlisted" });
        await waitFor(
            () => loopbackMessages.length === 1 && headerlessMessages.length === 1,
            "the allowlisted origins to receive the broadcast"
        );
        assert.equal(loopbackMessages[0].message, "allowlisted");
        assert.equal(headerlessMessages[0].message, "allowlisted");
    } finally {
        await closeClient(loopbackClient);
        await closeClient(fileClient);
        await closeClient(headerlessClient);
    }
});

test("a foreign origin is rejected on the upgrade", async () => {
    await resetRegistry();
    await expectRejectedOrigin("https://evil.example");
});

test("a refused-origin socket that never closes is destroyed", async () => {
    await restartServer({ rejectUpgradeTimeoutMs: 50 });

    try {
        const socket = await rawUpgrade("https://evil.example");
        await once(socket, "data");
        assert.equal(socket.destroyed, false, "the refusal is written before the socket goes away");
        await waitFor(() => socket.destroyed, "the refused socket to be destroyed");
    } finally {
        await restartServer();
    }
});

test("repeated refusals of the same origin log once", async () => {
    resetRejectedOriginLog();
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(" "));
    try {
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const socket = await rawUpgrade("https://evil.example");
            await once(socket, "data");
            socket.destroy();
        }
    } finally {
        console.warn = originalWarn;
    }
    assert.equal(
        warnings.filter((warning) => warning.includes("https://evil.example")).length,
        1,
        "one origin warns once per interval"
    );
});

test("an overlong refused origin is truncated in the log", async () => {
    resetRejectedOriginLog();
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(" "));
    const prefix = "[WebSocket] Rejected upgrade from origin ";
    let socket;
    try {
        socket = await rawUpgrade(`https://evil.example/${"a".repeat(300)}`);
        await once(socket, "data");
    } finally {
        console.warn = originalWarn;
        socket?.destroy();
    }
    const line = warnings.find((warning) => warning.startsWith(prefix));
    assert.ok(line, "the refused origin is logged");
    const loggedOrigin = line.slice(prefix.length);
    assert.equal(loggedOrigin.length, 203, "the log keeps 200 characters and an ellipsis");
    assert.ok(loggedOrigin.endsWith("..."), "the cut is marked");
});

test("the origin allowlist environment override replaces the defaults", async () => {
    const previousOrigins = process.env.OVERLAY_ALLOWED_ORIGINS;
    process.env.OVERLAY_ALLOWED_ORIGINS = OVERRIDE_ORIGIN;
    await restartServer();

    try {
        const overrideClient = await connectClient({ origin: OVERRIDE_ORIGIN });
        try {
            const messages = collectMessages(overrideClient);
            sendToAllChatWidgets({ kiawaAction: "Message", message: "override" });
            await waitFor(
                () => messages.length === 1,
                "the configured origin to receive the broadcast"
            );
        } finally {
            await closeClient(overrideClient);
        }

        await expectRejectedOrigin(LOOPBACK_ORIGIN);
    } finally {
        if (previousOrigins === undefined) {
            delete process.env.OVERLAY_ALLOWED_ORIGINS;
        } else {
            process.env.OVERLAY_ALLOWED_ORIGINS = previousOrigins;
        }
        await restartServer();
    }
});

test("an empty allowlist environment variable rejects every browser origin", async () => {
    const previousOrigins = process.env.OVERLAY_ALLOWED_ORIGINS;
    process.env.OVERLAY_ALLOWED_ORIGINS = "";
    await restartServer();

    try {
        await expectRejectedOrigin(LOOPBACK_ORIGIN);
    } finally {
        if (previousOrigins === undefined) {
            delete process.env.OVERLAY_ALLOWED_ORIGINS;
        } else {
            process.env.OVERLAY_ALLOWED_ORIGINS = previousOrigins;
        }
        await restartServer();
    }
});

test("the wildcard allowlist logs a warning naming what it gives up", async () => {
    const previousOrigins = process.env.OVERLAY_ALLOWED_ORIGINS;
    process.env.OVERLAY_ALLOWED_ORIGINS = "*";
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => {
        warnings.push(args.join(" "));
        originalWarn(...args);
    };

    try {
        await restartServer();
        assert.ok(
            warnings.some((warning) => warning.includes("accepts every origin")),
            "the wildcard is called out at startup"
        );
    } finally {
        console.warn = originalWarn;
        if (previousOrigins === undefined) {
            delete process.env.OVERLAY_ALLOWED_ORIGINS;
        } else {
            process.env.OVERLAY_ALLOWED_ORIGINS = previousOrigins;
        }
        await restartServer();
    }
});

test("allowlist entries are trimmed, deduplicated by form, and matched canonically", async () => {
    const previousOrigins = process.env.OVERLAY_ALLOWED_ORIGINS;
    // A trailing slash, padding, an uppercase scheme, and a trailing host dot all appear here.
    process.env.OVERLAY_ALLOWED_ORIGINS = ` ${OVERRIDE_ORIGIN.toUpperCase()}/ , http://localhost.:8081`;
    await restartServer();

    try {
        const overrideClient = await connectClient({ origin: OVERRIDE_ORIGIN });
        const dottedClient = await connectClient({ origin: "http://localhost:8081" });
        await waitForClientCount(2);

        try {
            const messages = collectMessages(overrideClient);
            sendToAllChatWidgets({ kiawaAction: "Message", message: "normalized" });
            await waitFor(
                () => messages.length === 1,
                "the normalized origin to receive the broadcast"
            );
        } finally {
            await closeClient(overrideClient);
            await closeClient(dottedClient);
        }
    } finally {
        if (previousOrigins === undefined) {
            delete process.env.OVERLAY_ALLOWED_ORIGINS;
        } else {
            process.env.OVERLAY_ALLOWED_ORIGINS = previousOrigins;
        }
        await restartServer();
    }
});

test("connections beyond the client cap are rejected without disturbing the rest", async () => {
    await restartServer({ maxClients: 2 });

    try {
        const firstClient = await connectClient();
        const secondClient = await connectClient();
        await waitForClientCount(2);

        const thirdClient = new WebSocket(`ws://127.0.0.1:${overlayPort}`);
        thirdClient.on("error", () => {});
        let thirdCloseCode = null;
        thirdClient.on("close", (code) => {
            thirdCloseCode = code;
        });

        try {
            const secondMessages = collectMessages(secondClient);
            await waitFor(() => thirdCloseCode !== null, "the excess client to be turned away");
            assert.equal(thirdCloseCode, 1013, "the excess client is turned away with try-again-later");
            assert.equal(websockets.length, 2, "the cap keeps the registry at its limit");
            assert.equal(
                thirdClient.readyState,
                WebSocket.CLOSED,
                "the refused socket is closed, not just unregistered"
            );

            sendToAllChatWidgets({ kiawaAction: "Message", message: "still full" });
            await waitFor(
                () => secondMessages.length === 1,
                "the accepted clients to keep receiving the broadcast"
            );
        } finally {
            await closeClient(firstClient);
            await closeClient(secondClient);
            thirdClient.terminate();
        }
    } finally {
        await restartServer();
    }
});

test("a refused client sending an invalid frame does not crash the server", async () => {
    await restartServer({ maxClients: 2 });

    try {
        const firstClient = await connectClient();
        const secondClient = await connectClient();
        await waitForClientCount(2);

        const { closed } = await rawUpgradeWithUnmaskedFrame();
        await closed;
        assert.equal(websockets.length, 2, "a refused client never joins the registry");

        await closeClient(secondClient);
        await waitForClientCount(1);

        const laterClient = await connectClient();
        try {
            const laterMessages = collectMessages(laterClient);
            sendToAllChatWidgets({ kiawaAction: "Message", message: "server survived" });
            await waitFor(
                () => laterMessages.length === 1,
                "the server to keep broadcasting after the invalid frame"
            );
            assert.equal(laterMessages[0].message, "server survived");
            assert.equal(firstClient.readyState, WebSocket.OPEN);
        } finally {
            await closeClient(laterClient);
            await closeClient(firstClient);
        }
    } finally {
        await restartServer();
    }
});

test("a refused client that ignores the close handshake is terminated", async () => {
    const refused = new EventEmitter();
    refused.readyState = WebSocket.OPEN;
    refused.close = () => {};
    let terminated = false;
    refused.terminate = () => {
        terminated = true;
    };

    rejectChatWidget(refused, 0);
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.equal(terminated, true, "a stalled rejection is terminated");
});

test("a refused client that completes the close handshake is left alone", async () => {
    const refused = new EventEmitter();
    refused.readyState = WebSocket.OPEN;
    refused.close = () => {
        refused.readyState = WebSocket.CLOSED;
        refused.emit("close");
    };
    let terminated = false;
    refused.terminate = () => {
        terminated = true;
    };

    rejectChatWidget(refused, 1000);
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.equal(terminated, false, "a prompt rejection is not terminated");
});

test("an oversized client frame closes the connection", async () => {
    await resetRegistry();
    const client = await connectClient();
    client.on("error", () => {});
    let closeCode = null;
    client.on("close", (code) => {
        closeCode = code;
    });

    try {
        client.send("x".repeat(OVERSIZED_FRAME_BYTES));
        await waitFor(() => closeCode !== null, "the oversized frame to close the connection");
        assert.equal(closeCode, 1009, "the frame cap closes with message-too-big");
        await waitForClientCount(0);
    } finally {
        await closeClient(client);
    }
});

test("a client that stops draining is terminated on the next broadcast", async () => {
    await resetRegistry();
    const survivorClient = await connectClient();
    const slowClient = await connectClient();
    await waitForClientCount(2);

    const slowServerSocket = websockets[websockets.length - 1];

    try {
        const survivorMessages = collectMessages(survivorClient);
        Object.defineProperty(slowServerSocket, "bufferedAmount", {
            value: SLOW_BUFFER_BYTES,
            configurable: true
        });

        sendToAllChatWidgets({ kiawaAction: "Message", message: "after backpressure" });
        await waitFor(
            () => survivorMessages.length === 1,
            "the draining client to receive the broadcast"
        );

        assert.ok(
            !websockets.includes(slowServerSocket),
            "the slow client leaves the registry"
        );
        assert.equal(slowClient.readyState, WebSocket.CLOSED, "the slow socket is terminated");
    } finally {
        await closeClient(survivorClient);
        await closeClient(slowClient);
    }
});

test("a bind failure is reported and the next call recreates the server", async () => {
    await stopServer();
    assert.equal(server, null);

    const blocker = net.createServer();
    await new Promise((resolve) => blocker.listen(0, resolve));
    const blockedPort = blocker.address().port;

    const failingServer = ensureWebSocketServer({ port: blockedPort, exitOnServerError: false });
    let bindError;
    try {
        [bindError] = await once(failingServer, "error");
    } finally {
        await new Promise((resolve) => blocker.close(resolve));
        const closed = once(failingServer, "close");
        failingServer.close();
        await closed;
    }

    assert.match(bindError.message, /EADDRINUSE/i);

    server = ensureWebSocketServer({ port: 0, exitOnServerError: false });
    assert.notEqual(server, failingServer, "a closed server is not reused");
    await once(server, "listening");
    overlayPort = server.address().port;

    const client = await connectClient();
    try {
        const messages = collectMessages(client);
        sendToAllChatWidgets({ kiawaAction: "Message", message: "after rebind" });
        await waitFor(() => messages.length === 1, "the recreated server to broadcast");
        assert.equal(messages[0].message, "after rebind");
    } finally {
        await closeClient(client);
    }
});
