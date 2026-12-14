import assert from "node:assert/strict";
import test from "node:test";

import { getBadgeVersion, resetBadgeCache } from "../../Kiara_bot.js";

const CHANNEL_IMAGE = "https://example.test/channel-badge.png";
const GLOBAL_IMAGE = "https://example.test/global-badge.png";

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
