import { DateTime } from "luxon";
import { getMonotonicMs, getStreamerTimezone, safeRotateIndex } from "./timeUtils.js";

export const MINUTE_MS = 60 * 1000;
export const MINUTES_PER_DAY = 24 * 60;
export const MAX_INTERVAL_MINUTES = MINUTES_PER_DAY;
export const MAX_ACTIVITY_WINDOW_MINUTES = MINUTES_PER_DAY;
export const MIN_INTERVAL_MINUTES = 1;
export const DEFAULT_ACTIVITY_WINDOW_MINUTES = 10;
export const DEFAULT_MIN_POST_GAP_MS = 20 * 1000;
export const DEFAULT_RETRY_DELAY_MS = 30 * 1000;
export const DEFAULT_MAX_RETRIES = 3;
export const MAX_QUEUE_LENGTH = 20;
export const DEFAULT_MAX_JITTER_MS = 60 * 1000;
export const FALLBACK_INTERVAL_MINUTES = 20;
export const FALLBACK_INTERVAL_MS = FALLBACK_INTERVAL_MINUTES * 60 * 1000;
export const DEFAULT_LIST_MAX_LENGTH = 400;

/**
 * Intervals that reach this length keep a local wall-clock slot instead of
 * counting elapsed time, so a daily post stays on its local hour.
 */
export const WALL_CLOCK_MIN_INTERVAL_MINUTES = 60;

/** Upper bound for the loop that skips missed slots after a stall. */
const MAX_CATCH_UP_STEPS = 1000;

/**
 * Commands used by the built-in rotation when no command is marked timed.
 * Kept for backward compatibility with the previous hardcoded rotation.
 * @type {readonly string[]}
 */
export const FALLBACK_COMMANDS = Object.freeze([
    "discord",
    "kofi",
    "socials2",
    "socials1",
    "links",
    "patreon",
    "youtube",
    "archives"
]);

/**
 * Check whether a whole-minute interval is inside the accepted bounds.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidIntervalMinutes(value) {
    return Number.isInteger(value) && value >= MIN_INTERVAL_MINUTES && value <= MAX_INTERVAL_MINUTES;
}

/**
 * Decide whether the timed-message subsystem is enabled.
 * Only the exact value false disables it.
 *
 * @param {string | undefined} rawValue
 * @returns {boolean}
 */
export function isTimersEnabled(rawValue) {
    if (rawValue === undefined || rawValue === null) {
        return true;
    }
    return String(rawValue).trim().toLowerCase() !== "false";
}

/**
 * Parse the activity window in minutes.
 * Invalid values warn once and fall back to the default.
 *
 * @param {string | undefined} rawValue
 * @param {Console} [logger=console]
 * @returns {number}
 */
export function parseActivityWindowMinutes(rawValue, logger = console) {
    if (rawValue === undefined || rawValue === null || String(rawValue).trim() === "") {
        return DEFAULT_ACTIVITY_WINDOW_MINUTES;
    }

    const trimmed = String(rawValue).trim();
    if (!/^\d+$/.test(trimmed)) {
        logger.warn(`[Timers] Invalid activity window "${trimmed}". Using ${DEFAULT_ACTIVITY_WINDOW_MINUTES} minutes.`);
        return DEFAULT_ACTIVITY_WINDOW_MINUTES;
    }

    const minutes = Number(trimmed);
    if (minutes <= 0) {
        logger.warn(`[Timers] Activity window must be positive. Using ${DEFAULT_ACTIVITY_WINDOW_MINUTES} minutes.`);
        return DEFAULT_ACTIVITY_WINDOW_MINUTES;
    }
    if (!Number.isFinite(minutes) || minutes > MAX_ACTIVITY_WINDOW_MINUTES) {
        logger.warn(`[Timers] Activity window must be at most ${MAX_ACTIVITY_WINDOW_MINUTES} minutes. Using ${DEFAULT_ACTIVITY_WINDOW_MINUTES} minutes.`);
        return DEFAULT_ACTIVITY_WINDOW_MINUTES;
    }
    return minutes;
}

/**
 * Decide whether an interval holds a local wall-clock slot.
 *
 * @param {number} intervalMinutes
 * @returns {boolean}
 */
function isWallClockInterval(intervalMinutes) {
    return intervalMinutes >= WALL_CLOCK_MIN_INTERVAL_MINUTES;
}

/**
 * Render a timer list, trimmed to stay inside the chat budget.
 *
 * @param {Array<{tag: string, intervalMinutes: number}>} entries
 * @param {number} [maxLength=DEFAULT_LIST_MAX_LENGTH]
 * @returns {string}
 */
export function formatTimerList(entries, maxLength = DEFAULT_LIST_MAX_LENGTH) {
    if (!Array.isArray(entries) || entries.length === 0) {
        return "";
    }

    const parts = entries.map((entry) => `!${entry.tag} (${entry.intervalMinutes} min)`);
    const full = parts.join(", ");
    if (full.length <= maxLength) {
        return full;
    }

    let output = "";
    let included = 0;
    for (const part of parts) {
        const remaining = parts.length - included - 1;
        const suffix = remaining > 0 ? `, +${remaining} more` : "";
        const candidate = output ? `${output}, ${part}` : part;
        if (candidate.length + suffix.length > maxLength) {
            break;
        }
        output = candidate;
        included += 1;
    }

    if (!output) {
        const suffix = `, +${parts.length - 1} more`;
        const available = Math.max(1, maxLength - suffix.length);
        return `${parts[0].slice(0, available)}${suffix}`;
    }
    return `${output}, +${parts.length - included} more`;
}

/**
 * Whether a record carries a non-empty chat response.
 *
 * @param {unknown} record
 * @returns {boolean}
 */
export function hasTimerResponse(record) {
    return Boolean(record)
        && typeof record === "object"
        && typeof record.Response === "string"
        && record.Response.trim() !== "";
}

/**
 * Select the usable timed records from a command list.
 * The first record for a tag wins; unusable records and later duplicates are skipped.
 * The scheduler and `!timerlist` share this rule set.
 *
 * @param {unknown[]} records
 * @returns {{
 *   entries: Array<{tag: string, intervalMinutes: number}>,
 *   skipped: Array<{position: number, tag: string, reason: string}>
 * }}
 */
export function selectTimedRecords(records) {
    const entries = [];
    const skipped = [];
    const seenTags = new Set();

    records.forEach((record, position) => {
        if (!record || typeof record !== "object") {
            skipped.push({ position, tag: "", reason: "shape" });
            return;
        }
        if (record.Timer !== "Yes") {
            return;
        }
        const tag = typeof record.Tag === "string" ? record.Tag.trim() : "";
        if (!tag) {
            skipped.push({ position, tag, reason: "tag" });
            return;
        }
        const tagKey = tag.toLowerCase();
        if (seenTags.has(tagKey)) {
            skipped.push({ position, tag, reason: "duplicate" });
            return;
        }
        if (!hasTimerResponse(record)) {
            skipped.push({ position, tag, reason: "response" });
            return;
        }
        if (!isValidIntervalMinutes(record.IntervalMinutes)) {
            skipped.push({ position, tag, reason: "interval" });
            return;
        }
        seenTags.add(tagKey);
        entries.push({ tag, intervalMinutes: record.IntervalMinutes });
    });

    return { entries, skipped };
}

/**
 * @param {{position: number, tag: string, reason: string}} skip
 * @returns {string}
 */
function describeSkip({ position, tag, reason }) {
    switch (reason) {
        case "shape":
            return `[Timers] Skipped non-object record at position ${position}.`;
        case "tag":
            return `[Timers] Skipped timed record at position ${position} without a tag.`;
        case "duplicate":
            return `[Timers] Skipped duplicate timed tag "${tag}".`;
        case "response":
            return `[Timers] Skipped timed tag "${tag}" without a response.`;
        default:
            return `[Timers] Skipped timed tag "${tag}" with an invalid interval.`;
    }
}

/**
 * Validate command records into scheduler entries.
 *
 * @param {unknown[]} records
 * @param {Console} logger
 * @returns {{entries: Array<object>, skipped: number}}
 */
function buildEntries(records, logger) {
    const { entries, skipped } = selectTimedRecords(records);
    for (const skip of skipped) {
        logger.warn(describeSkip(skip));
    }

    return {
        entries: entries.map((entry) => ({
            ...entry,
            nextHandle: null,
            retryHandle: null,
            nextDueMs: 0,
            nextWallDueMs: 0,
            anchorWallMs: 0,
            retries: 0
        })),
        skipped: skipped.length
    };
}

/**
 * Own the interval timers for timed chat messages.
 * Every dependency is injectable so tests can drive time and delivery.
 */
export class TimedMessagesScheduler {
    /**
     * @param {object} [options]
     * @param {(tag: string) => unknown} [options.post]
     * @param {() => Promise<unknown[]>} [options.readRecords]
     * @param {() => boolean} [options.isLive]
     * @param {() => boolean} [options.isActivityFresh]
     * @param {() => boolean} [options.isEventMode]
     * @param {() => number} [options.now]
     * @param {() => number} [options.wallNowMs]
     * @param {() => string} [options.zone]
     * @param {Function} [options.setTimeoutFn]
     * @param {Function} [options.clearTimeoutFn]
     * @param {() => number} [options.random]
     * @param {Console} [options.logger]
     * @param {number} [options.minPostGapMs]
     * @param {number} [options.retryDelayMs]
     * @param {number} [options.maxRetries]
     * @param {number} [options.maxQueueLength]
     * @param {number} [options.maxJitterMs]
     * @param {number} [options.fallbackIntervalMs]
     * @param {readonly string[]} [options.fallbackCommands]
     */
    constructor(options = {}) {
        this.post = options.post || (() => {});
        this.readRecords = options.readRecords || (async () => []);
        this.isLive = options.isLive || (() => false);
        this.isActivityFresh = options.isActivityFresh || (() => true);
        this.isEventMode = options.isEventMode || (() => false);
        this.now = options.now || getMonotonicMs;
        this.wallNowMs = options.wallNowMs || Date.now;
        this.zone = options.zone || getStreamerTimezone;
        this.setTimeoutFn = options.setTimeoutFn || setTimeout;
        this.clearTimeoutFn = options.clearTimeoutFn || clearTimeout;
        this.random = options.random || Math.random;
        this.logger = options.logger || console;
        this.minPostGapMs = options.minPostGapMs ?? DEFAULT_MIN_POST_GAP_MS;
        this.retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
        this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
        this.maxQueueLength = options.maxQueueLength ?? MAX_QUEUE_LENGTH;
        this.maxJitterMs = options.maxJitterMs ?? DEFAULT_MAX_JITTER_MS;
        const fallbackIntervalMs = options.fallbackIntervalMs ?? FALLBACK_INTERVAL_MS;
        this.fallbackIntervalMinutes = Number.isFinite(fallbackIntervalMs) && fallbackIntervalMs > 0
            ? fallbackIntervalMs / MINUTE_MS
            : FALLBACK_INTERVAL_MINUTES;
        this.fallbackCommands = options.fallbackCommands || FALLBACK_COMMANDS;

        this.entries = [];
        this.fallback = null;
        this.fallbackIndex = 0;
        this.queue = [];
        this.queueTimer = null;
        this.lastPostAtMs = null;
        this.paused = false;
        this.started = false;
        this.stopped = true;
        this.zoneWarningLogged = false;
    }

    /**
     * Load records and arm timers.
     * Passed records bypass the reader, which the tests use.
     *
     * @param {unknown[]} [records]
     * @returns {Promise<{entries: Array<{tag: string, intervalMinutes: number}>, skipped: number, usedFallback: boolean}>}
     */
    async start(records) {
        this.#clearAllTimers();
        this.entries = [];
        this.fallback = null;
        this.started = true;
        this.stopped = false;
        this.paused = this.isEventMode() === true;

        let loaded = records;
        if (loaded === undefined) {
            try {
                loaded = await this.readRecords();
            } catch (error) {
                this.logger.warn("[Timers] Could not read the command list; using the built-in rotation.", error);
                loaded = null;
            }
        }

        let skipped = 0;
        if (Array.isArray(loaded)) {
            const built = buildEntries(loaded, this.logger);
            this.entries = built.entries;
            skipped = built.skipped;
        } else {
            this.logger.warn("[Timers] Command list is not an array; using the built-in rotation.");
        }

        if (this.entries.length > 0) {
            for (const entry of this.entries) {
                this.#armEntry(entry);
            }
        } else {
            this.#enterFallbackMode();
        }

        return { entries: this.list(), skipped, usedFallback: this.isFallbackActive() };
    }

    /**
     * Stop every timer and pending post.
     *
     * @returns {void}
     */
    stop() {
        this.#clearAllTimers();
        this.entries = [];
        this.fallback = null;
        this.started = false;
        this.stopped = true;
        this.paused = false;
    }

    /**
     * Clear entry timers and the pending queue without unloading entries.
     *
     * @returns {void}
     */
    pause() {
        this.paused = true;
        for (const entry of this.entries) {
            this.#clearItemTimers(entry);
        }
        this.#clearFallbackTimers();
        this.#clearQueue();
    }

    /**
     * Re-arm every entry after a pause.
     * Wall-anchored entries keep their stored slot and step past it only when the
     * pause outlasted it, so a timezone change during the pause stays effective.
     *
     * @returns {void}
     */
    resume() {
        this.paused = false;
        if (!this.started || this.stopped) {
            return;
        }
        if (this.fallback) {
            this.#armFallback(true);
            return;
        }
        for (const entry of this.entries) {
            this.#armEntryAfterPause(entry);
        }
    }

    /**
     * Arm one entry, replacing any existing entry with that tag.
     *
     * @param {string} tag
     * @param {number} intervalMinutes
     * @returns {boolean}
     */
    startEntry(tag, intervalMinutes) {
        if (!isValidIntervalMinutes(intervalMinutes)) {
            return false;
        }
        const existing = this.#findEntry(tag);
        if (existing) {
            this.#clearItemTimers(existing);
            this.#dropQueuedItem(existing);
            existing.tag = tag;
            existing.intervalMinutes = intervalMinutes;
            existing.nextWallDueMs = 0;
            existing.anchorWallMs = 0;
            this.#armEntry(existing, true);
            return true;
        }

        if (this.fallback) {
            this.#clearFallbackTimers();
            this.#dropQueuedItem(this.fallback);
            this.fallback = null;
        }

        const entry = {
            tag,
            intervalMinutes,
            nextHandle: null,
            retryHandle: null,
            nextDueMs: 0,
            nextWallDueMs: 0,
            anchorWallMs: 0,
            retries: 0
        };
        this.entries.push(entry);
        this.#armEntry(entry, true);
        return true;
    }

    /**
     * Remove one entry and any post it has queued.
     *
     * @param {string} tag
     * @returns {boolean}
     */
    stopEntry(tag) {
        const entry = this.#findEntry(tag);
        if (!entry) {
            return false;
        }
        const index = this.entries.indexOf(entry);
        this.entries.splice(index, 1);
        this.#clearItemTimers(entry);
        this.#dropQueuedItem(entry);

        if (this.entries.length === 0 && this.started && !this.stopped) {
            this.#enterFallbackMode();
        }
        return true;
    }

    /**
     * Build the fallback rotation item.
     *
     * @returns {object}
     */
    #createFallbackItem() {
        return {
            fallback: true,
            nextHandle: null,
            retryHandle: null,
            nextDueMs: 0,
            nextWallDueMs: 0,
            anchorWallMs: 0,
            retries: 0
        };
    }

    /**
     * @returns {boolean}
     */
    isFallbackActive() {
        return this.fallback !== null;
    }

    /**
     * Rebuild every pending wall-clock slot in the current streamer timezone.
     * Call after the timezone changes so the next slot keeps its local label
     * instead of firing at the previous zone's hour.
     * A paused scheduler stores the rebuilt slot and arms it on resume.
     *
     * @returns {number} Number of re-anchored entries.
     */
    reanchorWallSlots() {
        if (!this.started || this.stopped) {
            return 0;
        }
        let rearmed = 0;
        for (const entry of [...this.entries]) {
            if (!isWallClockInterval(entry.intervalMinutes) || entry.anchorWallMs === 0) {
                continue;
            }
            const nextWallDueMs = this.#nextFutureWallSlot(entry.intervalMinutes, entry.anchorWallMs);
            if (nextWallDueMs === null) {
                this.#warnUnusableZone();
                if (this.paused) {
                    continue;
                }
                this.#clearItemTimers(entry);
                this.#scheduleInterval(entry, entry.intervalMinutes, true);
                continue;
            }
            entry.nextWallDueMs = nextWallDueMs;
            rearmed += 1;
            if (this.paused) {
                continue;
            }
            this.#clearItemTimers(entry);
            this.#scheduleItem(entry, entry.intervalMinutes, nextWallDueMs - this.wallNowMs());
        }
        return rearmed;
    }

    /**
     * @returns {Array<{tag: string, intervalMinutes: number}>}
     */
    list() {
        return this.entries.map(({ tag, intervalMinutes }) => ({ tag, intervalMinutes }));
    }

    /**
     * Enable the fallback rotation without arming a timer.
     * Used by the manual fallback tick when the bot is not running as the main module.
     *
     * @returns {void}
     */
    enableFallback() {
        if (this.fallback) {
            return;
        }
        this.#clearQueue();
        this.fallback = this.#createFallbackItem();
    }

    /**
     * Run one fallback rotation tick now.
     *
     * @param {(tag: string) => unknown} [postFn]
     * @returns {boolean} true when a post was queued
     */
    tickFallback(postFn) {
        if (!this.fallback) {
            if (this.entries.length > 0) {
                return false;
            }
            this.enableFallback();
        }
        if (this.paused) {
            return false;
        }
        if (!this.#gateOpen()) {
            return false;
        }
        if (this.fallbackCommands.length === 0) {
            return false;
        }

        const tag = this.fallbackCommands[this.fallbackIndex];
        this.fallbackIndex = safeRotateIndex(this.fallbackIndex, this.fallbackCommands.length);
        this.#enqueue(this.fallback, tag, postFn || this.post);
        return true;
    }

    /**
     * @returns {boolean}
     */
    #gateOpen() {
        return this.isLive() === true && this.isActivityFresh() === true;
    }

    /**
     * @returns {void}
     */
    #enterFallbackMode() {
        this.#clearQueue();
        if (!this.fallback) {
            this.fallback = this.#createFallbackItem();
        }
        this.#armFallback();
    }

    /**
     * @param {boolean} [resetDue]
     * @returns {void}
     */
    #armFallback(resetDue = false) {
        if (!this.fallback || !this.started || this.stopped || this.paused) {
            return;
        }
        this.#armItem(this.fallback, this.fallbackIntervalMinutes, resetDue);
    }

    /**
     * @param {{tag: string, intervalMinutes: number}} entry
     * @param {boolean} [resetDue]
     * @returns {void}
     */
    #armEntry(entry, resetDue = false) {
        if (!this.started || this.stopped || this.paused) {
            return;
        }
        this.#armItem(entry, entry.intervalMinutes, resetDue);
    }

    /**
     * Re-arm one entry after a pause.
     *
     * @param {object} entry
     * @returns {void}
     */
    #armEntryAfterPause(entry) {
        entry.retries = 0;
        const keepsSlot = isWallClockInterval(entry.intervalMinutes)
            && entry.nextWallDueMs > 0
            && entry.anchorWallMs > 0;
        if (keepsSlot) {
            this.#clearItemTimers(entry);
            if (this.#scheduleNextWallSlot(entry, entry.intervalMinutes, entry.nextWallDueMs, true)) {
                return;
            }
            this.#warnUnusableZone();
        }
        this.#armEntry(entry, true);
    }

    /**
     * Arm one item.
     * Intervals of an hour or more keep their local wall-clock slot and use the
     * monotonic clock only for the delay, so a daily post survives DST changes.
     *
     * @param {object} item
     * @param {number} intervalMinutes
     * @param {boolean} [resetDue]
     * @returns {void}
     */
    #armItem(item, intervalMinutes, resetDue = false) {
        this.#clearItemTimers(item);
        if (resetDue) {
            item.retries = 0;
        }
        const firstArm = resetDue || item.nextDueMs === 0;

        if (isWallClockInterval(intervalMinutes)) {
            const baseWallMs = firstArm || item.nextWallDueMs === 0 ? this.wallNowMs() : item.nextWallDueMs;
            if (firstArm || item.anchorWallMs === 0) {
                // Record the anchor before converting, so a later re-anchor can
                // rebuild the cadence even when this zone cannot resolve a slot.
                item.anchorWallMs = baseWallMs;
            }
            const nextWallDueMs = this.#addIntervalMinutes(baseWallMs, intervalMinutes);
            if (nextWallDueMs !== null) {
                item.nextWallDueMs = nextWallDueMs + (firstArm ? this.#pickJitter() : 0);
                this.#scheduleItem(item, intervalMinutes, item.nextWallDueMs - this.wallNowMs());
                return;
            }
            this.#warnUnusableZone();
        } else {
            item.anchorWallMs = 0;
        }

        this.#scheduleInterval(item, intervalMinutes, firstArm);
    }

    /**
     * Arm an item on the monotonic clock by whole intervals.
     *
     * @param {object} item
     * @param {number} intervalMinutes
     * @param {boolean} resetDue
     * @returns {void}
     */
    #scheduleInterval(item, intervalMinutes, resetDue) {
        const base = resetDue || item.nextDueMs === 0 ? this.now() : item.nextDueMs;
        const jitter = resetDue ? this.#pickJitter() : 0;
        item.nextWallDueMs = 0;
        this.#scheduleItem(item, intervalMinutes, base + intervalMinutes * MINUTE_MS + jitter - this.now());
    }

    /**
     * @param {object} item
     * @param {number} intervalMinutes
     * @param {number} delayMs
     * @returns {void}
     */
    #scheduleItem(item, intervalMinutes, delayMs) {
        const delay = Math.max(0, delayMs);
        item.nextDueMs = this.now() + delay;
        item.nextHandle = this.setTimeoutFn(() => this.#onDue(item, intervalMinutes), delay);
    }

    /**
     * Move an item to its next future slot, skipping every missed slot.
     *
     * @param {object} item
     * @param {number} intervalMinutes
     * @returns {void}
     */
    #advanceItem(item, intervalMinutes) {
        if (isWallClockInterval(intervalMinutes) && item.nextWallDueMs > 0) {
            if (this.#scheduleNextWallSlot(item, intervalMinutes, item.nextWallDueMs)) {
                return;
            }
            this.#warnUnusableZone();
        }

        const intervalMs = intervalMinutes * MINUTE_MS;
        let nextDueMs = (item.nextDueMs > 0 ? item.nextDueMs : this.now()) + intervalMs;
        for (let step = 0; step < MAX_CATCH_UP_STEPS && nextDueMs <= this.now(); step += 1) {
            nextDueMs += intervalMs;
        }
        this.#scheduleItem(item, intervalMinutes, nextDueMs - this.now());
    }

    /**
     * Walk a wall-anchored item forward from a base slot and schedule the first
     * slot in the future.
     *
     * @param {object} item
     * @param {number} intervalMinutes
     * @param {number} baseWallMs
     * @param {boolean} [includeBase] Accept the base itself when it is still ahead.
     * @returns {boolean} false when the streamer timezone cannot resolve a slot.
     */
    #scheduleNextWallSlot(item, intervalMinutes, baseWallMs, includeBase = false) {
        const nextWallDueMs = this.#nextFutureWallSlot(intervalMinutes, baseWallMs, includeBase);
        if (nextWallDueMs === null) {
            return false;
        }
        item.nextWallDueMs = nextWallDueMs;
        this.#scheduleItem(item, intervalMinutes, nextWallDueMs - this.wallNowMs());
        return true;
    }

    /**
     * Find the first wall slot after now, stepping by whole intervals.
     * Returns null when the streamer timezone cannot resolve a slot.
     *
     * @param {number} intervalMinutes
     * @param {number} baseWallMs
     * @param {boolean} [includeBase] Accept the base itself when it is still ahead.
     * @returns {number | null}
     */
    #nextFutureWallSlot(intervalMinutes, baseWallMs, includeBase = false) {
        if (includeBase && baseWallMs > this.wallNowMs()) {
            return baseWallMs;
        }
        let candidate = baseWallMs;
        for (let step = 0; step < MAX_CATCH_UP_STEPS; step += 1) {
            candidate = this.#addIntervalMinutes(candidate, intervalMinutes);
            if (candidate === null) {
                return null;
            }
            if (candidate > this.wallNowMs()) {
                return candidate;
            }
        }

        // The catch-up bound was reached; restart the cadence from now.
        return this.#addIntervalMinutes(this.wallNowMs(), intervalMinutes);
    }

    /**
     * @param {object} item
     * @param {number} intervalMinutes
     * @returns {void}
     */
    #onDue(item, intervalMinutes) {
        item.nextHandle = null;
        item.retryHandle = null;
        if (!this.started || this.stopped || this.paused) {
            return;
        }

        if (this.#gateOpen()) {
            item.retries = 0;
            this.#postFromItem(item);
            this.#advanceItem(item, intervalMinutes);
            return;
        }

        if (item.retries < this.maxRetries) {
            item.retries += 1;
            this.logger.warn(`[Timers] ${this.#label(item)} is blocked; retry ${item.retries} of ${this.maxRetries}.`);
            item.retryHandle = this.setTimeoutFn(() => this.#onDue(item, intervalMinutes), this.retryDelayMs);
            return;
        }

        this.logger.warn(`[Timers] Post for ${this.#label(item)} dropped after ${this.maxRetries} retries.`);
        item.retries = 0;
        this.#advanceItem(item, intervalMinutes);
    }

    /**
     * Add whole minutes on the streamer wall clock.
     * Returns null when the zone is unusable.
     *
     * @param {number} epochMs
     * @param {number} minutes
     * @returns {number | null}
     */
    #addIntervalMinutes(epochMs, minutes) {
        try {
            const zone = String(this.zone() || "").trim();
            const base = DateTime.fromMillis(epochMs, { zone });
            if (!base.isValid) {
                return null;
            }
            // Move the local label, not the elapsed time: the wall fields travel as
            // if they were UTC and then resolve in the zone again. A repeated hour
            // lands on its first occurrence and a skipped hour moves forward.
            const nextWall = base.setZone("utc", { keepLocalTime: true }).plus({ minutes });
            const next = nextWall.setZone(zone, { keepLocalTime: true });
            return next.isValid ? next.toMillis() : null;
        } catch (error) {
            this.logger.warn("[Timers] Wall-clock conversion failed:", error);
            return null;
        }
    }

    /**
     * @returns {number}
     */
    #pickJitter() {
        if (this.maxJitterMs <= 0) {
            return 0;
        }
        return Math.floor(this.random() * this.maxJitterMs);
    }

    /**
     * @returns {void}
     */
    #warnUnusableZone() {
        if (this.zoneWarningLogged) {
            return;
        }
        this.zoneWarningLogged = true;
        this.logger.warn("[Timers] Streamer timezone is unusable; intervals of an hour or more fall back to elapsed time.");
    }

    /**
     * @param {string} tag
     * @returns {object | undefined}
     */
    #findEntry(tag) {
        const tagKey = tag.toLowerCase();
        return this.entries.find((entry) => entry.tag.toLowerCase() === tagKey);
    }

    /**
     * @param {object} item
     * @returns {void}
     */
    #postFromItem(item) {
        if (item.fallback) {
            if (this.fallbackCommands.length === 0) {
                return;
            }
            const tag = this.fallbackCommands[this.fallbackIndex];
            this.fallbackIndex = safeRotateIndex(this.fallbackIndex, this.fallbackCommands.length);
            this.#enqueue(item, tag, this.post);
            return;
        }
        this.#enqueue(item, item.tag, this.post);
    }

    /**
     * @param {object} item
     * @returns {string}
     */
    #label(item) {
        return item.fallback ? "the built-in rotation" : `"!${item.tag}"`;
    }

    /**
     * @param {object} item
     * @param {string} tag
     * @param {(tag: string) => unknown} postFn
     * @returns {void}
     */
    #enqueue(item, tag, postFn) {
        if (this.queue.length >= this.maxQueueLength) {
            this.logger.warn(`[Timers] Post for "!${tag}" dropped because the queue is full.`);
            return;
        }
        this.queue.push({ item, tag, post: postFn });
        this.#drain();
    }

    /**
     * @returns {void}
     */
    #drain() {
        if (this.queueTimer) {
            return;
        }
        if (this.queue.length === 0) {
            return;
        }

        const wait = this.lastPostAtMs === null
            ? 0
            : Math.max(0, this.minPostGapMs - (this.now() - this.lastPostAtMs));
        if (wait > 0) {
            this.queueTimer = this.setTimeoutFn(() => {
                this.queueTimer = null;
                this.#drain();
            }, wait);
            return;
        }

        const next = this.queue.shift();
        this.lastPostAtMs = this.now();
        try {
            Promise.resolve(next.post(next.tag)).catch((error) => {
                this.logger.error(`[Timers] Failed to post "!${next.tag}":`, error);
            });
        } catch (error) {
            this.logger.error(`[Timers] Failed to post "!${next.tag}":`, error);
        }

        if (this.queue.length > 0) {
            this.queueTimer = this.setTimeoutFn(() => {
                this.queueTimer = null;
                this.#drain();
            }, this.minPostGapMs);
        }
    }

    /**
     * @param {object} item
     * @returns {void}
     */
    #dropQueuedItem(item) {
        this.queue = this.queue.filter((queued) => queued.item !== item);
        if (this.queue.length === 0 && this.queueTimer) {
            this.clearTimeoutFn(this.queueTimer);
            this.queueTimer = null;
        }
    }

    /**
     * @returns {void}
     */
    #clearQueue() {
        if (this.queueTimer) {
            this.clearTimeoutFn(this.queueTimer);
            this.queueTimer = null;
        }
        this.queue = [];
    }

    /**
     * @param {object} item
     * @returns {void}
     */
    #clearItemTimers(item) {
        if (item.nextHandle) {
            this.clearTimeoutFn(item.nextHandle);
            item.nextHandle = null;
        }
        if (item.retryHandle) {
            this.clearTimeoutFn(item.retryHandle);
            item.retryHandle = null;
        }
    }

    /**
     * @returns {void}
     */
    #clearFallbackTimers() {
        if (this.fallback) {
            this.#clearItemTimers(this.fallback);
        }
    }

    /**
     * @returns {void}
     */
    #clearAllTimers() {
        for (const entry of this.entries) {
            this.#clearItemTimers(entry);
        }
        this.#clearFallbackTimers();
        this.#clearQueue();
        this.lastPostAtMs = null;
    }
}
