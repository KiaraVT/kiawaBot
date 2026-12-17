import fs from "node:fs";
import jsonfile from "jsonfile";
import { formatAxiosError } from "./errorUtils.js";
import { replaceJsonFileWithQuarantine, writeJsonFileAtomicSync } from "./fileUtils.js";
import { executeWithBackoff } from "./pipelineUtils.js";
import { getUtcNowIsoString, parseIsoDateTime } from "./timeUtils.js";

export const FOLLOWER_SCOPE = "moderator:read:followers";
export const FOLLOWER_PAGE_SIZE = 100;
export const FOLLOWER_REQUEST_TIMEOUT_MS = 10 * 1000;

const SYNC_MAX_RETRIES = 3;
// The shared backoff doubles before the first wait, so this gives 1, 2, and 4 seconds.
const SYNC_RETRY_BASE_DELAY_MS = 500;
const JSON_OPTIONS = { spaces: 2, EOL: "\n" };
const LEAP_SECOND_PATTERN = /^(\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}):60(?:\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;
const ISO_SECOND_LENGTH = "2026-12-16T12:00:00".length;

/**
 * Normalize a follow time to UTC milliseconds. Luxon cannot represent a leap
 * second, so 23:59:60 UTC becomes the last millisecond of that day.
 *
 * @param {unknown} followedAt
 * @returns {string | null} Null when the time is missing or invalid.
 */
function normalizeFollowTime(followedAt) {
    const leapSecond = typeof followedAt === "string" ? LEAP_SECOND_PATTERN.exec(followedAt.trim()) : null;
    if (!leapSecond) {
        return parseIsoDateTime(followedAt)?.toISO() ?? null;
    }
    const clampedTime = parseIsoDateTime(`${leapSecond[1]}:59.999${leapSecond[2]}`);
    const isLastMinuteOfDay = clampedTime?.hour === 23 && clampedTime.minute === 59;
    return isLastMinuteOfDay ? clampedTime.toISO() : null;
}

/**
 * Compare two normalized times by whole second.
 *
 * @param {string | undefined} storedTime
 * @param {string} fetchedTime
 * @returns {boolean}
 */
function isSameSecond(storedTime, fetchedTime) {
    return storedTime?.slice(0, ISO_SECOND_LENGTH) === fetchedTime.slice(0, ISO_SECOND_LENGTH);
}

/**
 * Determine whether a value is a plain JSON object.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
function isJsonObject(value) {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Validate one follower from Twitch.
 *
 * @param {unknown} userId
 * @param {unknown} followedAt
 * @returns {{userId: string, followTime: string}}
 * @throws {TypeError} When either value is unusable.
 */
function parseFollower(userId, followedAt) {
    if (typeof userId !== "string" || !userId) {
        throw new TypeError("Twitch returned a follower without a user ID");
    }
    const followTime = normalizeFollowTime(followedAt);
    if (!followTime) {
        throw new TypeError("Twitch returned a follower without a valid follow time");
    }
    return { userId, followTime };
}

/**
 * Read the stored file. A flat map of user IDs to follow times is the earlier
 * format, which has no sync time.
 *
 * @param {string} filePath
 * @returns {{followers: Map<string, string>, lastSyncAt: string | null}}
 */
function readStore(filePath) {
    const stored = jsonfile.readFileSync(filePath);
    if (!isJsonObject(stored)) {
        throw new TypeError("Follower data must be an object");
    }
    const { lastSyncAt, followers: records } = Object.hasOwn(stored, "followers")
        ? stored
        : { lastSyncAt: null, followers: stored };
    if (!isJsonObject(records)) {
        throw new TypeError("Follower records must be an object");
    }
    if (lastSyncAt !== null && !parseIsoDateTime(lastSyncAt)) {
        throw new TypeError("Follower data contains an invalid sync time");
    }
    const entries = Object.entries(records).map(([userId, followedAt]) => [userId, normalizeFollowTime(followedAt)]);
    if (entries.some(([, followTime]) => followTime === null)) {
        throw new TypeError("Follower data contains an invalid follow time");
    }
    return { followers: new Map(entries), lastSyncAt };
}

/**
 * Merge a fetched follower list into the stored records. Deletions need one
 * steady total that matches the received count, because Twitch can return a
 * short list when the token lacks access or followers change during the read.
 *
 * @param {object} input Left unchanged.
 * @param {Map<string, string>} input.stored
 * @param {Map<string, string>} input.fetched
 * @param {number} input.total
 * @param {boolean} input.isSettled Whether every page reported the same total.
 * @param {Set<string>} input.liveUserIds Users whose live records outrank the list.
 * @returns {{followers: Map<string, string>, isConfirmed: boolean, deletedCount: number}}
 */
export function mergeFollowerList({ stored, fetched, total, isSettled, liveUserIds }) {
    const followers = new Map(stored);
    for (const [userId, followTime] of fetched) {
        // The list has whole seconds, so a matching stored time is the more precise one.
        if (!liveUserIds.has(userId) && !isSameSecond(followers.get(userId), followTime)) {
            followers.set(userId, followTime);
        }
    }
    if (!isSettled || fetched.size !== total) {
        return { followers, isConfirmed: false, deletedCount: 0 };
    }

    const unfollowedIds = [...stored.keys()].filter((userId) => !fetched.has(userId) && !liveUserIds.has(userId));
    unfollowedIds.forEach((userId) => followers.delete(userId));
    return { followers, isConfirmed: true, deletedCount: unfollowedIds.length };
}

/**
 * Determine whether a Twitch token validation response grants follower reads.
 *
 * @param {{scopes?: string[] | null} | undefined} validation
 * @returns {boolean}
 */
export function hasFollowerScope(validation) {
    return Array.isArray(validation?.scopes) && validation.scopes.includes(FOLLOWER_SCOPE);
}

/**
 * Keep a JSON record of current followers as user IDs mapped to follow times.
 */
export class FollowerHelper {
    #followers = new Map();
    #lastSyncAt = null;
    #isAvailable = false;
    // IDs followed since the last completed sync. The next fetched list can predate them.
    #liveUserIds = new Set();

    /**
     * @param {string} filePath
     * @param {object} dependencies
     * @param {(cursor?: string) => Promise<any>} dependencies.fetchPage Reads one page of the follower list.
     * @param {Function} [dependencies.writeFile]
     * @param {Function} [dependencies.replaceFile]
     * @param {number} [dependencies.retryBaseDelayMs]
     * @param {() => string} [dependencies.utcNow]
     * @param {{info: Function, warn: Function, error: Function}} [dependencies.logger]
     */
    constructor(filePath, dependencies) {
        this.filePath = filePath;
        this.fetchPage = dependencies.fetchPage;
        this.writeFile = dependencies.writeFile || writeJsonFileAtomicSync;
        this.replaceFile = dependencies.replaceFile || replaceJsonFileWithQuarantine;
        this.retryBaseDelayMs = dependencies.retryBaseDelayMs ?? SYNC_RETRY_BASE_DELAY_MS;
        this.utcNow = dependencies.utcNow || getUtcNowIsoString;
        this.logger = dependencies.logger || console;
    }

    /**
     * When the stored records last matched the full Twitch list.
     *
     * @returns {string | null} Null before the first full sync.
     */
    get lastSyncAt() {
        return this.#lastSyncAt;
    }

    /**
     * Load the stored records. An unreadable file is set aside, and tracking
     * stays off when that fails, so the original is never overwritten.
     *
     * @returns {void}
     */
    load() {
        this.#followers = new Map();
        this.#lastSyncAt = null;
        this.#isAvailable = true;
        if (fs.existsSync(this.filePath)) {
            try {
                const { followers, lastSyncAt } = readStore(this.filePath);
                this.#followers = followers;
                this.#lastSyncAt = lastSyncAt;
            } catch (error) {
                this.logger.warn("[Followers] Could not read the follower file. Setting it aside:", error.message);
                this.#setAsideFile();
            }
        }
        this.#logSyncAge();
    }

    #logSyncAge() {
        if (this.#lastSyncAt === null) {
            this.logger.info("[Followers] No full sync has been recorded.");
            return;
        }
        const syncTime = parseIsoDateTime(this.#lastSyncAt);
        const currentTime = parseIsoDateTime(this.utcNow());
        const age = syncTime > currentTime
            ? "in the future; check the host clock"
            : syncTime.toRelative({ base: currentTime, locale: "en" });
        this.logger.info(`[Followers] Last full sync: ${this.#lastSyncAt} (${age}).`);
    }

    #setAsideFile() {
        try {
            this.replaceFile(this.filePath, { lastSyncAt: null, followers: {} }, JSON_OPTIONS);
        } catch (error) {
            this.#isAvailable = false;
            this.logger.error(
                "[Followers] Could not set the file aside. Tracking is off until it is repaired and the bot restarts:",
                error.message
            );
        }
    }

    /**
     * Record one follow event.
     *
     * @param {unknown} userId
     * @param {unknown} followedAt
     * @returns {void}
     */
    recordFollow(userId, followedAt) {
        if (!this.#isAvailable) {
            return;
        }
        try {
            const follower = parseFollower(userId, followedAt);
            this.#save(new Map(this.#followers).set(follower.userId, follower.followTime), this.#lastSyncAt);
            this.#liveUserIds.add(follower.userId);
        } catch (error) {
            this.logger.error("[Followers] Could not record a follow; the next startup sync adds it:", error.message);
        }
    }

    /**
     * Match the stored records to the full Twitch follower list.
     *
     * @returns {Promise<boolean>} False when the sync did not complete.
     */
    async sync() {
        if (!this.#isAvailable) {
            return false;
        }
        try {
            const followerList = await executeWithBackoff((attempt) => this.#fetchSettledList(attempt), {
                maxRetries: SYNC_MAX_RETRIES,
                baseDelayMs: this.retryBaseDelayMs,
                jitter: false,
                isTransient: () => true,
                onRetry: (error, attempt, delayMs) => this.logger.warn(
                    `[Followers] Sync attempt failed. Retry ${attempt}/${SYNC_MAX_RETRIES} in ${delayMs}ms:`,
                    formatAxiosError(error)
                )
            });
            this.#applyFollowerList(followerList);
            this.#liveUserIds.clear();
            return true;
        } catch (error) {
            this.logger.error(
                "[Followers] Sync failed. Stored records are unchanged; restart the bot to try again:",
                formatAxiosError(error)
            );
            return false;
        }
    }

    /**
     * Read the full list, and retry while the total changes between pages. The
     * last attempt returns the unsettled list, so new records are still saved.
     *
     * @param {number} attempt Zero-based attempt number.
     * @returns {Promise<{fetched: Map<string, string>, total: number, isSettled: boolean}>}
     */
    async #fetchSettledList(attempt) {
        const followerList = await this.#fetchFollowerList();
        if (!followerList.isSettled && attempt < SYNC_MAX_RETRIES) {
            throw new Error("The follower total changed between pages");
        }
        return followerList;
    }

    /**
     * Read every page of the follower list.
     *
     * @returns {Promise<{fetched: Map<string, string>, total: number, isSettled: boolean}>}
     */
    async #fetchFollowerList() {
        const fetched = new Map();
        const seenCursors = new Set();
        const totals = [];
        let cursor;
        do {
            const response = await this.fetchPage(cursor);
            if (!Array.isArray(response?.data) || !Number.isInteger(response.total)) {
                throw new TypeError("Twitch returned a malformed follower page");
            }
            for (const record of response.data) {
                const follower = parseFollower(record?.user_id, record?.followed_at);
                fetched.set(follower.userId, follower.followTime);
            }
            totals.push(response.total);
            cursor = response.pagination?.cursor;
            if (seenCursors.has(cursor)) {
                throw new Error("Twitch repeated a follower page");
            }
            seenCursors.add(cursor);
        } while (cursor);
        return { fetched, total: totals.at(-1), isSettled: new Set(totals).size === 1 };
    }

    /**
     * Merge and save a fetched list. Only a confirmed list updates the sync time.
     *
     * @param {{fetched: Map<string, string>, total: number, isSettled: boolean}} followerList
     * @returns {void}
     */
    #applyFollowerList({ fetched, total, isSettled }) {
        const { followers, isConfirmed, deletedCount } = mergeFollowerList({
            stored: this.#followers,
            fetched,
            total,
            isSettled,
            liveUserIds: this.#liveUserIds
        });
        if (!isConfirmed) {
            this.logger.warn(
                `[Followers] Twitch returned ${fetched.size} followers, reported ${total}, and `
                + `${isSettled ? "kept" : "changed"} the total between pages. No records were deleted.`
            );
        }
        this.#save(followers, isConfirmed ? this.utcNow() : this.#lastSyncAt);
        this.logger.info(`[Followers] Sync stored ${followers.size} followers and deleted ${deletedCount}.`);
    }

    /**
     * Persist records before replacing the in-memory copy.
     *
     * @param {Map<string, string>} followers
     * @param {string | null} lastSyncAt
     * @returns {void}
     */
    #save(followers, lastSyncAt) {
        this.writeFile(this.filePath, { lastSyncAt, followers: Object.fromEntries(followers) }, JSON_OPTIONS);
        this.#lastSyncAt = lastSyncAt;
        this.#followers = followers;
    }
}
