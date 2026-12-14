import assert from "node:assert/strict";
import test from "node:test";

import axios from "axios";

const BROADCASTER_ID = "synthetic-broadcaster-id";
process.env.BROADCASTER_ID = BROADCASTER_ID;

const {
    apiGetRequest,
    authPipeline,
    getBadgeVersion,
    resetBadgeCache,
    setBadgeFetchDefaults,
    setBadgeApiGetRequest,
    BADGE_CACHE_TTL_MS,
    BADGE_RETRY_MIN_INTERVAL_MS,
    BADGE_STALE_WARNING_MS,
    BADGE_REQUEST_TIMEOUT_MS
} = await import("../../Kiara_bot.js");

const CHANNEL_IMAGE = "https://example.test/channel-badge.png";
const GLOBAL_IMAGE = "https://example.test/global-badge.png";
const UPDATED_IMAGE = "https://example.test/updated-badge.png";

function createClock(start = 1000) {
    let current = start;
    return {
        now: () => current,
        advance(milliseconds) {
            current += milliseconds;
        }
    };
}

const flushBackground = () => new Promise((resolve) => setImmediate(resolve));

function createFetchers({ channel = [], global = [] } = {}) {
    const calls = { channel: 0, global: 0 };
    return {
        calls,
        fetchers: {
            async channel() {
                calls.channel += 1;
                return channel;
            },
            async global() {
                calls.global += 1;
                return global;
            }
        }
    };
}

test("channel badges win over global badges for a colliding set and version", async () => {
    resetBadgeCache();
    const { fetchers } = createFetchers({
        channel: [{ set_id: "subscriber", versions: [{ id: "1", image_url_4x: CHANNEL_IMAGE }] }],
        global: [{ set_id: "subscriber", versions: [{ id: "1", image_url_4x: GLOBAL_IMAGE }] }]
    });

    const version = await getBadgeVersion("subscriber", "1", fetchers);

    assert.equal(version.image_url_4x, CHANNEL_IMAGE);
});

test("global badge versions resolve when the channel set lacks the version", async () => {
    resetBadgeCache();
    const { fetchers } = createFetchers({
        channel: [{ set_id: "subscriber", versions: [{ id: "1", image_url_4x: CHANNEL_IMAGE }] }],
        global: [{ set_id: "subscriber", versions: [{ id: "0", image_url_4x: GLOBAL_IMAGE }] }]
    });

    const version = await getBadgeVersion("subscriber", "0", fetchers);

    assert.equal(version.image_url_4x, GLOBAL_IMAGE);
});

test("channel-only and global-only badges resolve by scope", async () => {
    resetBadgeCache();
    const { fetchers } = createFetchers({
        channel: [{ set_id: "channel-custom", versions: [{ id: "1", image_url_4x: CHANNEL_IMAGE }] }],
        global: [{ set_id: "global-custom", versions: [{ id: "1", image_url_4x: GLOBAL_IMAGE }] }]
    });

    assert.equal((await getBadgeVersion("channel-custom", "1", fetchers)).image_url_4x, CHANNEL_IMAGE);
    assert.equal((await getBadgeVersion("global-custom", "1", fetchers)).image_url_4x, GLOBAL_IMAGE);
});

test("unknown badge versions resolve to undefined", async () => {
    resetBadgeCache();
    const { fetchers } = createFetchers();

    assert.equal(await getBadgeVersion("subscriber", "1", fetchers), undefined);
});

test("badge scopes load once and stay cached", async () => {
    resetBadgeCache();
    const { calls, fetchers } = createFetchers({
        channel: [{ set_id: "subscriber", versions: [{ id: "1", image_url_4x: CHANNEL_IMAGE }] }],
        global: [{ set_id: "subscriber", versions: [{ id: "0", image_url_4x: GLOBAL_IMAGE }] }]
    });

    await getBadgeVersion("subscriber", "1", fetchers);
    await getBadgeVersion("subscriber", "0", fetchers);

    assert.equal(calls.channel, 1);
    assert.equal(calls.global, 1);
});

test("concurrent lookups share one badge load", async () => {
    resetBadgeCache();
    const { calls, fetchers } = createFetchers({
        channel: [{ set_id: "subscriber", versions: [{ id: "1", image_url_4x: CHANNEL_IMAGE }] }],
        global: [{ set_id: "subscriber", versions: [{ id: "0", image_url_4x: GLOBAL_IMAGE }] }]
    });

    const [channelVersion, globalVersion] = await Promise.all([
        getBadgeVersion("subscriber", "1", fetchers),
        getBadgeVersion("subscriber", "0", fetchers)
    ]);

    assert.equal(channelVersion.image_url_4x, CHANNEL_IMAGE);
    assert.equal(globalVersion.image_url_4x, GLOBAL_IMAGE);
    assert.equal(calls.channel, 1);
    assert.equal(calls.global, 1);
});

test("cached badges reload once the TTL elapses", async () => {
    resetBadgeCache();
    const clock = createClock();
    let currentImage = CHANNEL_IMAGE;
    const calls = { channel: 0 };
    const options = {
        now: clock.now,
        async channel() {
            calls.channel += 1;
            return [{ set_id: "subscriber", versions: [{ id: "1", image_url_4x: currentImage }] }];
        },
        global: async () => []
    };

    assert.equal((await getBadgeVersion("subscriber", "1", options)).image_url_4x, CHANNEL_IMAGE);

    currentImage = UPDATED_IMAGE;
    clock.advance(BADGE_CACHE_TTL_MS - 1);
    assert.equal((await getBadgeVersion("subscriber", "1", options)).image_url_4x, CHANNEL_IMAGE);
    assert.equal(calls.channel, 1);

    clock.advance(1);
    assert.equal((await getBadgeVersion("subscriber", "1", options)).image_url_4x, CHANNEL_IMAGE);
    await flushBackground();
    assert.equal((await getBadgeVersion("subscriber", "1", options)).image_url_4x, UPDATED_IMAGE);
    assert.equal(calls.channel, 2);
});

test("a warm lookup resolves while the refresh is still pending", { timeout: 1000 }, async () => {
    resetBadgeCache();
    const clock = createClock();
    let hanging = false;
    let releaseRefresh;
    const options = {
        now: clock.now,
        async channel() {
            if (!hanging) {
                return [{ set_id: "subscriber", versions: [{ id: "1", image_url_4x: CHANNEL_IMAGE }] }];
            }
            return new Promise((resolve) => {
                releaseRefresh = () => resolve([
                    { set_id: "subscriber", versions: [{ id: "1", image_url_4x: UPDATED_IMAGE }] }
                ]);
            });
        },
        global: async () => []
    };

    await getBadgeVersion("subscriber", "1", options);
    hanging = true;
    clock.advance(BADGE_CACHE_TTL_MS);

    const staleVersion = await getBadgeVersion("subscriber", "1", options);
    assert.equal(staleVersion.image_url_4x, CHANNEL_IMAGE);

    releaseRefresh();
    await flushBackground();
    assert.equal((await getBadgeVersion("subscriber", "1", options)).image_url_4x, UPDATED_IMAGE);
});

test("freshness is measured from load completion", async () => {
    resetBadgeCache();
    const clock = createClock();
    let calls = 0;
    const options = {
        now: clock.now,
        async channel() {
            calls += 1;
            if (calls === 1) {
                // the first load takes a full TTL to finish
                clock.advance(BADGE_CACHE_TTL_MS);
            }
            return [{ set_id: "subscriber", versions: [{ id: "1", image_url_4x: CHANNEL_IMAGE }] }];
        },
        global: async () => []
    };

    await getBadgeVersion("subscriber", "1", options);
    assert.equal(calls, 1);

    clock.advance(BADGE_CACHE_TTL_MS - 1);
    assert.equal((await getBadgeVersion("subscriber", "1", options)).image_url_4x, CHANNEL_IMAGE);
    assert.equal(calls, 1);

    clock.advance(1);
    assert.equal((await getBadgeVersion("subscriber", "1", options)).image_url_4x, CHANNEL_IMAGE);
    await flushBackground();
    assert.equal(calls, 2);
});

test("failed refreshes report snapshot age and reset after recovery", async () => {
    resetBadgeCache();
    const clock = createClock();
    let failing = false;
    const options = {
        now: clock.now,
        async channel() {
            if (failing) {
                throw new Error("badge endpoint down");
            }
            return [{ set_id: "subscriber", versions: [{ id: "1", image_url_4x: CHANNEL_IMAGE }] }];
        },
        global: async () => []
    };

    await getBadgeVersion("subscriber", "1", options);
    failing = true;
    const originalLog = console.log;
    const logs = [];
    console.log = (...args) => logs.push(args.join(" "));

    const refreshLogs = () => logs.filter((line) => line.startsWith("Badge refresh failed"));

    try {
        clock.advance(BADGE_CACHE_TTL_MS);
        await getBadgeVersion("subscriber", "1", options);
        await flushBackground();

        clock.advance(BADGE_RETRY_MIN_INTERVAL_MS);
        await getBadgeVersion("subscriber", "1", options);
        await flushBackground();

        clock.advance(BADGE_STALE_WARNING_MS);
        await getBadgeVersion("subscriber", "1", options);
        await flushBackground();

        clock.advance(BADGE_RETRY_MIN_INTERVAL_MS);
        await getBadgeVersion("subscriber", "1", options);
        await flushBackground();

        assert.deepEqual(refreshLogs(), [
            "Badge refresh failed (1 in a row, snapshot age 300000 ms): Error: badge endpoint down",
            "Badge refresh failed (2 in a row, snapshot age 330000 ms): Error: badge endpoint down",
            "Badge refresh failed (3 in a row, snapshot age 2130000 ms): Error: badge endpoint down",
            "Badge refresh failed (4 in a row, snapshot age 2160000 ms): Error: badge endpoint down"
        ]);
        assert.equal(logs.filter((line) => line.includes("older than")).length, 1);

        // a successful refresh resets both the count and the warning
        failing = false;
        clock.advance(BADGE_RETRY_MIN_INTERVAL_MS);
        await getBadgeVersion("subscriber", "1", options);
        await flushBackground();

        // a second outage restarts the count and warns again
        failing = true;
        clock.advance(BADGE_CACHE_TTL_MS + BADGE_STALE_WARNING_MS);
        await getBadgeVersion("subscriber", "1", options);
        await flushBackground();

        assert.deepEqual(refreshLogs(), [
            "Badge refresh failed (1 in a row, snapshot age 300000 ms): Error: badge endpoint down",
            "Badge refresh failed (2 in a row, snapshot age 330000 ms): Error: badge endpoint down",
            "Badge refresh failed (3 in a row, snapshot age 2130000 ms): Error: badge endpoint down",
            "Badge refresh failed (4 in a row, snapshot age 2160000 ms): Error: badge endpoint down",
            "Badge refresh failed (1 in a row, snapshot age 2100000 ms): Error: badge endpoint down"
        ]);
        assert.equal(logs.filter((line) => line.includes("older than")).length, 2);
    } finally {
        console.log = originalLog;
        resetBadgeCache();
    }
});

test("failed badge loads retry at the minimum interval", async () => {
    resetBadgeCache();
    const clock = createClock();
    let calls = 0;
    const options = {
        now: clock.now,
        async channel() {
            calls += 1;
            if (calls === 1) {
                throw new Error("badge endpoint down");
            }
            return [{ set_id: "subscriber", versions: [{ id: "1", image_url_4x: CHANNEL_IMAGE }] }];
        },
        global: async () => []
    };

    assert.equal(await getBadgeVersion("subscriber", "1", options), undefined);
    assert.equal(await getBadgeVersion("subscriber", "1", options), undefined);
    assert.equal(calls, 1);

    clock.advance(BADGE_RETRY_MIN_INTERVAL_MS);
    assert.equal((await getBadgeVersion("subscriber", "1", options)).image_url_4x, CHANNEL_IMAGE);
    assert.equal(calls, 2);
});

test("a failed refresh keeps serving the cached badge and paces retries", async () => {
    resetBadgeCache();
    const clock = createClock();
    let failing = false;
    let calls = 0;
    const options = {
        now: clock.now,
        async channel() {
            calls += 1;
            if (failing) {
                throw new Error("badge endpoint down");
            }
            return [{ set_id: "subscriber", versions: [{ id: "1", image_url_4x: CHANNEL_IMAGE }] }];
        },
        global: async () => []
    };

    await getBadgeVersion("subscriber", "1", options);
    failing = true;
    clock.advance(BADGE_CACHE_TTL_MS);

    assert.equal((await getBadgeVersion("subscriber", "1", options)).image_url_4x, CHANNEL_IMAGE);
    assert.equal(calls, 2);
    await flushBackground();

    assert.equal((await getBadgeVersion("subscriber", "1", options)).image_url_4x, CHANNEL_IMAGE);
    assert.equal(calls, 2);
    await flushBackground();

    clock.advance(BADGE_RETRY_MIN_INTERVAL_MS);
    assert.equal((await getBadgeVersion("subscriber", "1", options)).image_url_4x, CHANNEL_IMAGE);
    await flushBackground();
    assert.equal(calls, 3);
});

test("a reset fences an in-flight badge load", async () => {
    resetBadgeCache();
    let releaseChannel;
    const pending = getBadgeVersion("subscriber", "1", {
        now: () => 1000,
        channel: () => new Promise((resolve) => {
            releaseChannel = () => resolve([
                { set_id: "subscriber", versions: [{ id: "1", image_url_4x: CHANNEL_IMAGE }] }
            ]);
        }),
        global: async () => []
    });

    resetBadgeCache();
    releaseChannel();
    assert.equal(await pending, undefined);

    const { calls, fetchers } = createFetchers({
        channel: [{ set_id: "subscriber", versions: [{ id: "1", image_url_4x: UPDATED_IMAGE }] }]
    });
    assert.equal((await getBadgeVersion("subscriber", "1", fetchers)).image_url_4x, UPDATED_IMAGE);
    assert.equal(calls.channel, 1);
});

test("duration constants keep their documented values", () => {
    assert.equal(BADGE_CACHE_TTL_MS, 5 * 60 * 1000);
    assert.equal(BADGE_RETRY_MIN_INTERVAL_MS, 30 * 1000);
    assert.equal(BADGE_STALE_WARNING_MS, 30 * 60 * 1000);
    assert.equal(BADGE_REQUEST_TIMEOUT_MS, 10 * 1000);
});

test("a global fetch failure leaves no cache and retries both scopes", async () => {
    resetBadgeCache();
    const clock = createClock();
    let channelCalls = 0;
    let globalCalls = 0;
    const options = {
        now: clock.now,
        async channel() {
            channelCalls += 1;
            return [{ set_id: "subscriber", versions: [{ id: "1", image_url_4x: CHANNEL_IMAGE }] }];
        },
        async global() {
            globalCalls += 1;
            if (globalCalls === 1) {
                throw new Error("global endpoint down");
            }
            return [];
        }
    };

    assert.equal(await getBadgeVersion("subscriber", "1", options), undefined);
    // the resolved channel scope must not count as a completed load
    assert.equal(await getBadgeVersion("subscriber", "1", options), undefined);
    assert.equal(channelCalls, 1);

    clock.advance(BADGE_RETRY_MIN_INTERVAL_MS);
    assert.equal((await getBadgeVersion("subscriber", "1", options)).image_url_4x, CHANNEL_IMAGE);
    assert.equal(channelCalls, 2);
    assert.equal(globalCalls, 2);
});

test("default fetchers receive the broadcaster ID", async () => {
    resetBadgeCache();
    const calls = [];
    setBadgeFetchDefaults({
        async channel(...args) {
            calls.push(["channel", ...args]);
            return [{ set_id: "subscriber", versions: [{ id: "1", image_url_4x: CHANNEL_IMAGE }] }];
        },
        async global(...args) {
            calls.push(["global", ...args]);
            return [];
        }
    });

    try {
        const version = await getBadgeVersion("subscriber", "1", { now: () => 1000 });

        assert.equal(version.image_url_4x, CHANNEL_IMAGE);
        const channelCall = calls.find((call) => call[0] === "channel");
        const globalCall = calls.find((call) => call[0] === "global");
        assert.ok(channelCall, "the channel fetcher must run");
        assert.ok(globalCall, "the global fetcher must run");
        assert.equal(channelCall[1], BROADCASTER_ID);
        assert.equal(typeof channelCall[1], "string");
    } finally {
        setBadgeFetchDefaults();
        resetBadgeCache();
    }
});

test("badge fetch wrappers request their own endpoints and unwrap the response", async () => {
    resetBadgeCache();
    setBadgeFetchDefaults();
    const requests = [];
    setBadgeApiGetRequest(async (method, parameters, timeoutMs) => {
        requests.push([method, parameters, timeoutMs]);
        if (method === "chat/badges") {
            return { data: [{ set_id: "subscriber", versions: [{ id: "1", image_url_4x: CHANNEL_IMAGE }] }] };
        }
        return { data: [] };
    });

    try {
        const version = await getBadgeVersion("subscriber", "1", { now: () => 1000 });
        assert.equal(version.image_url_4x, CHANNEL_IMAGE);
    } finally {
        setBadgeApiGetRequest();
        resetBadgeCache();
    }

    assert.deepEqual(requests, [
        ["chat/badges", { broadcaster_id: BROADCASTER_ID }, BADGE_REQUEST_TIMEOUT_MS],
        ["chat/badges/global", undefined, BADGE_REQUEST_TIMEOUT_MS]
    ]);
});

test("the badge timeout reaches the axios transport", async () => {
    resetBadgeCache();
    setBadgeFetchDefaults();
    const originalGet = axios.get;
    const previousReady = authPipeline.broadcasterAuthReady;
    const configs = [];
    axios.get = async (url, config) => {
        configs.push({ url, config });
        return { data: { data: [] } };
    };
    authPipeline.broadcasterAuthReady = true;

    try {
        await getBadgeVersion("subscriber", "1", { now: () => 1000 });
        // a non-badge request must stay unbounded
        await apiGetRequest("users", { login: "synthetic" });
    } finally {
        axios.get = originalGet;
        authPipeline.broadcasterAuthReady = previousReady;
        resetBadgeCache();
    }

    assert.equal(configs.length, 3);
    assert.equal(configs[0].config.timeout, BADGE_REQUEST_TIMEOUT_MS);
    assert.equal(configs[1].config.timeout, BADGE_REQUEST_TIMEOUT_MS);
    assert.equal("timeout" in configs[2].config, false);
});

test("a rejected wrapper request leaves no cached scope", async () => {
    resetBadgeCache();
    setBadgeFetchDefaults();
    const clock = createClock();
    let failing = true;
    let channelCalls = 0;
    setBadgeApiGetRequest(async (method) => {
        channelCalls += 1;
        if (failing) {
            throw new Error("network down");
        }
        if (method === "chat/badges") {
            return { data: [{ set_id: "subscriber", versions: [{ id: "1", image_url_4x: CHANNEL_IMAGE }] }] };
        }
        return { data: [] };
    });

    try {
        assert.equal(await getBadgeVersion("subscriber", "1", { now: clock.now }), undefined);

        failing = false;
        assert.equal(await getBadgeVersion("subscriber", "1", { now: clock.now }), undefined);
        assert.equal(channelCalls, 1);

        clock.advance(BADGE_RETRY_MIN_INTERVAL_MS);
        assert.equal((await getBadgeVersion("subscriber", "1", { now: clock.now })).image_url_4x, CHANNEL_IMAGE);
    } finally {
        setBadgeApiGetRequest();
        resetBadgeCache();
    }
});

