import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
    MAX_NAME_LENGTH,
    MAX_QUOTES,
    MAX_QUOTE_TEXT_LENGTH,
    MAX_SNAPSHOT_BYTES,
    MAX_TOP_STREAKS,
    SNAPSHOT_VERSION,
    assertSnapshotFits,
    buildPublicSnapshot,
    main,
    serializeSnapshot,
    writeSnapshot
} from "../../scripts/export_public_site.mjs";

const GENERATED_AT = new Date("2026-12-13T00:00:00.000Z");

function quotesStore(...quotes) {
    return [{ Quote_Count: String(quotes.length) }, ...quotes];
}

function quote(id, text, submitter = "") {
    return {
        Index: String(id),
        Quote_Text: text,
        Submitter: submitter,
        Category: "misc",
        Date: "2026-01-01 00:00:00"
    };
}

function streaksStore(users) {
    return {
        Timezone: "Asia/Tokyo",
        Last_Stream: { Start: "2026-01-01T00:00:00.000Z" },
        Users: users
    };
}

function snapshotOf(quotes, streaks, options = {}) {
    return buildPublicSnapshot({
        quotes,
        streaks,
        generatedAt: GENERATED_AT,
        ...options
    });
}

test("skips the metadata element and maps only public quote fields", () => {
    const snapshot = snapshotOf(quotesStore(quote(1, "first", "alice")), {});
    assert.deepEqual(snapshot.quotes, [{ id: 1, text: "first", speaker: "alice" }]);
    assert.equal(snapshot.version, 1);
    assert.equal(snapshot.generatedAt, GENERATED_AT.toISOString());
});

test("sorts quotes by id and publishes the newest entries when capped", () => {
    const quotes = [];
    for (let id = 1; id <= MAX_QUOTES + 2; id += 1) {
        quotes.push(quote(id, `body ${id}`));
    }
    const snapshot = snapshotOf(quotesStore(...quotes.slice().reverse()), {});
    assert.equal(snapshot.quotes.length, MAX_QUOTES);
    assert.equal(snapshot.quotes[0].id, 3);
    assert.equal(snapshot.quotes.at(-1).id, MAX_QUOTES + 2);
    assert.equal(snapshot.stats.quoteCount, MAX_QUOTES + 2);
});

test("empty submitter becomes a null speaker", () => {
    const snapshot = snapshotOf(quotesStore(quote(1, "body", "   ")), {});
    assert.equal(snapshot.quotes[0].speaker, null);
});

test("non-string submitter becomes a null speaker", () => {
    const stored = quote(1, "body");
    stored.Submitter = 42;
    const snapshot = snapshotOf(quotesStore(stored), {});
    assert.equal(snapshot.quotes[0].speaker, null);
});

test("trims quote text and speaker", () => {
    const snapshot = snapshotOf(quotesStore(quote(1, "  body  ", "  alice  ")), {});
    assert.equal(snapshot.quotes[0].text, "body");
    assert.equal(snapshot.quotes[0].speaker, "alice");
});

test("truncates long quote text and long speaker names", () => {
    const snapshot = snapshotOf(
        quotesStore(quote(1, "a".repeat(MAX_QUOTE_TEXT_LENGTH + 10), "b".repeat(MAX_NAME_LENGTH + 10))),
        {}
    );
    assert.equal(snapshot.quotes[0].text.length, MAX_QUOTE_TEXT_LENGTH);
    assert.equal(snapshot.quotes[0].speaker.length, MAX_NAME_LENGTH);
});

test("drops entries without a usable id or text", () => {
    const snapshot = snapshotOf(
        quotesStore(
            { Index: "abc", Quote_Text: "odd id" },
            { Index: "2", Quote_Text: "   " },
            quote(3, "kept")
        ),
        {}
    );
    assert.deepEqual(snapshot.quotes.map((entry) => entry.id), [3]);
    assert.equal(snapshot.stats.quoteCount, 1);
});

test("drops zero and negative ids and rounds fractional ids", () => {
    const snapshot = snapshotOf(
        quotesStore(quote(0, "zero"), quote(-3, "negative"), quote("1.6", "fractional")),
        {}
    );
    assert.deepEqual(snapshot.quotes.map((entry) => entry.id), [2]);
    assert.equal(snapshot.quotes[0].text, "fractional");
    assert.equal(snapshot.stats.quoteCount, 1);
});

test("rejects an invalid generatedAt date", () => {
    const quotes = quotesStore(quote(1, "body"));
    assert.throws(
        () => buildPublicSnapshot({ quotes, streaks: {}, generatedAt: new Date(Number.NaN) }),
        /generatedAt/
    );
    assert.throws(
        () => buildPublicSnapshot({ quotes, streaks: {}, generatedAt: "2026-12-13" }),
        /generatedAt/
    );
});

test("a snapshot at the publish caps fits the ceiling", () => {
    const quotes = [];
    for (let id = 1; id <= MAX_QUOTES; id += 1) {
        quotes.push(quote(id, "a".repeat(MAX_QUOTE_TEXT_LENGTH), "b".repeat(MAX_NAME_LENGTH)));
    }
    const snapshot = snapshotOf(quotesStore(...quotes), {});
    assert.equal(snapshot.quotes.length, MAX_QUOTES);
    assert.doesNotThrow(() => assertSnapshotFits(snapshot));
});

test("the ceiling is inclusive and one byte more is rejected", () => {
    const snapshot = snapshotOf(quotesStore(quote(1, "body")), {});
    const base = Buffer.byteLength(serializeSnapshot(snapshot));
    snapshot.quotes[0].text += "a".repeat(MAX_SNAPSHOT_BYTES - base);
    assert.equal(Buffer.byteLength(serializeSnapshot(snapshot)), MAX_SNAPSHOT_BYTES);
    assert.doesNotThrow(() => assertSnapshotFits(snapshot));

    snapshot.quotes[0].text += "a";
    assert.throws(() => assertSnapshotFits(snapshot), /limit/);
});

test("limits match the shared schema", () => {
    const schemaUrl = new URL("../../scripts/public_site_schema.json", import.meta.url);
    const schema = JSON.parse(fs.readFileSync(schemaUrl, "utf8"));
    assert.equal(SNAPSHOT_VERSION, schema.version);
    assert.equal(MAX_QUOTES, schema.limits.maxQuotes);
    assert.equal(MAX_QUOTE_TEXT_LENGTH, schema.limits.maxQuoteText);
    assert.equal(MAX_NAME_LENGTH, schema.limits.maxName);
    assert.equal(MAX_TOP_STREAKS, schema.limits.maxTopStreaks);
    assert.equal(MAX_SNAPSHOT_BYTES, schema.limits.maxSnapshotBytes);
});

test("ranks current and best streaks with a name tie-break", () => {
    const streaks = streaksStore({
        1: { User_Name: "carol", Streak: 4, Best_Streak: 4 },
        2: { User_Name: "alice", Streak: 4, Best_Streak: 9 },
        3: { User_Name: "bob", Streak: 1, Best_Streak: 9 }
    });
    const snapshot = snapshotOf(quotesStore(), streaks);
    assert.deepEqual(snapshot.stats.streaks.topCurrent, [
        { rank: 1, displayName: "alice", streak: 4 },
        { rank: 2, displayName: "carol", streak: 4 },
        { rank: 3, displayName: "bob", streak: 1 }
    ]);
    assert.deepEqual(
        snapshot.stats.streaks.topBest.map((entry) => entry.displayName),
        ["alice", "bob", "carol"]
    );
    assert.equal(snapshot.stats.streaks.trackedViewers, 3);
});

test("caps each streak leaderboard independently", () => {
    const users = {};
    for (let index = 1; index <= 15; index += 1) {
        users[index] = { User_Name: `user${index}`, Streak: index, Best_Streak: index };
    }
    const snapshot = snapshotOf(quotesStore(), streaksStore(users));
    assert.equal(snapshot.stats.streaks.topCurrent.length, 10);
    assert.equal(snapshot.stats.streaks.topBest.length, 10);
    assert.equal(snapshot.stats.streaks.trackedViewers, 15);
});

test("skips malformed viewer records without failing the export", () => {
    const streaks = streaksStore({
        1: { User_Name: "alice", Streak: 2, Best_Streak: 3 },
        2: { User_Name: "   ", Streak: 5, Best_Streak: 5 },
        3: { User_Name: "bob", Streak: "9", Best_Streak: 9 },
        4: { User_Name: "carol", Streak: -2, Best_Streak: 1 }
    });
    const snapshot = snapshotOf(quotesStore(), streaks);
    assert.deepEqual(snapshot.stats.streaks.topCurrent, [
        { rank: 1, displayName: "alice", streak: 2 }
    ]);
    assert.equal(snapshot.stats.streaks.trackedViewers, 1);
});

test("boolean streak values are rejected as numbers", () => {
    const streaks = streaksStore({ 1: { User_Name: "alice", Streak: true, Best_Streak: 3 } });
    const snapshot = snapshotOf(quotesStore(), streaks);
    assert.equal(snapshot.stats.streaks.trackedViewers, 0);
});

test("tolerates a streaks store without users", () => {
    const snapshot = snapshotOf(quotesStore(), { Timezone: "Asia/Tokyo" });
    assert.deepEqual(snapshot.stats.streaks, {
        trackedViewers: 0,
        topCurrent: [],
        topBest: []
    });
});

test("publishes only the agreed root keys", () => {
    const snapshot = snapshotOf(quotesStore(quote(1, "body")), streaksStore({}));
    assert.deepEqual(Object.keys(snapshot), ["version", "generatedAt", "quotes", "stats"]);
    assert.deepEqual(Object.keys(snapshot.stats), ["quoteCount", "streaks"]);
});

test("rejects a quotes store that is not an array", () => {
    assert.throws(() => snapshotOf({ quotes: [] }, {}), /quotes/i);
});

test("rejects a malformed users record", () => {
    assert.throws(() => snapshotOf(quotesStore(), { Users: [] }), /Users/);
});

test("rejects a non-object streaks store", () => {
    assert.throws(() => snapshotOf(quotesStore(), null), /streak/i);
});

function createWorkspace() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "public-site-export-"));
    fs.mkdirSync(path.join(root, "data"), { recursive: true });
    fs.writeFileSync(path.join(root, "data", "quotes.json"), JSON.stringify(quotesStore(quote(1, "body"))));
    fs.writeFileSync(path.join(root, "data", "streaks.json"), JSON.stringify(streaksStore({})));
    return root;
}

function createSaturatedWorkspace() {
    const root = createWorkspace();
    const quotes = [];
    for (let id = 1; id <= MAX_QUOTES; id += 1) {
        quotes.push(quote(id, "a".repeat(MAX_QUOTE_TEXT_LENGTH), "b".repeat(MAX_NAME_LENGTH)));
    }
    fs.writeFileSync(path.join(root, "data", "quotes.json"), JSON.stringify(quotesStore(...quotes)));
    return root;
}

test("main refuses an oversized snapshot and writes a fitting one", () => {
    const root = createWorkspace();
    try {
        const target = path.join(root, "site", "data", "public.json");
        const snapshot = snapshotOf(quotesStore(quote(1, "body")), {});
        writeSnapshot(snapshot, target);
        assert.ok(fs.statSync(target).size > 0);

        const oversized = structuredClone(snapshot);
        const base = Buffer.byteLength(serializeSnapshot(oversized));
        oversized.quotes[0].text += "a".repeat(MAX_SNAPSHOT_BYTES - base + 1);
        assert.throws(() => writeSnapshot(oversized, target), /limit/);
        assert.deepEqual(JSON.parse(fs.readFileSync(target, "utf8")), snapshot);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("main exports a snapshot at the publish caps", () => {
    const root = createSaturatedWorkspace();
    try {
        const exitCode = main(["--root", root, "--out", "site/data/public.json"]);
        assert.equal(exitCode, 0);
        const written = fs.statSync(path.join(root, "site", "data", "public.json"));
        assert.ok(written.size <= MAX_SNAPSHOT_BYTES, `${written.size} bytes`);
        assert.ok(written.size > MAX_SNAPSHOT_BYTES / 2, `${written.size} bytes must be saturated`);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("main writes the snapshot and creates the output directory", () => {
    const root = createWorkspace();
    try {
        const exitCode = main(["--root", root, "--out", "site/data/public.json"]);
        assert.equal(exitCode, 0);
        const written = JSON.parse(fs.readFileSync(path.join(root, "site", "data", "public.json"), "utf8"));
        assert.equal(written.quotes[0].text, "body");
        assert.ok(Date.parse(written.generatedAt));
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("fails with a message naming the unreadable store and its path", () => {
    const root = createWorkspace();
    const quotesPath = path.join(root, "data", "quotes.json");
    const messages = [];
    const originalError = console.error;
    console.error = (message) => messages.push(message);
    try {
        fs.rmSync(quotesPath);
        const exitCode = main(["--root", root, "--out", "site/data/public.json"]);
        assert.equal(exitCode, 1);
        assert.equal(fs.existsSync(path.join(root, "site", "data", "public.json")), false);
        const text = messages.join("\n");
        assert.match(text, /cannot read quotes store/);
        assert.ok(text.includes(quotesPath), `message must name ${quotesPath}`);
    } finally {
        console.error = originalError;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("rejects an unknown flag without writing a snapshot", () => {
    const root = createWorkspace();
    try {
        assert.equal(main(["--root", root, "--outt", "site/data/public.json"]), 1);
        assert.equal(fs.existsSync(path.join(root, "site", "data", "public.json")), false);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("rejects a flag without a value", () => {
    const root = createWorkspace();
    try {
        assert.equal(main(["--root", root, "--out"]), 1);
        assert.equal(fs.existsSync(path.join(root, "site", "data", "public.json")), false);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("main refuses an output path outside the root", () => {
    const root = createWorkspace();
    try {
        const exitCode = main(["--root", root, "--out", "../public.json"]);
        assert.equal(exitCode, 1);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("main accepts explicit store paths inside the root", () => {
    const root = createWorkspace();
    try {
        const exitCode = main([
            "--root",
            root,
            "--quotes",
            "data/quotes.json",
            "--streaks",
            "data/streaks.json",
            "--out",
            "site/data/public.json"
        ]);
        assert.equal(exitCode, 0);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});
