import fs from "node:fs";
import jsonfile from "jsonfile";
import { formatAxiosError } from "./errorUtils.js";
import { replaceJsonFileWithQuarantine, writeJsonFileAtomicSync } from "./fileUtils.js";
import { executeWithBackoff } from "./pipelineUtils.js";
import { parseIsoDateTime } from "./timeUtils.js";

export const FOLLOWER_SCOPE = "moderator:read:followers";
export const FOLLOWER_PAGE_SIZE = 100;
export const FOLLOWER_REQUEST_TIMEOUT_MS = 10 * 1000;

const SYNC_MAX_RETRIES = 3;
// The shared backoff doubles before the first wait, so this gives 1, 2, and 4 seconds.
const SYNC_RETRY_BASE_DELAY_MS = 500;
const JSON_OPTIONS = { spaces: 2, EOL: "\n" };

/**
 * Normalize a follow time to whole UTC seconds, because follow events carry
 * fractions that the follower list omits.
 *
 * @param {unknown} followedAt
 * @returns {string | null} Null when the time is missing or invalid.
 */
function normalizeFollowTime(followedAt) {
    const followTime = parseIsoDateTime(followedAt);
    return followTime ? followTime.startOf("second").toISO({ suppressMilliseconds: true }) : null;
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
 * Read the stored records into a map.
 *
 * @param {string} filePath
 * @returns {Map<string, string>}
 */
function readFollowers(filePath) {
    const stored = jsonfile.readFileSync(filePath);
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) {
        throw new TypeError("Follower data must be an object");
    }
    const entries = Object.entries(stored);
    if (entries.some(([, followedAt]) => !parseIsoDateTime(followedAt))) {
        throw new TypeError("Follower data contains an invalid follow time");
    }
    return new Map(entries);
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
     * @param {{info: Function, warn: Function, error: Function}} [dependencies.logger]
     */
    constructor(filePath, dependencies) {
        this.filePath = filePath;
        this.fetchPage = dependencies.fetchPage;
        this.writeFile = dependencies.writeFile || writeJsonFileAtomicSync;
        this.replaceFile = dependencies.replaceFile || replaceJsonFileWithQuarantine;
        this.retryBaseDelayMs = dependencies.retryBaseDelayMs ?? SYNC_RETRY_BASE_DELAY_MS;
        this.logger = dependencies.logger || console;
    }

    /**
     * Load the stored records. An unreadable file is set aside, and tracking
     * stays off when that fails, so the original is never overwritten.
     *
     * @returns {void}
     */
    load() {
        this.#followers = new Map();
        this.#isAvailable = true;
        if (!fs.existsSync(this.filePath)) {
            return;
        }
        try {
            this.#followers = readFollowers(this.filePath);
        } catch (error) {
            this.logger.warn("[Followers] Could not read the follower file. Setting it aside:", error.message);
            this.#setAsideFile();
        }
    }

    #setAsideFile() {
        try {
            this.replaceFile(this.filePath, {}, JSON_OPTIONS);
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
            this.#save(new Map(this.#followers).set(follower.userId, follower.followTime));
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
            const followerList = await executeWithBackoff(() => this.#fetchFollowerList(), {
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
     * Read every page of the follower list.
     *
     * @returns {Promise<{fetched: Map<string, string>, total: number}>}
     */
    async #fetchFollowerList() {
        const fetched = new Map();
        const seenCursors = new Set();
        let cursor;
        let total;
        do {
            const response = await this.fetchPage(cursor);
            if (!Array.isArray(response?.data) || !Number.isInteger(response.total)) {
                throw new TypeError("Twitch returned a malformed follower page");
            }
            for (const record of response.data) {
                const follower = parseFollower(record?.user_id, record?.followed_at);
                fetched.set(follower.userId, follower.followTime);
            }
            total = response.total;
            cursor = response.pagination?.cursor;
            if (seenCursors.has(cursor)) {
                throw new Error("Twitch repeated a follower page");
            }
            seenCursors.add(cursor);
        } while (cursor);
        return { fetched, total };
    }

    /**
     * Merge a complete fetch. Deletions need matching counts, because Twitch can
     * return a short list when the token lacks access.
     *
     * @param {{fetched: Map<string, string>, total: number}} followerList
     * @returns {void}
     */
    #applyFollowerList({ fetched, total }) {
        const followers = new Map(this.#followers);
        for (const [userId, followTime] of fetched) {
            if (!this.#liveUserIds.has(userId)) {
                followers.set(userId, followTime);
            }
        }

        const unfollowedIds = [...this.#followers.keys()]
            .filter((userId) => !fetched.has(userId) && !this.#liveUserIds.has(userId));
        const canDelete = fetched.size === total;
        if (canDelete) {
            unfollowedIds.forEach((userId) => followers.delete(userId));
        } else {
            this.logger.warn(
                `[Followers] Twitch reported ${total} followers but returned ${fetched.size}. No records were deleted.`
            );
        }
        this.#save(followers);
        this.logger.info(
            `[Followers] Sync stored ${followers.size} followers and deleted ${canDelete ? unfollowedIds.length : 0}.`
        );
    }

    /**
     * Persist records before replacing the in-memory copy.
     *
     * @param {Map<string, string>} followers
     * @returns {void}
     */
    #save(followers) {
        this.writeFile(this.filePath, Object.fromEntries(followers), JSON_OPTIONS);
        this.#followers = followers;
    }
}
