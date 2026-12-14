import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { writeJsonFileAtomicSync } from "../fileUtils.js";

/**
 * Build a public, GitHub Pages safe snapshot from private bot stores.
 * Private fields such as Twitch user ids, timestamps, categories and
 * subscription state never reach the snapshot.
 *
 * Limits live in public_site_schema.json and are shared with
 * scripts/check_public_site.py so the producer and the checker agree.
 */

const SCHEMA = JSON.parse(
    fs.readFileSync(new URL("./public_site_schema.json", import.meta.url), "utf8")
);

export const SNAPSHOT_VERSION = SCHEMA.version;
export const MAX_QUOTES = SCHEMA.limits.maxQuotes;
export const MAX_QUOTE_TEXT_LENGTH = SCHEMA.limits.maxQuoteText;
export const MAX_NAME_LENGTH = SCHEMA.limits.maxName;
export const MAX_TOP_STREAKS = SCHEMA.limits.maxTopStreaks;
export const MAX_SNAPSHOT_BYTES = SCHEMA.limits.maxSnapshotBytes;
export const DEFAULT_QUOTES_PATH = "data/quotes.json";
export const DEFAULT_STREAKS_PATH = "data/streaks.json";
export const DEFAULT_OUTPUT_PATH = "site/data/public.json";

const SCRIPT_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const REPOSITORY_ROOT = path.resolve(SCRIPT_DIRECTORY, "..");

function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeInteger(value) {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function toPositiveId(value) {
    if (typeof value !== "string" && typeof value !== "number") {
        return 0;
    }
    const id = Math.round(Number(value));
    return Number.isSafeInteger(id) && id > 0 ? id : 0;
}

function normalizeText(value, limit) {
    const text = typeof value === "string" ? value.trim() : "";
    return text.slice(0, limit);
}

/** Collect public quote entries and the total count before the publish cap. */
function collectQuotes(store) {
    if (!Array.isArray(store)) {
        throw new Error("quotes store must be an array");
    }
    const quotes = [];
    for (const entry of store) {
        if (!isRecord(entry)) {
            continue;
        }
        const id = toPositiveId(entry.Index);
        const text = normalizeText(entry.Quote_Text, MAX_QUOTE_TEXT_LENGTH);
        if (id === 0 || text === "") {
            continue;
        }
        const speaker = normalizeText(entry.Submitter, MAX_NAME_LENGTH);
        quotes.push({ id, text, speaker: speaker === "" ? null : speaker });
    }
    quotes.sort((left, right) => left.id - right.id);
    return { quotes: quotes.slice(-MAX_QUOTES), quoteCount: quotes.length };
}

/** Every usable streak record, without the private user id key. */
function collectViewers(store) {
    if (!isRecord(store)) {
        throw new Error("streak store must be an object");
    }
    if (store.Users === undefined) {
        return [];
    }
    if (!isRecord(store.Users)) {
        throw new Error("streak store Users must be an object");
    }
    const viewers = [];
    for (const record of Object.values(store.Users)) {
        if (!isRecord(record)) {
            continue;
        }
        const displayName = normalizeText(record.User_Name, MAX_NAME_LENGTH);
        const { Streak: streak, Best_Streak: bestStreak } = record;
        if (displayName === "" || !isNonNegativeInteger(streak) || !isNonNegativeInteger(bestStreak)) {
            continue;
        }
        viewers.push({ displayName, streak, bestStreak });
    }
    return viewers;
}

/** Top entries by one metric, ties ordered by name, ranked from one. */
function rankViewers(viewers, metric, field) {
    return viewers
        .slice()
        .sort(
            (left, right) =>
                right[metric] - left[metric] || left.displayName.localeCompare(right.displayName)
        )
        .slice(0, MAX_TOP_STREAKS)
        .map((viewer, position) => ({
            rank: position + 1,
            displayName: viewer.displayName,
            [field]: viewer[metric]
        }));
}

/**
 * Create a snapshot without retaining private store fields.
 * @param {{ quotes: unknown, streaks: unknown, generatedAt?: Date }} input
 */
export function buildPublicSnapshot(input) {
    const generatedAt = input.generatedAt ?? new Date();
    if (!(generatedAt instanceof Date) || Number.isNaN(generatedAt.getTime())) {
        throw new Error("generatedAt must be a valid Date");
    }
    const { quotes, quoteCount } = collectQuotes(input.quotes);
    const viewers = collectViewers(input.streaks);
    return {
        version: SNAPSHOT_VERSION,
        generatedAt: generatedAt.toISOString(),
        quotes,
        stats: {
            quoteCount,
            streaks: {
                trackedViewers: viewers.length,
                topCurrent: rankViewers(viewers, "streak", "streak"),
                topBest: rankViewers(viewers, "bestStreak", "bestStreak")
            }
        }
    };
}

/** Resolve a user supplied path and confirm it stays inside the root. */
function resolveInsideRoot(root, value, label) {
    const resolved = path.resolve(root, value);
    if (resolved !== root && !resolved.startsWith(root + path.sep)) {
        throw new Error(`${label} path escapes the repository root: ${value}`);
    }
    return resolved;
}

/**
 * Serialize a snapshot exactly as the writer does, including the final newline.
 * @param {object} snapshot
 * @returns {string}
 */
export function serializeSnapshot(snapshot) {
    return `${JSON.stringify(snapshot, null, 2)}\n`;
}

/**
 * Fail when the rendered snapshot would exceed the published byte ceiling.
 * @param {object} snapshot
 */
export function assertSnapshotFits(snapshot) {
    const bytes = Buffer.byteLength(serializeSnapshot(snapshot));
    if (bytes > MAX_SNAPSHOT_BYTES) {
        throw new Error(`snapshot is ${bytes} bytes and the limit is ${MAX_SNAPSHOT_BYTES}`);
    }
}

/**
 * Read and parse a JSON store, reporting which store failed.
 * @param {string} filePath
 * @param {string} label
 * @returns {unknown}
 */
function readJsonStore(filePath, label) {
    let text;
    try {
        text = fs.readFileSync(filePath, "utf8");
    } catch (error) {
        throw new Error(`cannot read ${label} store at ${filePath}: ${error.message}`);
    }
    try {
        return JSON.parse(text);
    } catch (error) {
        throw new Error(`cannot parse ${label} store at ${filePath}: ${error.message}`);
    }
}

/**
 * Map command line arguments onto options, rejecting unknown flags.
 * @param {string[]} argv
 * @returns {{ root: string, quotes: string, streaks: string, out: string }}
 */
function parseArguments(argv) {
    const options = {
        root: REPOSITORY_ROOT,
        quotes: DEFAULT_QUOTES_PATH,
        streaks: DEFAULT_STREAKS_PATH,
        out: DEFAULT_OUTPUT_PATH
    };
    const flags = new Map([
        ["--root", "root"],
        ["--quotes", "quotes"],
        ["--streaks", "streaks"],
        ["--out", "out"]
    ]);
    for (let index = 0; index < argv.length; index += 1) {
        const key = flags.get(argv[index]);
        if (key === undefined) {
            throw new Error(`unknown argument: ${argv[index]}`);
        }
        const value = argv[index + 1];
        if (value === undefined) {
            throw new Error(`missing value for ${argv[index]}`);
        }
        options[key] = value;
        index += 1;
    }
    return options;
}

/**
 * Refuse an oversized snapshot, then write it atomically.
 * @param {object} snapshot
 * @param {string} outputPath
 */
export function writeSnapshot(snapshot, outputPath) {
    assertSnapshotFits(snapshot);
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    writeJsonFileAtomicSync(outputPath, snapshot, { spaces: 2, EOL: "\n" });
}

/**
 * Export the public snapshot.
 * @param {string[]} argv
 * @returns {number} process exit code
 */
export function main(argv = []) {
    let options;
    try {
        options = parseArguments(argv);
        const root = path.resolve(options.root);
        const quotesPath = resolveInsideRoot(root, options.quotes, "quotes");
        const streaksPath = resolveInsideRoot(root, options.streaks, "streak");
        const outputPath = resolveInsideRoot(root, options.out, "output");

        const snapshot = buildPublicSnapshot({
            quotes: readJsonStore(quotesPath, "quotes"),
            streaks: readJsonStore(streaksPath, "streak")
        });
        writeSnapshot(snapshot, outputPath);
        console.log(
            `Wrote ${snapshot.quotes.length} quotes and ` +
                `${snapshot.stats.streaks.trackedViewers} streak viewers to ${outputPath}`
        );
        return 0;
    } catch (error) {
        console.error(`Public site export failed: ${error.message}`);
        return 1;
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    process.exitCode = main(process.argv.slice(2));
}
