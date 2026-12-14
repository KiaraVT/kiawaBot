import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const APP_URL = pathToFileURL(fileURLToPath(new URL("../../site/app.js", import.meta.url))).href;
const SELECTORS = [
    "#quote-list",
    "#quote-empty",
    "#result-count",
    "#load-status",
    "#retry",
    "#query",
    "#quote-count",
    "#viewer-count",
    "#current-list",
    "#best-list",
    "#generated-at"
];

let loadCount = 0;
const originalError = console.error;

function createElement(tagName) {
    return {
        tagName: tagName.toUpperCase(),
        children: [],
        attributes: new Map(),
        className: "",
        hidden: false,
        textContent: "",
        dateTime: "",
        value: "",
        listeners: new Map(),
        append(...nodes) {
            this.children.push(...nodes);
        },
        replaceChildren(...nodes) {
            this.children = nodes;
        },
        setAttribute(name, value) {
            this.attributes.set(name, String(value));
        },
        addEventListener(type, handler) {
            const handlers = this.listeners.get(type) || [];
            handlers.push(handler);
            this.listeners.set(type, handlers);
        },
        dispatch(type) {
            for (const handler of this.listeners.get(type) || []) {
                handler({ type });
            }
        }
    };
}

function snapshotFixture(overrides = {}) {
    return {
        version: 1,
        generatedAt: "2026-12-13T00:00:00.000Z",
        quotes: [
            { id: 1, text: "oldest line", speaker: "alice" },
            { id: 2, text: "middle line", speaker: null },
            { id: 3, text: "newest line", speaker: "bob" }
        ],
        stats: {
            quoteCount: 3,
            streaks: {
                trackedViewers: 2345,
                topCurrent: [
                    { rank: 1, displayName: "alice", streak: 4 },
                    { rank: 2, displayName: "bob", streak: 1 }
                ],
                topBest: [{ rank: 1, displayName: "carol", bestStreak: 12 }]
            }
        },
        ...overrides
    };
}

async function flush() {
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
}

function captureErrors(t) {
    const logged = [];
    console.error = (value) => logged.push(value);
    t.after(() => {
        console.error = originalError;
    });
    return logged;
}

function stubElements() {
    const elements = new Map();
    for (const selector of SELECTORS) {
        elements.set(selector, createElement("div"));
    }
    return elements;
}

function installDocument(elements, fetchImpl) {
    globalThis.document = {
        querySelector(selector) {
            return elements.get(selector) || null;
        },
        createElement
    };
    globalThis.fetch = fetchImpl;
}

/**
 * Load the real client script against a stub document.
 * @param {{ snapshot?: object, response?: () => Promise<object> }} options
 */
async function loadApp(options = {}) {
    const elements = stubElements();
    const fetchImpl = options.response || (async () => ({ ok: true, json: async () => options.snapshot }));
    installDocument(elements, fetchImpl);
    loadCount += 1;
    await import(`${APP_URL}?case=${loadCount}`);
    await flush();
    return elements;
}

// Import once at module load to read the debounce delay, then discard the run.
const BOOT = stubElements();
installDocument(BOOT, async () => ({ ok: true, json: async () => ({}) }));
const { LIVE_DELAY_MS } = await import(APP_URL);
await flush();
unload();

function unload() {
    delete globalThis.document;
    delete globalThis.fetch;
}

function quoteItems(elements) {
    return elements.get("#quote-list").children;
}

function attributions(elements) {
    return quoteItems(elements).map((item) => {
        const attribution = item.children.find((child) => child.className === "attribution");
        return attribution ? attribution.textContent : null;
    });
}

function quoteTexts(elements) {
    return quoteItems(elements).map((item) =>
        item.children
            .filter((child) => child.className !== "attribution")
            .map((child) => child.textContent)
            .join("")
    );
}

function boardField(elements, selector, className) {
    return elements
        .get(selector)
        .children.map((item) => item.children.find((child) => child.className === className).textContent);
}

function boardRanks(elements, selector) {
    return boardField(elements, selector, "rank");
}

function boardNames(elements, selector) {
    return boardField(elements, selector, "name");
}

function boardValues(elements, selector) {
    return boardField(elements, selector, "value");
}

test.afterEach(unload);

test("renders quotes newest first with attribution and counts", async () => {
    const elements = await loadApp({ snapshot: snapshotFixture() });

    assert.deepEqual(quoteTexts(elements), ["newest line", "middle line", "oldest line"]);
    assert.deepEqual(attributions(elements), ["bob", "Unattributed quote", "alice"]);
    assert.equal(elements.get("#quote-count").textContent, "3");
    assert.equal(elements.get("#viewer-count").textContent, "2,345");
    assert.equal(elements.get("#result-count").textContent, "3 quotes");
    assert.equal(elements.get("#quote-empty").hidden, true);
    assert.equal(elements.get("#load-status").hidden, true);
    assert.equal(elements.get("#retry").hidden, true);
    assert.equal(elements.get("#generated-at").dateTime, "2026-12-13T00:00:00.000Z");
    assert.deepEqual(boardRanks(elements, "#current-list"), ["1.", "2."]);
    assert.deepEqual(boardNames(elements, "#current-list"), ["alice", "bob"]);
    assert.deepEqual(boardValues(elements, "#current-list"), ["4 days", "1 day"]);
    assert.deepEqual(boardNames(elements, "#best-list"), ["carol"]);
    assert.deepEqual(boardValues(elements, "#best-list"), ["12 days"]);
});

test("hides the rank prefix from assistive technology", async () => {
    const elements = await loadApp({ snapshot: snapshotFixture() });
    const rank = elements.get("#current-list").children[0].children[0];
    assert.equal(rank.attributes.get("aria-hidden"), "true");
    assert.equal(rank.textContent, "1.");
});

test("labels the truncation when the archive holds more quotes than published", async () => {
    const elements = await loadApp({ snapshot: snapshotFixture({ stats: { quoteCount: 1234 } }) });
    assert.equal(elements.get("#quote-count").textContent, "1,234");
    assert.equal(elements.get("#result-count").textContent, "Showing the newest 3 of 1,234 quotes");
});

test("filters quotes by text and by speaker", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const elements = await loadApp({ snapshot: snapshotFixture() });
    const query = elements.get("#query");

    query.value = "middle";
    query.dispatch("input");
    assert.deepEqual(quoteTexts(elements), ["middle line"]);
    assert.equal(elements.get("#result-count").textContent, "3 quotes");
    t.mock.timers.tick(LIVE_DELAY_MS);
    assert.equal(elements.get("#result-count").textContent, "1 of 3 quotes");

    query.value = "ALICE";
    query.dispatch("input");
    assert.deepEqual(quoteTexts(elements), ["oldest line"]);
    t.mock.timers.tick(LIVE_DELAY_MS);
    assert.equal(elements.get("#result-count").textContent, "1 of 3 quotes");
});

test("announces one count for a burst of keystrokes", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const elements = await loadApp({ snapshot: snapshotFixture() });
    const query = elements.get("#query");
    const resultCount = elements.get("#result-count");
    const announced = [];
    let current = resultCount.textContent;
    Object.defineProperty(resultCount, "textContent", {
        get: () => current,
        set: (value) => {
            current = value;
            announced.push(value);
        }
    });

    for (const value of ["n", "ne", "new", "newest"]) {
        query.value = value;
        query.dispatch("input");
    }
    assert.deepEqual(announced, []);
    t.mock.timers.tick(LIVE_DELAY_MS);

    assert.deepEqual(quoteTexts(elements), ["newest line"]);
    assert.deepEqual(announced, ["1 of 3 quotes"]);
});

test("reports a search with no matches and restores the list", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const elements = await loadApp({ snapshot: snapshotFixture() });
    const query = elements.get("#query");

    query.value = "zebra";
    query.dispatch("input");
    assert.deepEqual(quoteTexts(elements), []);
    assert.equal(elements.get("#quote-empty").hidden, false);
    assert.equal(elements.get("#quote-empty").textContent, "No quotes match that search.");
    t.mock.timers.tick(LIVE_DELAY_MS);
    assert.equal(elements.get("#result-count").textContent, "0 of 3 quotes");

    query.value = "";
    query.dispatch("input");
    assert.equal(quoteTexts(elements).length, 3);
    assert.equal(elements.get("#quote-empty").hidden, true);
});

test("shows the empty state for an empty archive", async () => {
    const elements = await loadApp({
        snapshot: snapshotFixture({
            quotes: [],
            stats: { quoteCount: 0, streaks: { trackedViewers: 0, topCurrent: [], topBest: [] } }
        })
    });

    assert.deepEqual(quoteTexts(elements), []);
    assert.equal(elements.get("#quote-empty").hidden, false);
    assert.equal(elements.get("#quote-empty").textContent, "No quotes published yet.");
    assert.equal(elements.get("#result-count").textContent, "0 quotes");
    assert.equal(elements.get("#viewer-count").textContent, "0");
});

test("renders a zero for non-numeric streak values", async () => {
    const elements = await loadApp({
        snapshot: snapshotFixture({
            stats: {
                quoteCount: 1,
                streaks: {
                    trackedViewers: 1,
                    topCurrent: [{ rank: 1, displayName: "dave", streak: "nine" }],
                    topBest: [{ rank: 1, displayName: "dave", bestStreak: null }]
                }
            }
        })
    });

    assert.deepEqual(boardValues(elements, "#current-list"), ["0 days"]);
    assert.deepEqual(boardValues(elements, "#best-list"), ["0 days"]);
});

test("keeps the placeholder date when generatedAt is unusable", async () => {
    const elements = await loadApp({ snapshot: snapshotFixture({ generatedAt: "not a date" }) });
    assert.equal(elements.get("#generated-at").dateTime, "");
    assert.equal(elements.get("#generated-at").textContent, "");
});

test("tolerates a snapshot with missing sections", async () => {
    const elements = await loadApp({ snapshot: { version: 1, generatedAt: "2026-12-13T00:00:00.000Z" } });
    assert.deepEqual(quoteTexts(elements), []);
    assert.equal(elements.get("#quote-count").textContent, "0");
    assert.equal(elements.get("#viewer-count").textContent, "0");
});

test("folds case with an explicit locale", async () => {
    const original = String.prototype.toLocaleLowerCase;
    const locales = [];
    String.prototype.toLocaleLowerCase = function (locale) {
        locales.push(locale);
        return original.call(this, locale);
    };
    try {
        const elements = await loadApp({ snapshot: snapshotFixture() });
        const query = elements.get("#query");
        query.value = "ALICE";
        query.dispatch("input");

        assert.deepEqual(quoteTexts(elements), ["oldest line"]);
        assert.ok(locales.length >= 4);
        assert.deepEqual(new Set(locales), new Set(["en"]));
    } finally {
        String.prototype.toLocaleLowerCase = original;
    }
});

test("shows a durable failure state with a retry control", async (t) => {
    const logged = captureErrors(t);
    const elements = await loadApp({ response: async () => ({ ok: false, status: 404 }) });

    assert.equal(elements.get("#load-status").hidden, false);
    assert.equal(elements.get("#load-status").textContent, "The public archive could not be read.");
    assert.equal(elements.get("#retry").hidden, false);
    assert.equal(elements.get("#quote-empty").hidden, false);
    assert.equal(elements.get("#quote-empty").textContent, "The archive failed to load.");
    assert.deepEqual(quoteTexts(elements), []);
    assert.equal(elements.get("#result-count").textContent, "");
    assert.equal(logged.length, 1);
    assert.match(logged[0].message, /404/);

    const query = elements.get("#query");
    query.value = "anything";
    query.dispatch("input");
    assert.equal(elements.get("#load-status").textContent, "The public archive could not be read.");
});

test("reports a rejected fetch with the fixed sentence", async (t) => {
    const logged = captureErrors(t);
    const elements = await loadApp({
        response: async () => {
            throw new Error("Failed to fetch");
        }
    });

    assert.equal(elements.get("#load-status").textContent, "The public archive could not be read.");
    assert.equal(logged.length, 1);
    assert.equal(logged[0].message, "Failed to fetch");
});

test("retry reloads the snapshot and clears the failure state", async (t) => {
    captureErrors(t);
    let attempt = 0;
    const response = async () => {
        attempt += 1;
        if (attempt === 1) {
            throw new Error("Failed to fetch");
        }
        return { ok: true, json: async () => snapshotFixture() };
    };
    const elements = await loadApp({ response });
    assert.equal(elements.get("#retry").hidden, false);

    elements.get("#retry").dispatch("click");
    await flush();
    await flush();

    assert.equal(elements.get("#load-status").hidden, true);
    assert.equal(elements.get("#retry").hidden, true);
    assert.equal(quoteTexts(elements).length, 3);
    assert.equal(elements.get("#quote-count").textContent, "3");
});
