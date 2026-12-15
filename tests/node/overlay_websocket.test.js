import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter, once } from "node:events";
import { readFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import test from "node:test";
import { JSDOM } from "jsdom";
import { WebSocket } from "ws";

import { DEFAULT_OVERLAY_PORT, OVERLAY_PORT_PLACEHOLDER } from "../../webserver/ports.js";

import {
    ensureWebSocketServer,
    messageHandler,
    rejectChatWidget,
    resetBadgeCache,
    resetRejectedOriginLog,
    sendToAllChatWidgets,
    setBadgeFetchDefaults,
    sweepStaleChatWidgets,
    websockets
} from "../../Kiara_bot.js";

const WAIT_INTERVAL_MS = 10;
const WAIT_TIMEOUT_MS = 2000;
const SLOW_BUFFER_BYTES = 8 * 1024 * 1024 + 1;
const OVERSIZED_FRAME_BYTES = 5000;
const LOOPBACK_ORIGIN = "http://127.0.0.1:8081";
const OVERRIDE_ORIGIN = "http://overlay.test:9000";
const REFUSED_ORIGIN = "https://evil.example";
const CHATWIDGET_PATH = new URL("../../webserver/www/chatwidget.html", import.meta.url);
// Floor for the page's terminal exit fallback delay. Mirrors DEFAULT_MESSAGE_EXIT_DURATION_MS;
// the fallback margin stays unpinned so it can be retuned in the source alone.
const DEFAULT_MESSAGE_EXIT_DURATION_MS = 200;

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
 * Waits two timer turns, which is enough for a pending 0 ms timer to have fired.
 * A fixed sleep is not synchronization; two ordered timers are.
 */
async function nextTimers() {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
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
    // The stalled client is registered first, so it sits mid-registry when it is dropped.
    const stalledClient = await connectClient();
    const responsiveClient = await connectClient();
    await waitForClientCount(2);

    const stalledServerSocket = websockets[websockets.length - 2];
    const responsiveServerSocket = websockets[websockets.length - 1];

    try {
        const responsiveMessages = collectMessages(responsiveClient);
        // The stalled client stops answering pings; the live one keeps the real pong handler.
        stalledServerSocket.removeAllListeners("pong");

        sweepStaleChatWidgets();
        assert.ok(
            websockets.includes(stalledServerSocket),
            "one unanswered ping does not drop the client"
        );
        assert.equal(stalledServerSocket.isAlive, false, "the stalled client is marked");
        await waitFor(
            () => responsiveServerSocket.isAlive === true,
            "the live client to answer the first ping"
        );

        sweepStaleChatWidgets();
        assert.equal(
            responsiveServerSocket.isAlive,
            false,
            "the client after the dropped one is still pinged in the same sweep"
        );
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

test("the configured heartbeat interval fires without a manual sweep", async () => {
    await restartServer({ heartbeatIntervalMs: 20 });

    try {
        // No Origin header and no pong answers: the raw socket cannot keep the connection alive.
        const silentSocket = await rawUpgrade(null);
        // Reading lets the FIN be processed, so the close is observable.
        silentSocket.resume();
        const closed = once(silentSocket, "close");
        await waitForClientCount(1);
        await waitFor(
            () => websockets.length === 0,
            "the interval sweep to drop the silent client"
        );
        await closed;
    } finally {
        await restartServer();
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
    await restartServer({ originLogIntervalMs: 20 });
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(" "));
    const refusals = () => warnings.filter((warning) => warning.includes(REFUSED_ORIGIN));
    const refuse = async () => {
        const socket = await rawUpgrade(REFUSED_ORIGIN);
        await once(socket, "data");
        socket.destroy();
    };
    try {
        await refuse();
        await refuse();
        await refuse();
        assert.equal(refusals().length, 1, "one origin warns once inside the interval");

        const intervalStart = Date.now();
        await waitFor(
            () => Date.now() - intervalStart >= 30,
            "the warning interval to pass"
        );

        await refuse();
        assert.equal(refusals().length, 2, "a refusal after the interval logs again");
        assert.match(refusals()[1], /repeated 3 more times/, "the repeats are counted");

        await refuse();
        assert.equal(refusals().length, 2, "the counter starts over after reporting");
    } finally {
        console.warn = originalWarn;
        await restartServer();
    }
});

test("the refused-origin table evicts the oldest entry at the cap", async () => {
    resetRejectedOriginLog();
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(" "));
    const firstOrigin = "https://origin-0.test";
    const refusals = () => warnings.filter((warning) => warning.includes(firstOrigin));
    const refuse = async (origin) => {
        const socket = await rawUpgrade(origin);
        await once(socket, "data");
        socket.destroy();
    };
    try {
        for (let index = 0; index < 129; index += 1) {
            await refuse(`https://origin-${index}.test`);
        }
        assert.equal(refusals().length, 1, "the first origin warned on sight");

        await refuse(firstOrigin);
        assert.equal(
            refusals().length,
            2,
            "the evicted origin warns again instead of staying suppressed"
        );
    } finally {
        console.warn = originalWarn;
    }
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

test("the allowedOrigins option narrows the allowlist for that server", async () => {
    await restartServer({ allowedOrigins: ["http://options.test:4444"] });

    try {
        const client = await connectClient({ origin: "http://options.test:4444" });
        try {
            const messages = collectMessages(client);
            sendToAllChatWidgets({ kiawaAction: "Message", message: "option origin" });
            await waitFor(() => messages.length === 1, "the option origin to receive the broadcast");
        } finally {
            await closeClient(client);
        }

        await expectRejectedOrigin(LOOPBACK_ORIGIN);
    } finally {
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

test("the wildcard allowlist accepts an unlisted origin and says so", async () => {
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

        const wildcardClient = await connectClient({ origin: "https://wildcard.test" });
        try {
            const messages = collectMessages(wildcardClient);
            sendToAllChatWidgets({ kiawaAction: "Message", message: "wildcard" });
            await waitFor(
                () => messages.length === 1,
                "the unlisted origin to receive the broadcast under the wildcard"
            );
            assert.equal(messages[0].message, "wildcard");
        } finally {
            await closeClient(wildcardClient);
        }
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

test("an unparseable allowlist entry survives into the log and matches nothing else", async () => {
    const previousOrigins = process.env.OVERLAY_ALLOWED_ORIGINS;
    // Neither of these is a parsable URL; both must be kept verbatim so the typo stays visible.
    process.env.OVERLAY_ALLOWED_ORIGINS = "gw.example, http://a b";
    const infos = [];
    const originalInfo = console.info;
    console.info = (...args) => infos.push(args.join(" "));

    try {
        await restartServer();
        const allowlistLine = infos.find((line) => line.includes("Overlay origin allowlist"));
        assert.ok(allowlistLine, "the allowlist is logged at startup");
        assert.ok(allowlistLine.includes("gw.example"), "the unparseable entry is kept, not swallowed");
        assert.ok(allowlistLine.includes("http://a b"), "the unparseable entry with a space is kept");

        // A well-formed origin is not silently matched by the typo.
        await expectRejectedOrigin("https://gw.example");
    } finally {
        console.info = originalInfo;
        if (previousOrigins === undefined) {
            delete process.env.OVERLAY_ALLOWED_ORIGINS;
        } else {
            process.env.OVERLAY_ALLOWED_ORIGINS = previousOrigins;
        }
        await restartServer();
    }
});

test("a plain HTTP request to the overlay port answers 426 and an upgrade still works", async () => {
    await resetRegistry();
    const response = await new Promise((resolve, reject) => {
        http.get({ host: "127.0.0.1", port: overlayPort, path: "/" }, resolve).on("error", reject);
    });
    const body = await new Promise((resolve, reject) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
            text += chunk;
        });
        response.on("end", () => resolve(text));
        response.on("error", reject);
    });

    assert.equal(response.statusCode, 426, "a plain request is told to upgrade");
    assert.match(body, /only accepts WebSocket upgrades/i, "the body states the requirement");

    const client = await connectClient();
    try {
        const messages = collectMessages(client);
        sendToAllChatWidgets({ kiawaAction: "Message", message: "after 426" });
        await waitFor(() => messages.length === 1, "an upgrade to succeed after the plain request");
    } finally {
        await closeClient(client);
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
    await nextTimers();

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

    rejectChatWidget(refused, 0);
    await nextTimers();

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

test("the maxPayload option can be lowered below the default", async () => {
    await restartServer({ maxPayload: 3 * 1024 });
    const client = await connectClient();
    client.on("error", () => {});
    let closeCode = null;
    client.on("close", (code) => {
        closeCode = code;
    });

    try {
        client.send("x".repeat(OVERSIZED_FRAME_BYTES));
        await waitFor(() => closeCode !== null, "the frame above the lower cap to close");
        assert.equal(closeCode, 1009, "the option cap closes with message-too-big");
        await waitForClientCount(0);
    } finally {
        await closeClient(client);
        await restartServer();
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

test("the maxBufferedBytes option lands on each new connection", async () => {
    await restartServer({ maxBufferedBytes: 1 });
    const client = await connectClient();
    const serverSocket = websockets[websockets.length - 1];

    try {
        assert.equal(
            serverSocket.maxBufferedBytes,
            1,
            "the option is stored on the connection, not the module"
        );
        // The default 8 MiB would keep this client on two bytes of buffer.
        Object.defineProperty(serverSocket, "bufferedAmount", {
            value: 2,
            configurable: true
        });
        sendToAllChatWidgets({ kiawaAction: "Message", message: "over the option limit" });
        await waitFor(
            () => !websockets.includes(serverSocket),
            "the low option threshold to drop the client"
        );
    } finally {
        await closeClient(client);
        await restartServer();
    }
});

test("a chat message reaches a rendered overlay page", async () => {
    await resetRegistry();
    resetBadgeCache();
    setBadgeFetchDefaults({ channel: async () => [], global: async () => [] });

    // The page builds this itself from location and the injected overlay port.
    const requestedUrls = [];
    const template = await readFile(CHATWIDGET_PATH, "utf8");
    assert.ok(
        template.includes(OVERLAY_PORT_PLACEHOLDER),
        "the page leaves the port to the dashboard instead of hardcoding it"
    );
    // The dashboard does the same substitution when it serves this page.
    const page = template.replaceAll(OVERLAY_PORT_PLACEHOLDER, String(DEFAULT_OVERLAY_PORT));
    const dom = new JSDOM(page, {
        runScripts: "dangerously",
        url: `http://127.0.0.1:${overlayPort}/chatwidget`,
        beforeParse(window) {
            // Keep what the page asked for, then point the socket at this test's server.
            window.WebSocket = class extends WebSocket {
                constructor(url) {
                    requestedUrls.push(String(url));
                    super(`ws://127.0.0.1:${overlayPort}`);
                }
            };
            window.console = { log() {}, error: console.error, warn: console.warn };
        }
    });

    try {
        await waitForClientCount(1);
        assert.equal(
            new URL(requestedUrls[0]).origin,
            `ws://127.0.0.1:${DEFAULT_OVERLAY_PORT}`,
            "the page connects to its own host on the overlay port"
        );
        await messageHandler({
            chatter_user_id: "synthetic-chatter",
            chatter_user_name: "synthetic-chatter",
            chatter_user_login: "kiawa_bot",
            color: null,
            message_id: "synthetic-message",
            message: {
                text: "hello overlay",
                fragments: [{ type: "text", text: "hello overlay" }]
            },
            badges: []
        }, { notify: async () => {} });

        const document = dom.window.document;
        await waitFor(
            () => document.querySelectorAll(".chat-message-body").length === 1,
            "the page to render the message"
        );
        assert.equal(
            document.querySelector(".chat-message-body").textContent,
            "hello overlay",
            "the message text is rendered"
        );
        assert.equal(
            document.querySelector(".chat-message-username").textContent,
            "synthetic-chatter:",
            "the chatter name is rendered"
        );
    } finally {
        for (const connection of [...websockets]) {
            connection.close();
        }
        dom.window.close();
        setBadgeFetchDefaults();
        resetBadgeCache();
        await waitForClientCount(0);
    }
});

let messageSequence = 0;

const CHANNEL_BADGE_IMAGE = "https://example.test/channel-tier.png";
const GLOBAL_BADGE_IMAGE = "https://example.test/global-tier.png";
const EMOTE_ID = "25";
const EMOTE_URL = `https://static-cdn.jtvnw.net/emoticons/v2/${EMOTE_ID}/default/light/3.0`;

/**
 * Asserts that one node comes before another in document order, ignoring wrappers.
 * @param {Element} earlier
 * @param {Element} later
 * @param {string} description
 */
function assertPrecedes(earlier, later, description) {
    const { Node } = earlier.ownerDocument.defaultView;
    assert.ok(
        earlier.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING,
        description
    );
}


test("a channel badge tier outranks a colliding global badge in the overlay", async () => {
    resetBadgeCache();
    setBadgeFetchDefaults({
        channel: async () => [
            { set_id: "subscriber", versions: [{ id: "1", image_url_4x: CHANNEL_BADGE_IMAGE }] }
        ],
        global: async () => [
            { set_id: "subscriber", versions: [{ id: "1", image_url_4x: GLOBAL_BADGE_IMAGE }] }
        ]
    });
    const page = await openOverlayPage();

    try {
        await messageHandler({
            chatter_user_id: "badge-chatter",
            chatter_user_name: "badge-chatter",
            chatter_user_login: "kiawa_bot",
            color: null,
            message_id: "badge-message",
            message: { text: "tier", fragments: [{ type: "text", text: "tier" }] },
            badges: [{ set_id: "subscriber", id: "1" }]
        }, { notify: async () => {} });

        await waitFor(
            () => page.document.querySelectorAll(".chat-message-header .badges").length === 1,
            "the badge to render"
        );
        const badge = page.document.querySelector(".chat-message-header .badges");
        assert.equal(
            badge.getAttribute("src"),
            CHANNEL_BADGE_IMAGE,
            "the channel tier wins over the colliding global tier"
        );
        const header = page.document.querySelector(".chat-message-header");
        const username = header.querySelector(".chat-message-username");
        assertPrecedes(badge, username, "the badge precedes the username");
    } finally {
        setBadgeFetchDefaults();
        resetBadgeCache();
        await closeOverlayPage(page);
    }
});

test("badges keep the tag order through the handler", async () => {
    const firstImage = "https://example.test/first-badge.png";
    const secondImage = "https://example.test/second-badge.png";
    resetBadgeCache();
    setBadgeFetchDefaults({
        channel: async () => [
            { set_id: "subscriber", versions: [{ id: "1", image_url_4x: firstImage }] },
            { set_id: "premium", versions: [{ id: "2", image_url_4x: secondImage }] }
        ],
        global: async () => []
    });
    const page = await openOverlayPage();
    try {
        await messageHandler({
            chatter_user_id: "order-chatter",
            chatter_user_name: "order-chatter",
            chatter_user_login: "kiawa_bot",
            color: null,
            message_id: "order-message",
            message: { text: "order", fragments: [{ type: "text", text: "order" }] },
            badges: [
                { set_id: "subscriber", id: "1" },
                { set_id: "premium", id: "2" }
            ]
        }, { notify: async () => {} });

        await waitFor(
            () => page.document.querySelectorAll(".chat-message-header .badges").length === 2,
            "both badges to render"
        );
        const header = page.document.querySelector(".chat-message-header");
        const badges = [...header.querySelectorAll(".badges")];
        assert.deepEqual(
            badges.map((badge) => badge.getAttribute("src")),
            [firstImage, secondImage],
            "the resolver keeps the order of the tag list"
        );
        assert.deepEqual(
            badges.map((badge) => badge.getAttribute("alt")),
            ["", ""],
            "badge images stay out of the text alternative"
        );
        const username = header.querySelector(".chat-message-username");
        assertPrecedes(badges[0], badges[1], "the first tag stays ahead of the second");
        assertPrecedes(badges[1], username, "the username follows both badges");
    } finally {
        setBadgeFetchDefaults();
        resetBadgeCache();
        await closeOverlayPage(page);
    }
});

test("a global emote fragment renders the Twitch emote image", async () => {
    const page = await openOverlayPage();
    try {
        renderMessage(page.dom.window, {
            fragments: [
                { type: "text", text: "kappa " },
                { type: "emote", text: "Kappa", emote: { id: EMOTE_ID } },
                { type: "text", text: " kappa" }
            ]
        });

        const body = page.document.querySelector(".chat-message-body");
        const emote = body.querySelector("img.emote");
        assert.ok(emote, "the emote is rendered as an image");
        assert.equal(emote.getAttribute("src"), EMOTE_URL, "the image uses the Twitch CDN URL");
        assert.equal(
            body.textContent,
            "kappa  kappa",
            "the emote code does not repeat as text"
        );
        assert.equal(
            body.childNodes[1],
            emote,
            "the emote keeps its position between the text fragments"
        );
        assert.equal(emote.classList.contains("emote-big"), false, "a plain emote stays small");
    } finally {
        await closeOverlayPage(page);
    }
});

test("a gigantified emote redeem enlarges the rendered emote", async () => {
    const page = await openOverlayPage();
    try {
        renderMessage(page.dom.window, {
            messageType: "power_ups_gigantified_emote",
            fragments: [{ type: "emote", text: "Kappa", emote: { id: EMOTE_ID } }]
        });

        const emote = page.document.querySelector(".chat-message-body img.emote");
        assert.ok(emote, "the emote is rendered");
        assert.ok(
            emote.classList.contains("emote-big"),
            "the gigantified message type adds the large class"
        );
    } finally {
        await closeOverlayPage(page);
    }
});

test("unicode text renders unchanged and markup stays escaped", async () => {
    const page = await openOverlayPage();
    try {
        renderMessage(page.dom.window, { text: "kauai 🌺 <b>cut" });

        const body = page.document.querySelector(".chat-message-body");
        assert.equal(body.textContent, "kauai 🌺 <b>cut", "the unicode emoji survives rendering");
        assert.equal(
            body.innerHTML,
            "kauai 🌺 &lt;b&gt;cut",
            "the angle brackets stay escaped"
        );
        assert.equal(
            body.querySelectorAll("b").length,
            0,
            "the parsed message holds no live element"
        );
    } finally {
        await closeOverlayPage(page);
    }
});

/**
 * Renders the overlay page in jsdom with animation durations short enough for tests.
 * @param {{speed?: string, exitSpeed?: string}} [durations]
 * @returns {Promise<{dom: JSDOM, document: Document, chatMessages: HTMLElement}>}
 */
async function openOverlayPage(durations = {}) {
    const { speed = "1ms", exitSpeed = "1ms" } = durations;
    const template = await readFile(CHATWIDGET_PATH, "utf8");
    const page = template.replaceAll(OVERLAY_PORT_PLACEHOLDER, String(DEFAULT_OVERLAY_PORT));
    const dom = new JSDOM(page, {
        runScripts: "dangerously",
        url: `http://127.0.0.1:${overlayPort}/chatwidget`,
        beforeParse(window) {
            window.WebSocket = class extends WebSocket {
                constructor() {
                    super(`ws://127.0.0.1:${overlayPort}`);
                }
            };
            window.console = { log() {}, error: console.error, warn: console.warn };
        }
    });
    const document = dom.window.document;
    const chatMessages = document.getElementById("chat-messages");
    // The page resolves these properties before it picks a fallback timer, so an inline
    // override here drives the timers exactly as a stylesheet change would.
    chatMessages.style.setProperty("--animation-speed", speed);
    chatMessages.style.setProperty("--animation-exit-speed", exitSpeed);
    await waitForClientCount(1);
    return { dom, document, chatMessages };
}

/**
 * Appends one message through the page's own renderer.
 * @param {import("jsdom").DOMWindow} window
 * @param {{
 *     id?: string,
 *     userID?: string,
 *     text?: string,
 *     fragments?: object[],
 *     badges?: object[],
 *     messageType?: string
 * }} [message]
 * @returns {string} the message ID
 */
function renderMessage(window, message = {}) {
    messageSequence += 1;
    const id = message.id ?? `message-${messageSequence}`;
    const userID = message.userID ?? "synthetic-chatter";
    const text = message.text ?? "hello overlay";
    const fragments = message.fragments ?? [{ type: "text", text }];
    window.addMessage({
        chatter_user_id: userID,
        color: null,
        message_id: id,
        message_type: message.messageType,
        message: { fragments }
    }, "synthetic-chatter", text, message.badges ?? []);
    return id;
}

/**
 * Closes the page and every overlay socket it opened.
 * @param {{dom: JSDOM}} page
 */
async function closeOverlayPage(page) {
    for (const connection of [...websockets]) {
        connection.close();
    }
    page.dom.window.close();
    await waitForClientCount(0);
}

/**
 * Records the delay of every setTimeout the page schedules while the callback runs.
 * @param {import("jsdom").DOMWindow} window
 * @param {() => void} start
 * @returns {number[]}
 */
function recordTimerDelays(window, start) {
    const delays = [];
    const realSetTimeout = window.setTimeout;
    window.setTimeout = (callback, delay, ...args) => {
        delays.push(delay);
        return realSetTimeout(callback, delay, ...args);
    };
    try {
        start();
    } finally {
        window.setTimeout = realSetTimeout;
    }
    return delays;
}

/**
 * Makes the computed transition duration unreadable for one element, leaving the
 * raw custom property as the only source. Restores the lookup when the test ends.
 * @param {import("jsdom").DOMWindow} window
 * @param {HTMLElement} element
 * @returns {() => void}
 */
function hideComputedTransitionDuration(window, element) {
    const realGetComputedStyle = window.getComputedStyle.bind(window);
    window.getComputedStyle = (target) => {
        const style = realGetComputedStyle(target);
        if (target !== element) {
            return style;
        }
        return new Proxy(style, {
            get(inner, property) {
                if (property === "transitionDuration") {
                    return "normal";
                }
                const value = Reflect.get(inner, property, inner);
                return typeof value === "function" ? value.bind(inner) : value;
            }
        });
    };
    return () => {
        window.getComputedStyle = realGetComputedStyle;
    };
}

/**
 * Asserts one fallback timer was scheduled at or after the resolved exit duration.
 * The page adds its own cushion, so this pins the resolved floor and a close ceiling
 * instead of the internal margin.
 * @param {number[]} delays
 * @param {number} resolvedDurationMs
 */
function assertFallbackDelay(delays, resolvedDurationMs) {
    assert.equal(delays.length, 1, "exactly one fallback timer is scheduled");
    assert.ok(Number.isFinite(delays[0]), "the fallback delay is a finite number");
    assert.ok(
        delays[0] >= resolvedDurationMs,
        `the fallback waits the resolved ${resolvedDurationMs} ms, not a shorter source`
    );
    assert.ok(
        delays[0] < resolvedDurationMs + 250,
        `the fallback does not wait far past the resolved ${resolvedDurationMs} ms`
    );
}

test("an incoming message starts its entry animation in the same task", async () => {
    const page = await openOverlayPage();
    try {
        renderMessage(page.dom.window, { id: "entry" });

        const message = page.document.querySelector(".chat-message");
        assert.ok(message, "the message is appended");
        assert.ok(
            message.classList.contains("chat-message-visible"),
            "the visible class lands without waiting for a timer"
        );
    } finally {
        await closeOverlayPage(page);
    }
});

test("a deleted message animates out before it is removed", async () => {
    const page = await openOverlayPage({ exitSpeed: "60ms" });
    try {
        const messageID = renderMessage(page.dom.window);
        const message = page.document.querySelector(".chat-message");

        page.dom.window.handleMessageDelete({ message_id: messageID });

        assert.ok(
            message.classList.contains("chat-message-exiting"),
            "the message is marked as leaving"
        );
        assert.ok(message.isConnected, "the node survives the start of the exit");
        await waitFor(() => !message.isConnected, "the message to be removed after the exit");
    } finally {
        await closeOverlayPage(page);
    }
});

test("a second delete during the exit does not restart the removal", async () => {
    const page = await openOverlayPage({ exitSpeed: "60ms" });
    try {
        const messageID = renderMessage(page.dom.window);
        const message = page.document.querySelector(".chat-message");
        const removals = [];
        const removeMessage = message.remove.bind(message);
        message.remove = () => {
            removals.push(Date.now());
            removeMessage();
        };

        page.dom.window.handleMessageDelete({ message_id: messageID });
        page.dom.window.handleMessageDelete({ message_id: messageID });

        assert.ok(message.isConnected, "the duplicate delete leaves the node to finish its exit");
        await waitFor(() => !message.isConnected, "the message to be removed once");
        assert.equal(removals.length, 1, "the duplicate delete does not re-register the removal");
    } finally {
        await closeOverlayPage(page);
    }
});

test("a transition end from a child does not remove the row mid-exit", async () => {
    const page = await openOverlayPage({ exitSpeed: "5000ms" });
    try {
        const messageID = renderMessage(page.dom.window);
        const message = page.document.querySelector(".chat-message");
        const inner = message.querySelector(".chat-message-inner");

        page.dom.window.handleMessageDelete({ message_id: messageID });
        inner.dispatchEvent(new page.dom.window.TransitionEvent("transitionend", {
            bubbles: true,
            propertyName: "opacity"
        }));

        assert.ok(message.isConnected, "the child event is ignored");

        message.dispatchEvent(new page.dom.window.TransitionEvent("transitionend", {
            bubbles: true,
            propertyName: "grid-template-rows"
        }));
        await waitFor(() => !message.isConnected, "the row's own event to remove it");
    } finally {
        await closeOverlayPage(page);
    }
});

test("ban, timeout, and warn exit every row of the affected user", async () => {
    const page = await openOverlayPage({ exitSpeed: "5000ms" });
    try {
        const actions = [
            { action: "ban", userID: "banned-user" },
            { action: "timeout", userID: "timed-out-user" },
            { action: "warn", userID: "warned-user" }
        ];
        for (const { userID } of actions) {
            renderMessage(page.dom.window, { userID });
            renderMessage(page.dom.window, { userID });
        }
        renderMessage(page.dom.window, { userID: "survivor" });

        for (const { action, userID } of actions) {
            page.dom.window.handleModAction({ action, [action]: { user_id: userID } });
        }

        for (const { userID } of actions) {
            assert.equal(
                page.document.querySelectorAll(
                    `.chat-message[userID="${userID}"].chat-message-exiting`
                ).length,
                2,
                `both rows of ${userID} exit`
            );
        }
        assert.equal(
            page.document.querySelectorAll('.chat-message[userID="survivor"].chat-message-exiting')
                .length,
            0,
            "the untouched user keeps its row"
        );
    } finally {
        await closeOverlayPage(page);
    }
});

test("transitionend removes the message without waiting for the fallback", async () => {
    // Longer than the waitFor timeout, so only the event can finish the removal in time.
    const page = await openOverlayPage({ exitSpeed: "5000ms" });
    try {
        const messageID = renderMessage(page.dom.window);
        const message = page.document.querySelector(".chat-message");

        page.dom.window.handleMessageDelete({ message_id: messageID });
        message.dispatchEvent(new page.dom.window.TransitionEvent("transitionend", {
            bubbles: true,
            propertyName: "grid-template-rows"
        }));

        await waitFor(() => !message.isConnected, "the transition end to remove the message");
    } finally {
        await closeOverlayPage(page);
    }
});

test("a zero exit duration removes a deleted message promptly", async () => {
    const page = await openOverlayPage({ exitSpeed: "0ms" });
    try {
        const messageID = renderMessage(page.dom.window);
        const message = page.document.querySelector(".chat-message");

        page.dom.window.handleMessageDelete({ message_id: messageID });

        assert.ok(message.classList.contains("chat-message-exiting"), "the exit still runs");
        await waitFor(() => !message.isConnected, "the message to be removed without motion");
    } finally {
        await closeOverlayPage(page);
    }
});

test("the message cap exits the oldest live message and skips one already exiting", async () => {
    const page = await openOverlayPage({ exitSpeed: "5000ms" });
    try {
        const oldestID = renderMessage(page.dom.window);
        for (let index = 1; index < 30; index += 1) {
            renderMessage(page.dom.window);
        }
        assert.equal(page.chatMessages.children.length, 30, "the cap allows 30 messages");

        // The 31st message pushes the oldest out.
        renderMessage(page.dom.window);
        const oldest = page.document.querySelector(`.chat-message[messageID="${oldestID}"]`);
        assert.ok(oldest.classList.contains("chat-message-exiting"), "the oldest message exits");
        assert.equal(
            page.document.querySelectorAll(".chat-message-exiting").length,
            1,
            "only the oldest message exits"
        );

        // A message still exiting must not be picked again while it collapses.
        renderMessage(page.dom.window);
        assert.equal(
            page.document.querySelectorAll(".chat-message-exiting").length,
            2,
            "the next oldest message exits instead of the one in flight"
        );
        assert.ok(oldest.isConnected, "the first exiting message is left to finish");
        assert.equal(
            page.chatMessages.children.length,
            32,
            "the cap counts live messages, not exiting ones"
        );
    } finally {
        await closeOverlayPage(page);
    }
});

test("the overlay stylesheet ships the motion contract", async () => {
    const template = await readFile(CHATWIDGET_PATH, "utf8");

    assert.ok(template.includes("--animation-distance"), "the travel distance is a property");
    assert.ok(template.includes("--animation-exit-speed"), "the exit speed is a property");
    assert.ok(
        template.includes("transition-duration: var(--animation-exit-speed)"),
        "the collapse runs at the exit speed, not the entry speed"
    );
    assert.ok(
        template.includes("void newMessage.offsetHeight"),
        "the entry start frame is forced instead of timed"
    );
    assert.ok(
        !template.includes("setTimeout(() => newMessage"),
        "no timer gates the entry class"
    );
});

test("the default layout points both states at its own keyframes", async () => {
    const template = await readFile(CHATWIDGET_PATH, "utf8");
    const dom = new JSDOM(template);
    try {
        const rules = [...dom.window.document.styleSheets[0].cssRules];
        const ruleFor = (selector) => rules.find((rule) => rule.selectorText === selector);
        const keyframesNamed = (name) => rules.find((rule) => rule.name === name);

        const states = [
            {
                selector: ".chat-message.chat-message-visible .chat-message-inner",
                keyframes: "chat-message-enter",
                duration: "var(--animation-speed)",
                transforms: ["translateY(var(--animation-distance))", "translateY(0px)"],
                opacities: ["0", "1"]
            },
            {
                selector: ".chat-message.chat-message-exiting .chat-message-inner",
                keyframes: "chat-message-exit",
                duration: "var(--animation-exit-speed)",
                transforms: ["translateY(0px)", "translateY(var(--animation-distance))"],
                opacities: ["1", "0"]
            }
        ];
        for (const { selector, keyframes, duration, transforms, opacities } of states) {
            const overrideRule = ruleFor(selector);
            assert.ok(overrideRule, `the default override for ${selector} exists`);
            const animation = overrideRule.style.getPropertyValue("animation");
            assert.equal(
                animation.split(" ")[0],
                keyframes,
                `${selector} animates with ${keyframes}`
            );
            assert.ok(animation.includes(duration), `${selector} runs at ${duration}`);
            assert.ok(animation.endsWith("both"), `${selector} holds its end frame`);

            const keyframeRule = keyframesNamed(keyframes);
            assert.ok(keyframeRule, `${keyframes} is defined at the top level`);
            const frames = [...keyframeRule.cssRules];
            assert.deepEqual(
                frames.map((frame) => frame.keyText),
                ["0%", "100%"],
                `${keyframes} carries both ends`
            );
            for (const [index, frame] of frames.entries()) {
                assert.equal(
                    frame.style.transform,
                    transforms[index],
                    `${keyframes} slides by the declared distance`
                );
                assert.equal(
                    frame.style.opacity,
                    opacities[index],
                    `${keyframes} fades from ${opacities[0]} to ${opacities[1]}`
                );
            }
        }
    } finally {
        dom.window.close();
    }
});

test("the horizontal layout points both states at its own keyframes", async () => {
    const template = await readFile(CHATWIDGET_PATH, "utf8");
    const dom = new JSDOM(template);
    try {
        const document = dom.window.document;
        const mediaRule = findMediaRule(document, "min-aspect-ratio");
        assert.ok(mediaRule, "a horizontal layout query exists");
        const ruleFor = (selector) => [...mediaRule.cssRules]
            .find((rule) => rule.selectorText === selector);
        const keyframesNamed = (name) => [...mediaRule.cssRules]
            .find((rule) => rule.name === name);

        const overridePairs = [
            {
                selector: ".chat-message.chat-message-visible .chat-message-inner",
                keyframes: "chat-message-enter-horizontal"
            },
            {
                selector: ".chat-message.chat-message-exiting .chat-message-inner",
                keyframes: "chat-message-exit-horizontal"
            }
        ];
        for (const { selector, keyframes } of overridePairs) {
            const overrideRule = ruleFor(selector);
            assert.ok(overrideRule, `the horizontal override for ${selector} exists`);
            assert.equal(
                overrideRule.style.animationName,
                keyframes,
                `${selector} uses ${keyframes}`
            );
            assert.ok(keyframesNamed(keyframes), `${keyframes} is defined in the query`);
        }
    } finally {
        dom.window.close();
    }
});

test("a calc() exit duration reaches the fallback at the resolved length", async () => {
    const page = await openOverlayPage({ exitSpeed: "calc(900ms)" });
    try {
        const messageID = renderMessage(page.dom.window);
        const message = page.document.querySelector(".chat-message");

        const delays = recordTimerDelays(page.dom.window, () => {
            page.dom.window.handleMessageDelete({ message_id: messageID });
        });

        // A duration taken from the default constant would schedule 300 ms instead.
        assertFallbackDelay(delays, 900);
        await waitFor(() => !message.isConnected, "the calc() duration to finish");
    } finally {
        await closeOverlayPage(page);
    }
});

test("a seconds exit duration is scaled to milliseconds", async () => {
    const page = await openOverlayPage({ exitSpeed: "calc(0.4s)" });
    try {
        const messageID = renderMessage(page.dom.window);
        const message = page.document.querySelector(".chat-message");

        const delays = recordTimerDelays(page.dom.window, () => {
            page.dom.window.handleMessageDelete({ message_id: messageID });
        });

        // A millisecond reading of "0.4s" (0.4 ms) falls below this floor.
        assertFallbackDelay(delays, 400);
        await waitFor(() => !message.isConnected, "the seconds duration to finish");
    } finally {
        await closeOverlayPage(page);
    }
});

test("an unreadable computed duration falls back to the exit property", async () => {
    const page = await openOverlayPage({ exitSpeed: "600ms" });
    try {
        const messageID = renderMessage(page.dom.window);
        const message = page.document.querySelector(".chat-message");
        const restoreLookup = hideComputedTransitionDuration(page.dom.window, message);

        try {
            const delays = recordTimerDelays(page.dom.window, () => {
                page.dom.window.handleMessageDelete({ message_id: messageID });
            });

            // The 200 ms terminal default would fall below this floor.
            assertFallbackDelay(delays, 600);
            await waitFor(() => !message.isConnected, "the fallback to finish");
        } finally {
            restoreLookup();
        }
    } finally {
        await closeOverlayPage(page);
    }
});

test("the longest duration in a list wins", async () => {
    const page = await openOverlayPage({ exitSpeed: "100ms, 400ms" });
    try {
        const messageID = renderMessage(page.dom.window);
        const message = page.document.querySelector(".chat-message");

        const delays = recordTimerDelays(page.dom.window, () => {
            page.dom.window.handleMessageDelete({ message_id: messageID });
        });

        // The first entry would fall below this floor.
        assertFallbackDelay(delays, 400);
        await waitFor(() => !message.isConnected, "the longest duration to finish");
    } finally {
        await closeOverlayPage(page);
    }
});

test("an unparsable duration everywhere still schedules the default", async () => {
    const page = await openOverlayPage({ exitSpeed: "normal" });
    try {
        const messageID = renderMessage(page.dom.window);
        const message = page.document.querySelector(".chat-message");
        const restoreLookup = hideComputedTransitionDuration(page.dom.window, message);

        try {
            const delays = recordTimerDelays(page.dom.window, () => {
                page.dom.window.handleMessageDelete({ message_id: messageID });
            });

            // Without the terminal default the delay computes to NaN and fires at once.
            assertFallbackDelay(delays, DEFAULT_MESSAGE_EXIT_DURATION_MS);
            await waitFor(() => !message.isConnected, "the default to finish");
        } finally {
            restoreLookup();
        }
    } finally {
        await closeOverlayPage(page);
    }
});

/**
 * Finds the top-level media rule whose condition contains the given fragment.
 * @param {Document} document
 * @param {string} conditionFragment
 * @returns {CSSMediaRule | undefined}
 */
function findMediaRule(document, conditionFragment) {
    for (const sheet of document.styleSheets) {
        for (const rule of sheet.cssRules) {
            if (rule.conditionText?.includes(conditionFragment)) {
                return rule;
            }
        }
    }
    return undefined;
}

test("the reduced motion rule targets the duration container and stops the motion", async () => {
    const page = await openOverlayPage({ speed: "5000ms", exitSpeed: "5000ms" });
    try {
        const mediaRule = findMediaRule(page.document, "prefers-reduced-motion");
        assert.ok(mediaRule, "a reduced motion query exists");
        const reducedMotionRule = [...mediaRule.cssRules]
            .find((rule) => rule.selectorText === "#chat-messages");
        assert.ok(
            reducedMotionRule,
            "the query targets the element that declares both durations"
        );
        for (const property of ["--animation-speed", "--animation-exit-speed"]) {
            assert.equal(
                reducedMotionRule.style.getPropertyValue(property).trim(),
                "0ms",
                `${property} is zeroed`
            );
        }

        // Apply the rule's own declarations, then delete. Only the query can drop the
        // 5000 ms baseline to zero.
        for (const property of ["--animation-speed", "--animation-exit-speed"]) {
            page.chatMessages.style.setProperty(
                property,
                reducedMotionRule.style.getPropertyValue(property)
            );
        }
        const messageID = renderMessage(page.dom.window);
        const message = page.document.querySelector(".chat-message");
        const delays = recordTimerDelays(page.dom.window, () => {
            page.dom.window.handleMessageDelete({ message_id: messageID });
        });

        // The zero branch skips the margin, so the exact value is meaningful here.
        assert.deepEqual(delays, [0], "the resolved exit duration is zero, not the baseline");
        await waitFor(() => !message.isConnected, "the message to be removed without motion");
    } finally {
        await closeOverlayPage(page);
    }
});

test("a directly opened overlay page falls back to loopback and the default port", async () => {
    await resetRegistry();
    const template = await readFile(CHATWIDGET_PATH, "utf8");
    // No substitution and no hostname, exactly what a file URL gives.
    assert.ok(template.includes(OVERLAY_PORT_PLACEHOLDER), "the raw file is the unsubstituted template");
    const requestedUrls = [];
    const dom = new JSDOM(template, {
        runScripts: "dangerously",
        url: "file:///C:/overlay/chatwidget.html",
        beforeParse(window) {
            window.WebSocket = class extends WebSocket {
                constructor(url) {
                    requestedUrls.push(String(url));
                    super(`ws://127.0.0.1:${overlayPort}`);
                }
            };
            window.console = { log() {}, error: console.error, warn: console.warn };
        }
    });

    try {
        await waitFor(() => requestedUrls.length > 0, "the page to attempt a connection");
        assert.equal(
            new URL(requestedUrls[0]).origin,
            `ws://127.0.0.1:${DEFAULT_OVERLAY_PORT}`,
            "a file-opened page dials loopback on the default overlay port"
        );
        await waitForClientCount(1);
    } finally {
        for (const connection of [...websockets]) {
            connection.close();
        }
        dom.window.close();
        await waitForClientCount(0);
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

test("the listener falls back to the default overlay port", async (context) => {
    const probe = net.createServer();
    try {
        await new Promise((resolve, reject) => {
            probe.once("error", reject);
            probe.listen(DEFAULT_OVERLAY_PORT, resolve);
        });
    } catch (error) {
        if (error.code !== "EADDRINUSE") {
            throw error;
        }
        context.skip(`port ${DEFAULT_OVERLAY_PORT} is already in use`);
        return;
    }
    await new Promise((resolve) => probe.close(resolve));

    // No port option, so the listener has to use the shared default.
    await restartServer({ port: undefined });

    try {
        assert.equal(
            server.address().port,
            DEFAULT_OVERLAY_PORT,
            "the listener default is the same constant the page receives"
        );
        const client = await connectClient();
        try {
            const messages = collectMessages(client);
            sendToAllChatWidgets({ kiawaAction: "Message", message: "on the default port" });
            await waitFor(() => messages.length === 1, "a client on the default port to receive");
        } finally {
            await closeClient(client);
        }
    } finally {
        await restartServer();
    }
});
