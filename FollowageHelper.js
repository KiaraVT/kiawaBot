import { formatAxiosError } from "./errorUtils.js";
import { getMonotonicMs, getUtcNowIsoString, parseIsoDateTime } from "./timeUtils.js";

export const FOLLOWAGE_COOLDOWN_MS = 5 * 60 * 1000;
export const FOLLOWAGE_REQUEST_TIMEOUT_MS = 10 * 1000;
export const FOLLOWER_SCOPE = "moderator:read:followers";

const CALENDAR_UNITS = ["years", "months", "days"];
const CLOCK_UNITS = ["hours", "minutes"];

/**
 * Join the nonzero units of a duration, such as "2 years, 1 day".
 *
 * @param {Record<string, number>} parts
 * @param {string[]} units Plural unit names, largest first.
 * @returns {string} Empty when every unit is zero.
 */
function joinUnits(parts, units) {
    return units
        .filter((unit) => parts[unit] > 0)
        .map((unit) => formatUnit(parts[unit], unit))
        .join(", ");
}

/**
 * Format one count with a singular or plural unit.
 *
 * @param {number} count
 * @param {string} pluralUnit
 * @returns {string}
 */
function formatUnit(count, pluralUnit) {
    return `${count} ${count === 1 ? pluralUnit.slice(0, -1) : pluralUnit}`;
}

/**
 * Format the time since a follow together with its UTC date.
 *
 * @param {unknown} followedAt ISO timestamp from Twitch.
 * @param {string} now Current ISO timestamp.
 * @returns {string}
 * @throws {RangeError} When the follow time is missing, invalid, or in the future.
 */
export function formatFollowage(followedAt, now) {
    const followTime = parseIsoDateTime(followedAt);
    if (!followTime) {
        throw new RangeError("Twitch returned an invalid follow time");
    }
    const currentTime = parseIsoDateTime(now);
    if (followTime > currentTime) {
        throw new RangeError("Twitch returned a future follow time; check the host clock");
    }

    const parts = currentTime.diff(followTime, [...CALENDAR_UNITS, ...CLOCK_UNITS, "seconds"]).toObject();
    const duration = joinUnits(parts, CALENDAR_UNITS)
        || joinUnits(parts, CLOCK_UNITS)
        || formatUnit(Math.floor(parts.seconds), "seconds");
    return `${duration} (since ${followTime.toISODate()})`;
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
 * Answer followage requests with a per-user cooldown.
 */
export class FollowageHelper {
    #cooldownExpiries = new Map();

    /**
     * @param {object} dependencies
     * @param {(userId: string) => Promise<any>} dependencies.fetchFollowers Reads one user's follower record.
     * @param {() => number} [dependencies.monotonicNow]
     * @param {() => string} [dependencies.utcNow]
     * @param {{error: Function}} [dependencies.logger]
     */
    constructor({ fetchFollowers, monotonicNow = getMonotonicMs, utcNow = getUtcNowIsoString, logger = console }) {
        this.fetchFollowers = fetchFollowers;
        this.monotonicNow = monotonicNow;
        this.utcNow = utcNow;
        this.logger = logger;
    }

    /**
     * Post the requester's follow time. Every other outcome stays silent in chat.
     *
     * @param {{userId: string, userName: string, isBroadcaster: boolean, notify: Function}} request
     * @returns {Promise<void>}
     */
    async handle({ userId, userName, isBroadcaster, notify }) {
        if (isBroadcaster) {
            return;
        }
        // Without a user_id filter, Twitch returns the newest follower instead.
        if (!userId) {
            this.logger.error("[Followage] Chat message has no user ID; lookup skipped.");
            return;
        }
        if (!this.#startCooldown(userId)) {
            return;
        }

        let followage;
        try {
            followage = await this.#readFollowage(userId);
        } catch (error) {
            this.#cooldownExpiries.delete(userId);
            // Only the message is logged because the request URL contains the user ID.
            const reason = formatAxiosError({ message: error?.message }).replace(/[\r\n]+/g, " ");
            this.logger.error("[Followage] Lookup failed; the user can retry now:", reason);
            return;
        }
        if (followage) {
            await notify(`@${userName} has been following for ${followage}!`);
        }
    }

    /**
     * Read and format one user's follow time.
     *
     * @param {string} userId
     * @returns {Promise<string | null>} Null when the user does not follow.
     */
    async #readFollowage(userId) {
        const response = await this.fetchFollowers(userId);
        const followers = response?.data;
        if (!Array.isArray(followers)) {
            throw new TypeError("Twitch returned a malformed follower response");
        }
        if (followers.length === 0) {
            return null;
        }
        return formatFollowage(followers[0]?.followed_at, this.utcNow());
    }

    /**
     * Start a cooldown before the lookup, so rapid repeats cannot overlap.
     *
     * @param {string} userId
     * @returns {boolean} False when the user is already on cooldown.
     */
    #startCooldown(userId) {
        const now = this.monotonicNow();
        const expiredUserIds = [...this.#cooldownExpiries]
            .filter(([, expiresAt]) => expiresAt <= now)
            .map(([expiredUserId]) => expiredUserId);
        for (const expiredUserId of expiredUserIds) {
            this.#cooldownExpiries.delete(expiredUserId);
        }
        if (this.#cooldownExpiries.has(userId)) {
            return false;
        }
        this.#cooldownExpiries.set(userId, now + FOLLOWAGE_COOLDOWN_MS);
        return true;
    }
}
