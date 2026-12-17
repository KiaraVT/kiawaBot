import TES from "tesjs";
import axios from "axios";
import path from 'path';
import os from 'os';
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "url";
import jsonfile from "jsonfile";
import { DEFAULT_OVERLAY_PORT, DEFAULT_WEB_PORT } from './webserver/ports.js';
const quote_Path = './data/quotes.json';
const streak_Path = './data/streaks.json';
const command_Path = resolveCommandPath();
const isMainModule = Boolean(process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]));

/**
 * Resolve the event-mode state path.
 *
 * @internal Test-only seam for validating the temporary-directory guard.
 * @returns {string}
 */
export function resolveEventModePath() {
    const defaultPath = './data/eventMode.json';
    const configuredPath = process.env.EVENT_MODE_PATH;
    if (!configuredPath) {
        return defaultPath;
    }
    if (process.env.NODE_ENV !== "test") {
        console.warn("[EventMode] Ignoring EVENT_MODE_PATH outside the test environment.");
        return defaultPath;
    }

    const resolvedPath = path.resolve(configuredPath);
    const temporaryRoot = path.resolve(os.tmpdir());
    const relativePath = path.relative(temporaryRoot, resolvedPath);
    if (!relativePath || relativePath.startsWith("..") || path.isAbsolute(relativePath)) {
        throw new Error("EVENT_MODE_PATH must point to a file within the temporary directory during tests");
    }
    return resolvedPath;
}

/**
 * Resolve the command list path.
 *
 * @internal Test-only seam for validating the temporary-directory guard.
 * @returns {string}
 */
export function resolveCommandPath() {
    const defaultPath = './data/command_List.json';
    const configuredPath = process.env.COMMAND_LIST_PATH;
    if (!configuredPath) {
        return defaultPath;
    }
    if (process.env.NODE_ENV !== "test") {
        console.warn("[Command] Ignoring COMMAND_LIST_PATH outside the test environment.");
        return defaultPath;
    }

    const resolvedPath = path.resolve(configuredPath);
    const temporaryRoot = path.resolve(os.tmpdir());
    const relativePath = path.relative(temporaryRoot, resolvedPath);
    if (!relativePath || relativePath.startsWith("..") || path.isAbsolute(relativePath)) {
        throw new Error("COMMAND_LIST_PATH must point to a file within the temporary directory during tests");
    }
    return resolvedPath;
}

const eventMode_Path = resolveEventModePath();
import AuthDataHelper from "./AuthDataHelper.js";
import IncentiveHelper from "./IncentiveHelper.js";
import QuoteHelper, {castIdToNumber} from "./QuoteHelper.js";
import {
    EventModeState,
    canManageEventMode,
    parseChatCommand,
    shouldProcessChatCommand
} from "./EventModeHelper.js";
import {
    FOLLOWAGE_REQUEST_TIMEOUT_MS,
    FOLLOWER_SCOPE,
    FollowageHelper,
    hasFollowerScope
} from "./FollowageHelper.js";
import { writeJsonFileAtomicSync as writeAtomicSync } from "./fileUtils.js";
import {
    TimedMessagesScheduler,
    MAX_INTERVAL_MINUTES,
    MIN_INTERVAL_MINUTES,
    formatTimerList,
    hasTimerResponse,
    isTimersEnabled,
    isValidIntervalMinutes,
    parseActivityWindowMinutes,
    selectTimedRecords
} from "./TimedMessagesHelper.js";
import { WebSocketServer } from "ws";
import express from "express"
import http from "node:http";
import { formatAxiosError, redactSensitiveUrl, redactSensitiveData } from "./errorUtils.js";
import {
    createSequentialLock,
    processStreamStartStreak,
    validateCommandArguments,
    TwitchAuthPipeline,
    TWITCH_AUTH_URL,
    TWITCH_TOKEN_URL,
    TWITCH_VALIDATE_URL,
    TWITCH_API_BASE_URL
} from "./pipelineUtils.js";

import {
    parseIsoDateTime,
    getUtcNowIsoString,
    isNewStreamAttendanceSession,
    calculateUserStreakProgression,
    StreamAttendanceSessionTracker,
    getStreamerTimezone,
    getStreamerUtcOffset,
    getStreamerIsoString,
    setStreamerTimezone,
    getMonotonicMs
} from "./timeUtils.js";

export { TWITCH_AUTH_URL, TWITCH_TOKEN_URL, TWITCH_VALIDATE_URL, TWITCH_API_BASE_URL };

import querystring from "qs"
//Include line reading module
import fs from "fs"
import crypto from "crypto"

// Ensure data directory exists
const dataDir = './data';
if (!fs.existsSync(dataDir)) {
    console.log('Creating data directory...');
    fs.mkdirSync(dataDir, { recursive: true });
}

// Initialize data files if they don't exist
const defaultFiles = [
    { path: quote_Path, content: [] },
    { path: streak_Path, content: {} },
    { path: command_Path, content: [] },
    { path: eventMode_Path, content: { enabled: false } }
];

defaultFiles.forEach(({ path, content }) => {
    if (!fs.existsSync(path)) {
        console.log(`Creating default ${path}...`);
        try {
            writeAtomicSync(path, content, { spaces: 2, EOL: "\n" });
        } catch (error) {
            console.error(`Failed to create ${path}:`, error);
        }
    }
});

const eventModeState = new EventModeState(eventMode_Path);
try {
    eventModeState.load();
    console.info(`[EventMode] Event mode is ${eventModeState.isEnabled() ? "ON" : "OFF"}`);
} catch (error) {
    console.error("[EventMode] Could not load the event mode state:", error);
}

try {
    if (fs.existsSync(streak_Path)) {
        const initialStreakData = jsonfile.readFileSync(streak_Path);
        if (initialStreakData?.Timezone) {
            setStreamerTimezone(initialStreakData.Timezone);
        }
    }
} catch (e) {
    console.warn("[Streaks] Could not load persisted timezone from streak file:", e.message);
}

const streamAttendanceTracker = new StreamAttendanceSessionTracker();

const t1Value = 3.60;
const t2Value = 6.00;
const t3Value = 17.50;
const primeValue = 2.50;
//const t1Value = 1;
//const t2Value = 2;
//const t3Value = 6;
//const primeValue = 1;
const broadcasterID = process.env.BROADCASTER_ID;
const channelName = process.env.BROADCASTER_NAME;
//details for Twitch OAuth
const clientId = process.env.CLIENT_ID;
const clientSecret = process.env.CLIENT_SECRET;
const yt_clientId = process.env.YT_CLIENT_ID;
const yt_clientSecret = process.env.YT_CLIENT_SECRET;
const botID = process.env.BOT_ID;
const botName = process.env.BOT_NAME;
const INCENTIVEPATH = process.env.INCENTIVE_PATH;
var incentiveAmount;
var incentiveGoal;
const scopes = [
    'bits:read',
    'channel:read:subscriptions',
    'channel:read:guest_star',
    'channel:read:goals',
    'channel:read:polls',
    'channel:read:predictions',
    'channel:read:redemptions',
    'channel:read:hype_train',
    'moderator:read:followers',
    'moderator:read:shoutouts',
    'moderation:read',
    'channel:moderate',
    'moderator:manage:banned_users',
    'user:read:chat',
    'channel:bot',
    'user:read:chat',
    'user:write:chat',
    'user:bot',
    'moderator:read:blocked_terms',
    'moderator:read:chat_settings',
    'moderator:read:unban_requests',
    'moderator:read:banned_users',
    'moderator:read:chat_messages',
    'moderator:read:moderators',
    'moderator:read:vips'
];

const yt_scopes = [
];
//Variables for the !server command
var servers = ["the Hyrule", "the BOP", "the Eorzean", "the Aether",
    "Your Mom's ", "the Zebes", "the Adamantoise", "the Atlantis",
    "the South America", "the Greenland", "the Timber Hearth",
    "the Mars", "the US West", "the US East", "the Nibel",
    "the Australia", "the Europe", "the Antarctica"];

//Quote function Allow List
var allow_List = ["baeginning", "caeshura", "chocolatedave", "clockworkophelia",
    "drawize", "feff", "flockhead", "ghoststrike49",
    "ghoul02", "grimelios", "itsjustatank",
    "jayo_exe", "kirbymastah", "mayeginz", "neoashetaka",
    "notsonewby", "ogndrahcir", "orgran", "pancakeninjagames", "porkduckrice", "roosesr",
    "shadomagi", "sheepyamaya", "sigmasin", "kiara_tv", "smashysr", "sonicshadowsilver2",
    "spikevegeta", "stingerpa", "terra21", "thedragonfeeney", "trojandude12", "tsubasaakari",
    "vellhart", "vulajin", "woodenbarrel", "yagamoth", "billyboyrutherford", "violaxcore",
    "keizaron", "myriachan", "smulchypansie", "opheliaway", "sakoneko", "abelltronics17",
    "foung_shui", "eddie", "v0oid", "J_o_n_i_d_T_h_e_1_s_t_", "froggythighs", "lenaflieder", "zoiteki", "shoujo", "justanyia", "shinobufujiko", "minikitty", "pofflecakey", "bobbeigh", "dangers"]

const oAuthPort = 3000;
const redirectUri = 'http://127.0.0.1:' + oAuthPort;

//variables to store auth-related data
let validationTicker = null;
let validationIntervalMs = 1000 * 600;
let setIntervalFn = setInterval;
let clearIntervalFn = clearInterval;

function startValidationTicker(intervalMs = validationIntervalMs, timerFn = setIntervalFn) {
    if (validationTicker) {
        clearIntervalFn(validationTicker);
        validationTicker = null;
    }
    if (intervalMs > 0 && typeof timerFn === "function") {
        validationTicker = timerFn(() => {
            authPipeline.validateAccessToken().catch((err) => {
                console.error("[Auth] Scheduled token validation error:", formatAxiosError(err));
            });
        }, intervalMs);
    }
}

const authData = new AuthDataHelper();
let websockets = [];
let socket = null;

//setup for server that will listen for OAuth stuff so we can get our Access Token when the user consents
const authListener = express();
let authServerInstance = null;
let authServerState = "stopped";
let authServerClosePromise = null;
let authRoutesConfigured = false;

function configureAuthRoutes(options = {}) {
    if (options && typeof options === "object") {
        if (options.validationIntervalMs !== undefined) {
            validationIntervalMs = options.validationIntervalMs;
        }
        if (typeof options.setIntervalFn === "function") {
            setIntervalFn = options.setIntervalFn;
        }
        if (typeof options.clearIntervalFn === "function") {
            clearIntervalFn = options.clearIntervalFn;
        }
    }
    if (authRoutesConfigured) {
        return;
    }
    authListener.get("/", handleOAuthCallbackRoute);
    authRoutesConfigured = true;
}

function ensureAuthListener(options = {}) {
    configureAuthRoutes();
    const listenerPort = options.port ?? oAuthPort;
    if (!Number.isInteger(listenerPort) || listenerPort < 0 || listenerPort > 65535) {
        throw new RangeError("OAuth listener port must be an integer between 0 and 65535");
    }
    const autoStart = options.autoStartListener ?? (process.env.AUTO_START_AUTH_LISTENER !== "false");
    if (!autoStart) {
        return authServerInstance;
    }
    if (!authServerInstance) {
        authServerState = "starting";
        const server = authListener.listen(listenerPort, () => {
            if (authServerInstance === server) {
                authServerState = "listening";
            }
            const address = server.address();
            const activePort = typeof address === "object" && address ? address.port : listenerPort;
            console.info(`[Auth] OAuth callback listener active on port ${activePort}`);
        });
        authServerInstance = server;
        server.once("error", (error) => {
            console.error(`[Auth] OAuth callback listener failed: ${error.message}`);
            if (authServerInstance === server) {
                authServerInstance = null;
                authServerState = "stopped";
            }
        });
        server.once("close", () => {
            if (authServerInstance === server) {
                authServerInstance = null;
                authServerState = "stopped";
            }
        });
    }
    return authServerInstance;
}

/**
 * Close the OAuth callback listener when it is active.
 *
 * @returns {Promise<void>}
 */
function closeAuthListener() {
    if (authServerClosePromise) {
        return authServerClosePromise;
    }
    const currentAuthServer = authServerInstance;
    if (!currentAuthServer || authServerState === "stopped") {
        authServerInstance = null;
        return Promise.resolve();
    }
    authServerClosePromise = new Promise((resolve, reject) => {
        const finish = (error) => {
            if (authServerInstance === currentAuthServer) {
                authServerInstance = null;
            }
            authServerState = "stopped";
            authServerClosePromise = null;
            if (error && error.code !== "ERR_SERVER_NOT_RUNNING") {
                reject(error);
                return;
            }
            resolve();
        };
        const closeServer = () => {
            if (typeof currentAuthServer.closeAllConnections === "function") {
                currentAuthServer.closeAllConnections();
            }
            currentAuthServer.close(finish);
        };
        if (authServerState === "listening") {
            closeServer();
            return;
        }
        if (authServerState === "starting") {
            const handleListening = () => {
                currentAuthServer.removeListener("error", handleError);
                closeServer();
            };
            const handleError = (error) => {
                currentAuthServer.removeListener("listening", handleListening);
                finish(error);
            };
            currentAuthServer.once("listening", handleListening);
            currentAuthServer.once("error", handleError);
            return;
        }
        finish();
    });
    return authServerClosePromise;
}

async function notifyAuthRequired(reason, authUrl) {
    const webhookUrl = process.env.AUTH_WEBHOOK_URL;
    if (webhookUrl) {
        try {
            const sanitizedWebhookUrl = redactSensitiveUrl(authUrl);
            await axios.post(webhookUrl, {
                event: 'auth_required',
                reason: reason,
                auth_url: sanitizedWebhookUrl,
                timestamp: getUtcNowIsoString()
            }, { timeout: 5000 }).catch(err => {
                console.error('[Auth] Failed to send auth webhook alert:', formatAxiosError(err));
            });
        } catch (e) {
            console.error('[Auth] Webhook dispatch error:', e.message);
        }
    }

    console.info("================================================================================");
    console.info("ACTION REQUIRED: " + reason);
    console.info("Please visit the following URL to authorize the bot:");
    console.info(authUrl);
    console.info("Once authorized, return here and the bot will resume automatically.");
    console.info("================================================================================");
}

function shouldExitOnAuthFailure() {
    const authAction = (process.env.AUTH_FAILURE_ACTION || (process.env.EXIT_ON_AUTH_FAILURE === 'true' ? 'exit' : 'wait')).toLowerCase();
    return authAction === 'exit';
}

async function performGracefulExit(options = {}) {
    console.error("[Auth] Initiating graceful shutdown due to unrecoverable auth requirement (AUTH_FAILURE_ACTION=exit).");
    try {
        if (validationTicker) {
            clearIntervalFn(validationTicker);
            validationTicker = null;
        }
        timedMessagesScheduler.stop();
        if (livePollTimer) {
            clearInterval(livePollTimer);
            livePollTimer = null;
        }
        if (streamInfo) {
            clearTimeout(streamInfo);
            streamInfo = null;
        }
        authData.saveDataImmediate();

        const closePromises = [];
        const currentAuthServer = options.authServer !== undefined ? options.authServer : authServerInstance;
        if (currentAuthServer && typeof currentAuthServer.close === 'function') {
            closePromises.push(new Promise((resolve) => {
                try {
                    currentAuthServer.close(() => resolve());
                } catch (closeErr) {
                    console.warn('[Auth] Error closing auth server during shutdown:', closeErr.message);
                    resolve();
                }
            }));
        }

        const currentSocket = options.socket !== undefined ? options.socket : (typeof socket !== 'undefined' ? socket : null);
        const currentWebsockets = options.websockets !== undefined ? options.websockets : (typeof websockets !== 'undefined' ? websockets : []);

        if (currentSocket && typeof currentSocket.close === 'function') {
            if (Array.isArray(currentWebsockets)) {
                for (const ws of currentWebsockets) {
                    try {
                        ws.close();
                    } catch (wsErr) {
                        console.warn("[Auth] Error closing websocket during shutdown:", wsErr.message);
                    }
                }
            }
            try {
                currentSocket.close();
            } catch (sockErr) {
                console.warn("[Auth] Error closing socket during shutdown:", sockErr.message);
            }
        }

        if (closePromises.length > 0) {
            await Promise.race([
                Promise.allSettled(closePromises),
                new Promise((resolve) => setTimeout(resolve, 2000))
            ]);
        }
    } catch (cleanupErr) {
        console.error('[Auth] Cleanup error before exit:', cleanupErr.message);
    }
    if (options.exitProcess !== false) {
        process.exit(1);
    }
}

let authExitTimer = null;
const parsedGrace = parseInt(process.env.AUTH_EXIT_GRACE_PERIOD_MS || "120000", 10);
const AUTH_EXIT_GRACE_PERIOD_MS = Number.isFinite(parsedGrace) && parsedGrace > 0 ? parsedGrace : 120000;

function scheduleGracefulAuthExit() {
    if (!shouldExitOnAuthFailure()) {
        return;
    }
    if (!authExitTimer) {
        console.warn(`[Auth] AUTH_FAILURE_ACTION=exit configured. Bot will shut down in ${AUTH_EXIT_GRACE_PERIOD_MS / 1000}s if authorization is not completed.`);
        authExitTimer = setTimeout(async () => {
            authExitTimer = null;
            if (!authPipeline.broadcasterAuthReady || !authPipeline.botAuthReady) {
                await performGracefulExit();
            }
        }, AUTH_EXIT_GRACE_PERIOD_MS);
    }
}

function cancelGracefulAuthExit() {
    if (authExitTimer) {
        console.info('[Auth] Canceling scheduled shutdown: authorization recovered.');
        clearTimeout(authExitTimer);
        authExitTimer = null;
    }
}

const authPipeline = new TwitchAuthPipeline({
    authData,
    axios,
    clientId,
    clientSecret,
    redirectUri,
    scopes,
    tokenUrl: TWITCH_TOKEN_URL,
    validateUrl: TWITCH_VALIDATE_URL,
    authUrl: TWITCH_AUTH_URL,
    cooldownMs: 10000,
    onInitialValidation: () => {
        handleInitialAuthValidation();
    },
    notifyAuthRequired: async (reason, authUrl, accountKey, accountName) => {
        if (process.env.AUTO_START_AUTH_LISTENER !== "false") {
            ensureAuthListener();
        }
        await notifyAuthRequired(`[${accountName}] ${reason}`, authUrl);
        if (shouldExitOnAuthFailure()) {
            scheduleGracefulAuthExit();
        }
    }
});

const commandFileLock = createSequentialLock();

async function handleOAuthCallbackRoute(req, res) {
    try {
        if (!req.query.code) {
            const sanitizedQuery = redactSensitiveData({ ...req.query });
            console.warn("[Auth] Received authorization callback without code parameter:", sanitizedQuery);
            if (!res.headersSent) {
                res.status(400).send("Authorization failed: missing authorization code or access denied.");
            }
            return;
        }

        const stateNonce = req.query.state;
        const result = await authPipeline.handleOAuthCallback(req.query.code, stateNonce);

        if (result.status !== 200) {
            console.warn("[Auth] Authorization callback error:", result.error);
            if (!res.headersSent) {
                res.status(result.status).send(result.error);
            }
            return;
        }

        cancelGracefulAuthExit();
        if (!res.headersSent) {
            res.send(result.message);
        }

        await authPipeline.validateAccessToken().catch((err) => {
            console.error("[Auth] Background validation failed following OAuth callback:", formatAxiosError(err));
        });
        startValidationTicker();
    } catch (err) {
        console.error("[Auth] Unhandled error during authorization callback:", formatAxiosError(err) || err?.message || String(err));
        if (!res.headersSent) {
            res.status(500).send("Internal Server Error during authorization callback.");
        }
    }
}

configureAuthRoutes();

//Begin the auth process by opening the user's browser to the consent screen
function startAuth(reason = "Twitch Authorization Needed", accountKey = "twitchBroadcaster", accountName = "Broadcaster", options = {}) {
    ensureAuthListener(options);
    return authPipeline.startAuth(reason, accountKey, accountName);
}

//helper to refresh a single account token with exponential backoff for transient errors
function refreshSingleToken(accountKey, accountName) {
    return authPipeline.refreshSingleToken(accountKey, accountName);
}

//attempt to refresh the Access Token using the Refresh Token
function refreshAccessToken() {
    return authPipeline.refreshAccessToken();
}

//attempt to validate the Access Token to be sure it is still valid
function validateAccessToken() {
    return authPipeline.validateAccessToken();
}

function ensureBroadcasterAuth() {
    return authPipeline.ensureBroadcasterAuth();
}

function ensureBotAuth() {
    return authPipeline.ensureBotAuth();
}

export {
    authListener,
    handleOAuthCallbackRoute,
    commandFileLock,
    authPipeline,
    startAuth,
    refreshSingleToken,
    refreshAccessToken,
    validateAccessToken,
    ensureBroadcasterAuth,
    ensureBotAuth,
    ensureAuthListener,
    closeAuthListener,
    configureAuthRoutes,
    performGracefulExit,
    startValidationTicker,
    startBot,
    tesManager,
    updateStreaks,
    streamAttendanceTracker,
    handleTimedCommandsInterval,
    handleTimerCommand,
    timedMessagesScheduler,
    handleChatMessage,
    eventModeState,
    messageHandler
};

// Test-only seams for deterministic behavioral coverage.
export {
    apiGetRequest,
    checkFollowerScope,
    getActiveDuelTimeoutCount,
    getDuelQueueLength,
    processDuelQueue,
    getBadgeVersion,
    resetBadgeCache,
    setBadgeFetchDefaults,
    setBadgeApiGetRequest,
    BADGE_CACHE_TTL_MS,
    BADGE_RETRY_MIN_INTERVAL_MS,
    BADGE_STALE_WARNING_MS,
    BADGE_REQUEST_TIMEOUT_MS,
    websockets,
    ensureWebSocketServer,
    sendToAllChatWidgets,
    sweepStaleChatWidgets,
    rejectChatWidget,
    resetRejectedOriginLog
};


//send a GET request to the Twitch API
async function apiGetRequest(method, parameters, timeoutMs) {
    return authPipeline.withAuthRetry("twitchBroadcaster", "Broadcaster", async () => {
        const requestQueryString = querystring.stringify(parameters);
        const axiosConfig = {
            headers: {
                "Authorization": "Bearer " + authData.read("twitchBroadcaster.access_token"),
                "Client-Id": clientId
            }
        };
        if (timeoutMs) {
            axiosConfig.timeout = timeoutMs;
        }
        const response = await axios.get(TWITCH_API_BASE_URL + "/" + method + "?" + requestQueryString, axiosConfig);
        return response.data;
    });
}

//send a POST request to the Twitch API
async function apiPostRequest(method, parameters, data) {
    return authPipeline.withAuthRetry("twitchBroadcaster", "Broadcaster", async () => {
        const requestQueryString = querystring.stringify(parameters);
        const axiosConfig = {
            headers: {
                "Authorization": "Bearer " + authData.read("twitchBroadcaster.access_token"),
                "Client-Id": clientId,
                "Content-Type": "application/json"
            }
        };
        const response = await axios.post(TWITCH_API_BASE_URL + "/" + method + "?" + requestQueryString, data, axiosConfig);
        return response.data;
    });
}

async function apiPostRequestBot(method, parameters, data) {
    return authPipeline.withAuthRetry("twitchBot", "Bot", async () => {
        const requestQueryString = querystring.stringify(parameters);
        const axiosConfig = {
            headers: {
                "Authorization": "Bearer " + authData.read("twitchBot.access_token"),
                "Client-Id": clientId,
                "Content-Type": "application/json"
            }
        };
        const response = await axios.post(TWITCH_API_BASE_URL + "/" + method + "?" + requestQueryString, data, axiosConfig);
        return response.data;
    });
}
//use the API to get Channel Data for a given broadcaster_id
//use this as a template if you want to make other shorthand functions to make common API stuff easier

function getChannelInfo(broadcaster_id) {
    return new Promise((resolve, reject) => {
        apiGetRequest('channels', { broadcaster_id: broadcaster_id })
            .then(data => resolve(data.data))
            .catch(error => reject(error))
    });
}

function getUserInfo(user_Name) {
    return new Promise((resolve, reject) => {
        apiGetRequest('users', { login: user_Name })
            .then(data => resolve(data.data))
            .catch(error => reject(error))
    });
}

// #region ==================== BADGES =====================

/**
 * Badge sets and versions from Twitch, kept apart per badge scope.
 * Global and channel badges share set IDs and version IDs, so mixing them in
 * one map lets a global version masquerade as a channel version.
 * @example
 * {
 *   channel: {
 *     "subscriber": {
 *       "1": {
 *         "image_url_4x": "https://path.to/some/badge.jpg",
 *         // many other properties
 *       },
 *       // many other versions
 *     },
 *     // many other sets
 *   },
 *   global: {
 *     // same shape, filled from the global badge endpoint
 *   }
 * }
 */
const badgesByScope = {
    channel: {},
    global: {}
};
let badgesLoaded = false;
let badgesLoadPromise = null;
let badgesLoadedAt = 0;
let badgesLastAttemptAt = null;
let badgeFailureCount = 0;
let badgeStaleWarned = false;
// Incremented on reset so a load started before the reset cannot repopulate the cache.
let badgeCacheGeneration = 0;
// Reload badges after this span so mid-stream badge uploads reach the overlay.
const BADGE_CACHE_TTL_MS = 5 * 60 * 1000;
// Failed loads retry sooner than the TTL without retrying on every message.
const BADGE_RETRY_MIN_INTERVAL_MS = 30 * 1000;
// Warn once when the served snapshot is older than this.
const BADGE_STALE_WARNING_MS = 30 * 60 * 1000;
// Bound each badge request so a black-holed call cannot hang forever.
const BADGE_REQUEST_TIMEOUT_MS = 10 * 1000;
const monotonicNow = () => performance.now();

/**
 * Add a badge API request's response data to the provided target object.
 * @param {Object} target - The target object to add the badge data to.
 * @param {Object[]} source - The source object containing the Twitch badge data.
 */
function addTwitchBadges(target, source) {
    for (const { set_id, versions } of source) {
        if (!target[set_id]) {
            // if the set_id doesn't exist in target, create an empty placeholder for later
            target[set_id] = {};
        }
        versions.forEach(version => {
            target[set_id][version.id] = version;
        });
    }
}

// Test-only indirection so the real wrappers can run against a stubbed HTTP call.
let badgeApiGetRequest = apiGetRequest;

/**
 * Replace the badge HTTP call.
 * @param {Function} [requestFn] - Replacement for `apiGetRequest`. Omit to restore the real call.
 */
function setBadgeApiGetRequest(requestFn) {
    badgeApiGetRequest = requestFn || apiGetRequest;
}

function getChannelBadges(broadcasterID) {
    return new Promise((resolve, reject) => {
        badgeApiGetRequest("chat/badges", { broadcaster_id: broadcasterID }, BADGE_REQUEST_TIMEOUT_MS)
            .then(data => resolve(data.data))
            .catch(error => reject(error))
    });
}

function getGlobalBadges() {
    return new Promise((resolve, reject) => {
        badgeApiGetRequest("chat/badges/global", undefined, BADGE_REQUEST_TIMEOUT_MS)
            .then(data => resolve(data.data))
            .catch(error => reject(error))
    });
}

const defaultChannelFetcher = (broadcasterId) => getChannelBadges(broadcasterId);
const defaultGlobalFetcher = () => getGlobalBadges();

const badgeFetchDefaults = {
    channel: defaultChannelFetcher,
    global: defaultGlobalFetcher
};

/**
 * Replace the default badge fetchers.
 * @param {Object} [fetchers] - Optional channel and global replacements. Omit to restore the Twitch fetchers.
 */
function setBadgeFetchDefaults(fetchers = {}) {
    badgeFetchDefaults.channel = fetchers.channel || defaultChannelFetcher;
    badgeFetchDefaults.global = fetchers.global || defaultGlobalFetcher;
}

async function loadBadges(channelFetcher, globalFetcher, generation, now) {
    const channelBadges = await channelFetcher(broadcasterID);
    const globalBadges = await globalFetcher();

    if (generation !== badgeCacheGeneration) {
        // a reset happened while this load was in flight
        return false;
    }

    // build both scopes first, so a failed fetch does not leave a half-filled cache
    const channelScope = {};
    const globalScope = {};
    addTwitchBadges(channelScope, channelBadges);
    addTwitchBadges(globalScope, globalBadges);

    badgesByScope.channel = channelScope;
    badgesByScope.global = globalScope;
    badgesLoaded = true;
    // freshness runs from completion, so a slow load does not eat the TTL
    badgesLoadedAt = now();
    badgeFailureCount = 0;
    badgeStaleWarned = false;
    return true;
}

/**
 * Reset the badge cache and fence any in-flight load.
 */
function resetBadgeCache() {
    badgesByScope.channel = {};
    badgesByScope.global = {};
    badgesLoaded = false;
    badgesLoadPromise = null;
    badgesLoadedAt = 0;
    badgesLastAttemptAt = null;
    badgeFailureCount = 0;
    badgeStaleWarned = false;
    badgeCacheGeneration += 1;
}

/**
 * Decide whether a badge load is due.
 * @param {number} now - Monotonic timestamp in milliseconds.
 * @returns {boolean}
 */
function shouldLoadBadges(now) {
    if (badgesLoaded && now - badgesLoadedAt < BADGE_CACHE_TTL_MS) {
        return false;
    }
    // pace both cold and failed refresh attempts
    if (badgesLastAttemptAt !== null && now - badgesLastAttemptAt < BADGE_RETRY_MIN_INTERVAL_MS) {
        return false;
    }
    return true;
}

/**
 * Resolve a badge version, preferring the channel scope over the global scope.
 * @param {string} set_id - Badge set ID from the chat message tags.
 * @param {string} version_id - Badge version ID from the chat message tags.
 * @returns {Object|undefined} The matching Twitch badge version object.
 */
function resolveBadgeVersion(set_id, version_id) {
    for (const scope of ["channel", "global"]) {
        const set = badgesByScope[scope][set_id];
        if (!set) {
            continue;
        }
        const version = set[version_id];
        if (version) {
            return version;
        }
    }
    return undefined;
}

/**
 * Resolve a badge version, preferring the channel scope over the global scope.
 * @param {string} set_id - Badge set ID from the chat message tags.
 * @param {string} version_id - Badge version ID from the chat message tags.
 * @param {Object} [options] - Test-only injection seam for the fetchers and clock.
 * @returns {Promise<Object|undefined>} The matching Twitch badge version object.
 */
async function getBadgeVersion(set_id, version_id, options = {}) {
    const now = options.now || monotonicNow;
    const warmCache = badgesLoaded;
    if (!badgesLoadPromise) {
        const attemptAt = now();
        if (shouldLoadBadges(attemptAt)) {
            const generation = badgeCacheGeneration;
            const channelFetcher = options.channel || badgeFetchDefaults.channel;
            const globalFetcher = options.global || badgeFetchDefaults.global;
            badgesLastAttemptAt = attemptAt;
            // share one in-flight load so concurrent messages do not fetch twice
            badgesLoadPromise = loadBadges(channelFetcher, globalFetcher, generation, now)
                .catch((error) => {
                    badgeFailureCount += 1;
                    if (!badgesLoaded) {
                        console.log("Total failure fetching badges:", error);
                        return;
                    }
                    const snapshotAge = Math.round(now() - badgesLoadedAt);
                    console.log(
                        `Badge refresh failed (${badgeFailureCount} in a row, snapshot age ${snapshotAge} ms):`,
                        error
                    );
                    if (!badgeStaleWarned && snapshotAge >= BADGE_STALE_WARNING_MS) {
                        badgeStaleWarned = true;
                        console.log(`Serving a badge snapshot older than ${BADGE_STALE_WARNING_MS} ms`);
                    }
                })
                .finally(() => {
                    if (generation === badgeCacheGeneration) {
                        badgesLoadPromise = null;
                    }
                });
        }
    }
    // a warm cache answers immediately; the refresh finishes in the background
    if (badgesLoadPromise && !warmCache) {
        await badgesLoadPromise;
    }
    const version = resolveBadgeVersion(set_id, version_id);
    if (version) {
        return version;
    }
    console.log(`Badge version not found for set_id: ${set_id}, version_id: ${version_id}`);
    return undefined;
}

// #endregion ==================== BADGES =====================


function serverBoop(user_id, duration, reason) {
    return new Promise((resolve, reject) => {
        apiPostRequest('moderation/bans', { broadcaster_id: broadcasterID, moderator_id: broadcasterID }, { "data": { "user_id": user_id, "duration": duration, "reason": reason } })
            .then(data => resolve(data.data))
            .catch(error => {
                console.log("Error when doin' a boop");
                setTimeout(() => { postMessage(botID, 'kiawaBONK kiawaBONK') }, 3000);
                setTimeout(() => { postMessage(botID, 'kiawaWat') }, 6000);
                setTimeout(() => { postMessage(botID, 'kiawaPuff') }, 8000);
                setTimeout(() => { postMessage(botID, 'kiawaBONK kiawaBONK kiawaBONK') }, 11000);
                setTimeout(() => { postMessage(botID, 'kiawaDed') }, 13000);

            });
        postMessage(botID, 'kiawaBONK');
    });
}

let postMessageOverride = null;

function postMessage(user_id, message) {
    if (postMessageOverride) {
        return postMessageOverride(user_id, message);
    }
    return apiPostRequestBot('chat/messages', { broadcaster_id: broadcasterID, sender_id: user_id, message: message })
        .then(data => ({ ok: true, data }))
        .catch(error => {
            console.error('[Bot] Failed to send chat message:', formatAxiosError(error));
            return { ok: false, error: formatAxiosError(error) };
        });
}

/**
 * Replace the outbound chat send, so tests can observe chat text without the API.
 *
 * @param {((user_id: string, message: string) => unknown) | null} handler
 * @returns {void}
 */
export function setPostMessageOverride(handler) {
    postMessageOverride = handler;
}

//handle changes to the status of the auth-data file
function handleAuthFileStatusChange(status) {
    console.info('Auth File status changed: ' + status);
    if (status === 'loaded') {
        //data has been loaded at app start.  Proceed with the rest of the bot stuff
        validateAccessToken();

    }

}

function InitializeIncentive() {
    incentiveAmount = incentiveData.read('incentive.amount');
    incentiveGoal = incentiveData.read('incentive.goal');
}

function handleIncentiveFileStatusChange(status) {
    console.info('Incentive File status changed: ' + status);
    if (status === 'loaded') {
        //data has been loaded at app start.  Proceed with the rest of the bot stuff
        InitializeIncentive();
    }

}

//Things to do when the Twitch auth is initially validated
function handleInitialAuthValidation() {
    //as an example, we'll fetch the channel info once we know the token's good to show the API is working
    getChannelInfo(broadcasterID)
        .then(channel_data => {
            console.info('Got channel data!', channel_data);
        })
        .catch(error => {
            console.error('[Auth] Failed to fetch initial channel data:', formatAxiosError(error));
        });
    checkFollowerScope();
}

/**
 * Warn when the broadcaster token cannot read followers, because !followage
 * reports neither missing access nor failed lookups in chat.
 *
 * @returns {Promise<void>}
 */
async function checkFollowerScope() {
    try {
        const response = await axios.get(TWITCH_VALIDATE_URL, {
            headers: { "Authorization": "Bearer " + authData.read("twitchBroadcaster.access_token") },
            timeout: FOLLOWAGE_REQUEST_TIMEOUT_MS
        });
        if (!hasFollowerScope(response.data)) {
            console.warn(`[Followage] The broadcaster token lacks ${FOLLOWER_SCOPE}. `
                + "Reauthorize the broadcaster account to use !followage.");
        }
    } catch (error) {
        console.warn(`[Followage] Could not check the broadcaster token for ${FOLLOWER_SCOPE}:`, formatAxiosError(error));
    }
}
//start up the incentive handler
const incentiveData = new IncentiveHelper();
const quoteData = new QuoteHelper(quote_Path, writeAtomicSync);
const followageHelper = new FollowageHelper({
    fetchFollowers: (userId) => apiGetRequest(
        "channels/followers",
        { broadcaster_id: broadcasterID, user_id: userId },
        FOLLOWAGE_REQUEST_TIMEOUT_MS
    )
});

async function startBot(options = {}) {
    if (options && typeof options === "object") {
        if (options.validationIntervalMs !== undefined) {
            validationIntervalMs = options.validationIntervalMs;
        }
        if (typeof options.setIntervalFn === "function") {
            setIntervalFn = options.setIntervalFn;
        }
        if (typeof options.clearIntervalFn === "function") {
            clearIntervalFn = options.clearIntervalFn;
        }
    }
    const autoStartListener = options.autoStartListener ?? (process.env.AUTO_START_AUTH_LISTENER !== "false");
    if (autoStartListener) {
        ensureAuthListener();
    }
    authData.statusCallback = handleAuthFileStatusChange;
    authData.loadData();
    const validationPromise = validateAccessToken();
    startValidationTicker();
    incentiveData.statusCallback = handleIncentiveFileStatusChange;
    await incentiveData.loadData();
    if (typeof tesManager !== "undefined" && tesManager && typeof tesManager.start === "function") {
        await tesManager.start();
    }
    return await validationPromise;
}
// if (!fs.existsSync(INCENTIVEPATH)) {
//     const content = incentiveData.read('incentive.command') + ' $' + Number(incentiveData.read('incentive.amount')).toFixed(2) + ' / $' + incentiveData.read('incentive.goal');
//     //const content = Number(incentiveData.read('incentive.amount')).toFixed(0) + '/' + incentiveData.read('incentive.goal');
//     fs.writeFile(INCENTIVEPATH, content, err => {
//         if (err) {
//             console.error(err);
//         } else {
//             // file written successfully
//         }
//     });
// }

//LISTENING SECTION

class TesManager {
    // TES doesn't provide strong typing, so some of these could be more detailed if we wanted to put in the effort.
    /** @typedef {(event: Event) => any} TesEventHandler */
    /** @typedef {{type: string, condition: object, callback?: TesEventHandler}} TesSubscriptionParams */
    /** @typedef {{type: string, id: string, condition: object, created_at: string}} Subscription */

    /** @type {TES} */
    #tes;

    /** @type {TesSubscriptionParams[]} */
    #pendingSubscriptions = [];

    /** @type {{[messageId: string]: NodeJS.Timeout}} */
    #recentlySeenEventIdentifiers = {};

    /** @type {{[subscriptionType: string]: Subscription}} */
    #subscriptionByType = {};

    constructor() {
        this.#tes = null;
    }

    start() {
        if (this.#tes) {
            return;
        }
        this.#tes = this.#buildTesInstance();
        if (this.#tes && this.#tes.on) { // if TES was able to auth properly
            this.#initializeSubscriptionQueue();
        } else {
            console.warn("TesManager can only auth at startup.  Please restart the bot once Twitch auth is complete.");
        }
    }

    /** @returns {TES} */
    #buildTesInstance() {
        try {
            const tes = new TES({
                identity: {
                    id: process.env.CLIENT_ID,
                    secret: process.env.CLIENT_SECRET,
                    accessToken: authData.read('twitchBroadcaster.access_token'),
                    refreshToken: authData.read('twitchBroadcaster.refresh_token')
                },
                listener: { type: "websocket", port: 8082 },
            });

            /**
             * Twitch revoked an EventSub subscription.  Maybe something related to the user revoking auth for the bot in general?
             * Nothing to be done here - resubscribing won't work on the fly, and your access token may even be entirely revoked.
             * 
             * @param {Subscription} subscription
             */
            const onRevocation = subscription => {
                console.error(`Subscription ${subscription.id} ${subscription.type} has been revoked.`);
            };
            tes.on("revocation", onRevocation);

            /**
             * TES and Twitch got disconnected - TES will handle reconnecting itself but not inherently resubscribing.
             * 
             * @param {{[subscriptionId: string]: {type: string, condition: object}}} subscriptionTypeAndConditionById
             */
            const onConnectionLost = subscriptionTypeAndConditionById => {
                const types = Object.values(subscriptionTypeAndConditionById).map(({ type }) => type).sort().join(", ");
                console.warn(`Connection lost for subscription types ${types}; let's repair them.`);
                this.#repairSubscriptions();
            };
            tes.on("connection_lost", onConnectionLost);

            return tes;
        } catch (error) {
            //let's assume any error here is due to a bad access token and re-auth
            const warning = () => console.error("TES failed to initialize.  Could just be an authentication error - try restarting the bot after you reauth.", error);
            warning();

            if (process.env.AUTO_START_AUTH_LISTENER !== "false") {
                startAuth("EventSub initialization failed: authentication required", "twitchBroadcaster", "Broadcaster");
            }
            return { queueSubscription: warning }; // calls to queueSubscription won't crash the bot entirely
        }
    }

    #initializeSubscriptionQueue() {
        let queueHeat = 0;

        // Handle queued subscription requests one-by-one to respect Twitch rate limiting
        const handleQueue = (async () => {
            const input = this.#pendingSubscriptions.shift();
            if (input) {
                queueHeat = queueHeat + 1;

                const { type, condition, callback } = input;

                // If there was a connection_lost event, TesManager doesn't retain the callback from that subscription.  callback will be undefined.
                // But the event listener (from TES#on) hasn't been unregistered, so we don't need to add a second listener.
                if (typeof callback === "function") {
                    const wrappedCallback = this.#preventDuplicateEvents(callback);
                    this.#tes.on(type, wrappedCallback);
                }

                try {
                    const existingSubscription = this.#subscriptionByType[type];
                    if (existingSubscription) {
                        console.log(`Oh no! We already have a subscription for ${type}.  Heck whatever this is.  Repairing subscriptions just in case...`);
                        this.#repairSubscriptions();
                    }
                    else {
                        const subscription = await this.#tes.subscribe(type, condition);
                        console.log(`Subscription to event type ${type} successful`, subscription);
                        this.#subscriptionByType[subscription.type] = subscription;
                    }
                }
                catch (error) {
                    console.log(`Error subscribing to event type ${type}.  Will try again shortly.`, error);
                    this.#pendingSubscriptions.push(input);
                }
            }
            else {
                // There was no pending subscription.  The delay can cool down a bit.
                if (queueHeat > 0) {
                    // console.log("Subscription queue cooling down...");
                    queueHeat = queueHeat - 1;
                }
            }
            // The math is arbitrary, but generally queueHeat should provide some sort of exponential backoff
            setTimeout(handleQueue, 100 * Math.pow(1 + (queueHeat / 2), 2))
        });

        handleQueue();
    }

    /**
     * @see https://dev.twitch.tv/docs/eventsub/#handling-duplicate-events
     * 
     * @param {(event: Event, subscription: Subscription) => void} callback
     * @returns {(event: Event, subscription: Subscription) => void}
     */
    #preventDuplicateEvents(callback) {
        return (event, subscription) => {
            const uniqueEventIdentifier = this.#getUniqueEventIdentifier(event, subscription);
            if (uniqueEventIdentifier) {
                const timeout = this.#recentlySeenEventIdentifiers[uniqueEventIdentifier];
                if (!timeout) {
                    // The timeout does not exist.  This is the first time we've seen this event recently.
                    // Create a timeout for a few seconds to check for future duplicates, and then handle the event itself.

                    // We don't want to save every UEID we see for the entire lifetime of the bot (or beyond).  That's just leaking memory needlessly.
                    // This message receipt will self destruct in 5 seconds.
                    this.#recentlySeenEventIdentifiers[uniqueEventIdentifier] = setTimeout(() => delete this.#recentlySeenEventIdentifiers[uniqueEventIdentifier], 5000);

                    callback(event, subscription);
                }
                else {
                    // The timeout already exists.  The message is a duplicate.
                    // Don't handle this message, but restart the timeout.
                    console.log(`Deduping event ${subscription.type}`, uniqueEventIdentifier);
                    timeout.refresh();

                    // While we're at it, let's repair the subscriptions in case this is evidence of a duplicate subscription and not just a resent message
                    console.log(`Duplicate message detected; let's repair the subscriptions.`)
                    this.#repairSubscriptions();
                }
            }
            else {
                // https://dev.twitch.tv/docs/eventsub/#handling-duplicate-events says all messages contain a message_id to allow deduplication.
                // They are liars.  Many events do not contain a message_id.  Just pass through to the provided callback.
                callback(event, subscription);
            }
        };
    }

    /**
     * @param {(event: Event, subscription: Subscription) => void} callback
     * @returns {string | number | null}
     */
    #getUniqueEventIdentifier(event, subscription) {
        const type = subscription.type;

        // If we need to NOT deduplicate an event for some reason, we can return early here.  Maybe based on subscription type?
        const typesThatShouldNotBeDeduped = [
            // "channel.chat.message_from_jonid"
        ];
        if (typesThatShouldNotBeDeduped.includes(type)) {
            return null;
        }

        // Chat message events typically have a message_id field.  If it exists, we should probably use it.
        if (event.message_id) {
            return event.message_id;
        }

        // similar to message_id, many event types do have a single field we can use to deduplicate the occurrence.  See if that's a known case.
        const simpleFieldLookupsByType = {
            "channel.channel_points_custom_reward_redemption.add": "id",
        };
        const possiblyUniqueFieldName = simpleFieldLookupsByType[type];
        if (possiblyUniqueFieldName) {
            return event[possiblyUniqueFieldName];
        }

        // No idea how this event can be deduplicated.  Let's serialize the whole thing as JSON and hope Twitch is sending identical payloads.
        return JSON.stringify(event);
    }

    // https://dev.twitch.tv/docs/eventsub/manage-subscriptions/#getting-the-list-of-events-you-subscribe-to
    // Lot of assumptions around wanting at most one handler per type, and disregarding condition.  That's fine for Kiara today.
    // This method might also benefit from synchronization and/or a short debounce.
    async #repairSubscriptions() {
        console.log(`made it to before the repairSubscriptions try statement`);
        try {
            console.log(`Repairing EventSub subscriptions...`);
            const cachedSubs = Object.values(this.#subscriptionByType);
            const twitchSubs = (await this.#tes.getSubscriptions())?.data ?? [];
            // console.log(typeof twitchSubs, twitchSubs, JSON.stringify(twitchSubs));
            const subTypes = new Set([...cachedSubs, ...twitchSubs].map(sub => sub.type));
            console.log(`Repairing EventSub subscriptions with types ${[...subTypes].join(", ")}`);
            for (const type of subTypes) {
                console.log(`We are inside the 1st for statement`);
                console.log(type);
                try {
                    console.log(`We are inside the 2nd try statement`);
                    const allSubs = twitchSubs.filter(sub => sub.type == type);
                    console.log(allSubs);
                    const existingSub = allSubs.find(sub => sub.id === this.#subscriptionByType[type]?.id);
                    console.log(existingSub);
                    const potentialReplacementSub = allSubs.find(sub => sub.status == "enabled" && sub.id != existingSub?.id);
                    console.log(potentialReplacementSub);
                    const fallbackCondition = existingSub?.condition ?? potentialReplacementSub?.condition ?? allSubs.find(s => s.condition)?.condition;
                    console.log(fallbackCondition);

                    // Any subs that aren't existingSub or potentialReplacementSub can't possibly be useful. Unsubscribe them all first.
                    for (const otherSub of allSubs) {
                        console.log('We are inside the 2nd for statement');
                        try {
                            if (otherSub !== existingSub && otherSub !== potentialReplacementSub) {
                                console.log(`Repairing EventSub subscriptions: removing duplicate, ${type} ${otherSub.status} ${otherSub.created_at} ${otherSub.id}`);
                                await this.#tes.unsubscribe(otherSub.id);
                            }
                        }
                        catch (e) {
                            console.log(`Repairing EventSub subscriptions: failed to remove duplicate, ${type} ${otherSub.status} ${otherSub.created_at} ${otherSub.id}`, e);
                        }
                    }

                    // if existingSub thinks it's good, get rid of potentialReplacementSub also, and move on to the next type
                    if (existingSub?.status == "enabled") {
                        console.log('We are inside the 1st if statement');
                        if (potentialReplacementSub) {
                            try {
                                console.log(`Repairing EventSub subscriptions: removing duplicate, ${type} ${potentialReplacementSub.status} ${potentialReplacementSub.created_at} ${potentialReplacementSub.id}`);
                                await this.#tes.unsubscribe(potentialReplacementSub.id);
                            }
                            catch (e) {
                                console.log(`Repairing EventSub subscriptions: failed to remove duplicate, ${type} ${potentialReplacementSub.status} ${potentialReplacementSub.created_at} ${potentialReplacementSub.id}`, e);
                            }
                        }
                        continue; // next type
                    }

                    // if existingSub exists in a bad state, unsubscribe it and remove from cache
                    if (existingSub) {
                        console.log('We are inside the 2nd if statement');
                        try {
                            console.log(`Repairing EventSub subscriptions: removing stale, ${type} ${existingSub.status} ${existingSub.created_at} ${existingSub.id}`);
                            delete this.#subscriptionByType[type];
                            await this.#tes.unsubscribe(existingSub.id);
                        }
                        catch (e) {
                            console.log(`Repairing EventSub subscriptions: failed to remove stale, ${type} ${existingSub.status} ${existingSub.created_at} ${existingSub.id}`, e);
                        }
                    }

                    // if potentialReplacementSub exists (by definition in a good "enabled" state), put it in the cache
                    if (potentialReplacementSub) {
                        console.log(`Repairing EventSub subscriptions: replacing, ${type} ${potentialReplacementSub.status} ${potentialReplacementSub.created_at} ${potentialReplacementSub.id}`);
                        this.#subscriptionByType[type] = potentialReplacementSub;
                    }

                    // last thing - if we didn't wind up with a subscription in the cache of this type, try and make an entirely new one.
                    if (!this.#subscriptionByType[type]) {
                        console.log('We are inside the last if statement');
                        try {
                            console.log(`Repairing EventSub subscriptions: recreating ${type} with ${JSON.stringify(fallbackCondition)}`);
                            const hailMary = await this.#tes.subscribe(type, fallbackCondition);
                            this.#subscriptionByType[type] = hailMary;
                        }
                        catch (e) {
                            console.error(`Repairing EventSub subscriptions: failed to recreate ${type} with ${JSON.stringify(fallbackCondition)}:`, e.message);
                        }
                    }
                }
                catch (e) {
                    console.log(`Repairing EventSub subscriptions: completely failed to repair ${type}`, e);
                }
            }
        }
        catch (e) {
            console.log(`Repairing EventSub subscriptions: completely failed`, e);
        }
    }

    /**
     * @param {string} type
     * @param {object} condition
     * @param {TesEventHandler} callback
     * @returns void
     */
    queueSubscription(type, condition, callback) {
        this.#pendingSubscriptions.push({ type, condition, callback });
    }
}
const tesManager = new TesManager();
const subCondition = { broadcaster_user_id: broadcasterID};
const subCondition2 = { broadcaster_user_id: broadcasterID, user_id: broadcasterID};
const subConditionMod = { broadcaster_user_id: broadcasterID, moderator_user_id: broadcasterID};
const OVERLAY_WEBSOCKET_PORT = DEFAULT_OVERLAY_PORT;
const OVERLAY_HEARTBEAT_INTERVAL_MS = 30 * 1000;
const OVERLAY_MAX_CLIENTS = 64;
// Overlay clients never send application data, so a small frame cap is enough.
const OVERLAY_MAX_PAYLOAD_BYTES = 4 * 1024;
const OVERLAY_MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
const OVERLAY_CLOSE_TRY_AGAIN_LATER = 1013;
const OVERLAY_REJECT_CLOSE_TIMEOUT_MS = 5000;
const OVERLAY_ORIGINS_ENV = 'OVERLAY_ALLOWED_ORIGINS';
// Bind failures a supervisor restart can still fix.
const OVERLAY_FATAL_SERVER_ERROR_CODES = Object.freeze(['EADDRINUSE', 'EACCES']);
// Bounds a refusal so a peer that never closes cannot hold a socket until the OS timeout.
const OVERLAY_REJECT_UPGRADE_TIMEOUT_MS = 5000;
const OVERLAY_ORIGIN_LOG_MAX_CHARS = 200;
const OVERLAY_ORIGIN_LOG_MAX_ENTRIES = 128;
const OVERLAY_ORIGIN_LOG_INTERVAL_MS = 60 * 1000;
// Bare hosts. The IPv6 literal is bracketed when an origin is built.
const LOOPBACK_ORIGIN_HOSTS = Object.freeze(['127.0.0.1', 'localhost', '::1']);
let overlayHeartbeatTimer = null;
// Refused origins already warned about, in insertion order so the table stays bounded.
const rejectedOriginLog = new Map();

/**
 * Brackets an IPv6 host for use inside an origin.
 * @param {string} host
 * @returns {string}
 */
function formatOriginHost(host) {
    return host.includes(':') ? `[${host}]` : host;
}

/**
 * Builds the default origin allowlist for the dashboard port.
 * The literal "null" covers local file sources, and the same value is also sent by sandboxed iframes and data URLs.
 * @returns {string[]}
 */
function getDefaultOverlayOrigins() {
    const ports = new Set([DEFAULT_WEB_PORT]);
    const configuredPort = Number.parseInt(process.env.WEB_PORT ?? '', 10);
    if (Number.isInteger(configuredPort) && configuredPort > 0) {
        ports.add(configuredPort);
    }
    const origins = new Set(['null']);
    for (const port of ports) {
        for (const host of LOOPBACK_ORIGIN_HOSTS) {
            origins.add(`http://${formatOriginHost(host)}:${port}`);
        }
    }
    return [...origins];
}

/**
 * Canonicalizes one allowlist entry or incoming origin for comparison.
 * Lowercases, drops a trailing slash, drops a trailing host dot, and lets URL normalize a default port.
 * Unparseable text is kept as-is so a typo still shows up in the startup log instead of vanishing.
 * @param {string} value
 * @returns {string}
 */
function normalizeOrigin(value) {
    const trimmed = value.trim().toLowerCase().replace(/\/$/, '');
    if (trimmed === 'null' || trimmed === '*') {
        return trimmed;
    }
    try {
        return new URL(trimmed).origin.replace(/\.(?=:\d+$|$)/, '');
    }
    catch {
        return trimmed;
    }
}

/**
 * Reads a comma separated origin allowlist from the environment.
 * An unset variable returns null. A set but empty variable returns an empty list and rejects every origin.
 * @returns {string[] | null}
 */
function readOverlayOriginsFromEnv() {
    const raw = process.env[OVERLAY_ORIGINS_ENV];
    if (raw === undefined) {
        return null;
    }
    return raw.split(',').map((entry) => normalizeOrigin(entry)).filter(Boolean);
}

/**
 * Resolves the active origin allowlist. Explicit options win over the environment.
 * @param {{allowedOrigins?: string[]}} options
 * @returns {string[]}
 */
function resolveAllowedOrigins(options) {
    if (Array.isArray(options.allowedOrigins)) {
        return options.allowedOrigins.map((origin) => normalizeOrigin(origin));
    }
    return readOverlayOriginsFromEnv() ?? getDefaultOverlayOrigins();
}

/**
 * Checks an upgrade Origin against the allowlist.
 * A client that sends no Origin passes, so the allowlist constrains browser pages only. That gap is documented.
 * @param {string | undefined} origin
 * @param {string[]} allowedOrigins
 * @returns {boolean}
 */
function isOriginAllowed(origin, allowedOrigins) {
    if (!origin) {
        return true;
    }
    if (allowedOrigins.includes('*')) {
        return true;
    }
    return allowedOrigins.includes(normalizeOrigin(origin));
}

/**
 * Answers a refused upgrade with an explicit 403 before the WebSocket handshake completes.
 * The refusal is bounded: a peer that never reads or closes would otherwise hold the socket open until the OS gives up.
 * @param {import("node:net").Socket} tcpSocket
 * @param {string} message
 * @param {number} timeoutMs
 */
function rejectUpgrade(tcpSocket, message, timeoutMs) {
    tcpSocket.on('error', (error) => {
        console.debug('[WebSocket] Rejected upgrade socket error:', error.message);
    });
    tcpSocket.setTimeout(timeoutMs, () => {
        tcpSocket.destroy();
    });
    tcpSocket.end([
        'HTTP/1.1 403 Forbidden',
        'Content-Type: text/plain; charset=utf-8',
        `Content-Length: ${Buffer.byteLength(message)}`,
        'Connection: close',
        '',
        message
    ].join('\r\n'));
}

/**
 * Cuts an attacker-supplied origin down to a log-safe length.
 * @param {string} origin
 * @returns {string}
 */
function truncateOrigin(origin) {
    const text = String(origin).replace(/[\r\n]+/g, ' ');
    if (text.length <= OVERLAY_ORIGIN_LOG_MAX_CHARS) {
        return text;
    }
    return `${text.slice(0, OVERLAY_ORIGIN_LOG_MAX_CHARS)}...`;
}

/**
 * Records a refused origin while keeping the table bounded by insertion order.
 * @param {string} origin
 * @param {{lastLoggedAt: number, suppressed: number}} entry
 */
function rememberRejectedOrigin(origin, entry) {
    if (rejectedOriginLog.size >= OVERLAY_ORIGIN_LOG_MAX_ENTRIES) {
        rejectedOriginLog.delete(rejectedOriginLog.keys().next().value);
    }
    rejectedOriginLog.set(origin, entry);
}

/**
 * Warns about a refused origin once per interval instead of once per attempt.
 * A refused upgrade is cheap to retry, so an unbounded warning per attempt grows the log at the caller's rate.
 * @param {string} origin
 * @param {number} intervalMs
 */
function logRejectedOrigin(origin, intervalMs) {
    const text = truncateOrigin(origin);
    const now = Date.now();
    const previous = rejectedOriginLog.get(text);
    if (!previous) {
        rememberRejectedOrigin(text, { lastLoggedAt: now, suppressed: 0 });
        console.warn(`[WebSocket] Rejected upgrade from origin ${text}`);
        return;
    }
    if (now - previous.lastLoggedAt < intervalMs) {
        previous.suppressed += 1;
        return;
    }
    console.warn(
        `[WebSocket] Rejected upgrade from origin ${text} (repeated ${previous.suppressed + 1} more times)`
    );
    previous.lastLoggedAt = now;
    previous.suppressed = 0;
}

/**
 * Drops an overlay client from the broadcast registry.
 * @param {import("ws").WebSocket} connection
 */
function removeChatWidget(connection) {
    const index = websockets.indexOf(connection);
    if (index !== -1) {
        websockets.splice(index, 1);
    }
}

/**
 * Forgets which refused origins were already logged, so the next refusal warns again at once.
 */
function resetRejectedOriginLog() {
    rejectedOriginLog.clear();
}

/**
 * Attaches the per-socket error handling every overlay connection needs, accepted or refused.
 * @param {import("ws").WebSocket} connection
 */
function trackChatWidgetError(connection) {
    connection.on('error', (error) => {
        // Without a listener, an error event on one socket would be unhandled and could take the bot down.
        console.warn('[WebSocket] Client error:', error.message);
        removeChatWidget(connection);
        // Removal stops the heartbeat, so terminate here instead of trusting a follow-up close event.
        connection.terminate();
    });
}

/**
 * Tracks a newly connected overlay client and prunes it once it goes away.
 * Every browser source stays subscribed until its own socket closes, so any number of overlays can share the feed.
 * @param {import("ws").WebSocket} connection
 * @param {number} maxBufferedBytes
 */
function addChatWidget(connection, maxBufferedBytes) {
    connection.isAlive = true;
    connection.maxBufferedBytes = maxBufferedBytes;
    websockets.push(connection);
    console.debug(`[WebSocket] Client connected (${websockets.length} connected)`);

    connection.on('pong', () => {
        connection.isAlive = true;
    });
    connection.on('close', () => {
        removeChatWidget(connection);
        console.debug(`[WebSocket] Client disconnected (${websockets.length} connected)`);
    });
}

/**
 * Refuses an overlay client above the cap and terminates it if the close handshake stalls.
 * A refused socket stays outside the registry, so it cannot rely on the heartbeat to go away.
 * @param {import("ws").WebSocket} connection
 * @param {number} closeTimeoutMs
 */
function rejectChatWidget(connection, closeTimeoutMs) {
    const closeTimer = setTimeout(() => {
        if (connection.readyState !== WebSocket.CLOSED) {
            connection.terminate();
        }
    }, closeTimeoutMs);
    closeTimer.unref?.();
    connection.once('close', () => clearTimeout(closeTimer));
    connection.close(OVERLAY_CLOSE_TRY_AGAIN_LATER, 'Overlay connection limit reached');
}

/**
 * Rejects connections above the client cap instead of growing the broadcast registry without bound.
 * @param {import("ws").WebSocket} connection
 * @param {number} maxClients
 * @param {number} rejectCloseTimeoutMs
 * @param {number} maxBufferedBytes
 */
function handleOverlayConnection(connection, maxClients, rejectCloseTimeoutMs, maxBufferedBytes) {
    if (websockets.length >= maxClients) {
        console.warn(`[WebSocket] Connection limit reached (${maxClients}), rejecting client`);
        rejectChatWidget(connection, rejectCloseTimeoutMs);
        return;
    }
    addChatWidget(connection, maxBufferedBytes);
}

/**
 * Terminates overlay clients that stopped answering heartbeat pings.
 * A suspended OBS source or browser keeps its socket OPEN while dropping every event, so the sweep keeps only live clients.
 * The first sweep after a missed ping only marks the client, so a single late pong does not drop a healthy overlay.
 */
function sweepStaleChatWidgets() {
    for (const connection of [...websockets]) {
        if (connection?.isAlive === false) {
            removeChatWidget(connection);
            console.warn(`[WebSocket] Client missed a heartbeat (${websockets.length} connected)`);
            connection?.terminate?.();
            continue;
        }
        connection.isAlive = false;
        try {
            connection.ping();
        }
        catch (error) {
            console.warn('[WebSocket] Heartbeat ping failed:', error.message);
            removeChatWidget(connection);
            connection.terminate();
        }
    }
}

// setup websocket server for chat widget
/**
 * Clears the heartbeat interval if one is armed.
 */
function clearOverlayHeartbeat() {
    if (!overlayHeartbeatTimer) {
        return;
    }
    clearInterval(overlayHeartbeatTimer);
    overlayHeartbeatTimer = null;
}

/**
 * Builds the overlay HTTP and WebSocket pair and wires both.
 * @param {{
 *     allowedOrigins: string[],
 *     maxClients: number,
 *     maxPayload: number,
 *     maxBufferedBytes: number,
 *     rejectCloseTimeoutMs: number,
 *     rejectUpgradeTimeoutMs: number,
 *     originLogIntervalMs: number
 * }} config
 * @returns {{ runningServer: import("node:http").Server, runningWebSocketServer: import("ws").WebSocketServer }}
 */
function createOverlayServer(config) {
    const runningWebSocketServer = new WebSocketServer({ noServer: true, maxPayload: config.maxPayload });
    runningWebSocketServer.on('connection', (connection) => {
        // Attach before the cap check so a refused socket that then errors cannot raise an unhandled error event.
        trackChatWidgetError(connection);
        handleOverlayConnection(
            connection,
            config.maxClients,
            config.rejectCloseTimeoutMs,
            config.maxBufferedBytes
        );
    });

    const runningServer = http.createServer((_request, response) => {
        response.writeHead(426, { 'Content-Type': 'text/plain; charset=utf-8' });
        response.end('This endpoint only accepts WebSocket upgrades.');
    });
    runningServer.on('upgrade', (request, tcpSocket, head) => {
        const origin = request.headers.origin;
        if (!isOriginAllowed(origin, config.allowedOrigins)) {
            // The browser only shows a blank widget, so name the origin an operator must allowlist.
            logRejectedOrigin(origin, config.originLogIntervalMs);
            rejectUpgrade(tcpSocket, 'Origin not allowed', config.rejectUpgradeTimeoutMs);
            return;
        }
        runningWebSocketServer.handleUpgrade(request, tcpSocket, head, (connection) => {
            runningWebSocketServer.emit('connection', connection);
        });
    });
    return { runningServer, runningWebSocketServer };
}

/**
 * Starts the overlay WebSocket server once and returns the running HTTP server.
 * A later call after the server closed recreates the server and its heartbeat.
 * Options apply only when this call creates the server. A call on a running server returns it unchanged.
 * @param {{
 *     port?: number,
 *     heartbeatIntervalMs?: number,
 *     allowedOrigins?: string[],
 *     maxClients?: number,
 *     maxPayload?: number,
 *     maxBufferedBytes?: number,
 *     rejectCloseTimeoutMs?: number,
 *     rejectUpgradeTimeoutMs?: number,
 *     originLogIntervalMs?: number,
 *     exitOnServerError?: boolean
 * }} [options]
 * @returns {import("node:http").Server}
 */
function ensureWebSocketServer(options = {}) {
    if (socket) {
        return socket;
    }
    const port = options.port ?? OVERLAY_WEBSOCKET_PORT;
    const heartbeatIntervalMs = options.heartbeatIntervalMs ?? OVERLAY_HEARTBEAT_INTERVAL_MS;
    const exitOnServerError = options.exitOnServerError ?? isMainModule;
    const allowedOrigins = resolveAllowedOrigins(options);

    if (allowedOrigins.includes('*')) {
        console.warn('[WebSocket] Overlay origin allowlist accepts every origin (*)');
    }
    console.info(`[WebSocket] Overlay origin allowlist: ${allowedOrigins.join(', ') || '(none)'}`);

    const { runningServer, runningWebSocketServer } = createOverlayServer({
        allowedOrigins,
        maxClients: options.maxClients ?? OVERLAY_MAX_CLIENTS,
        maxPayload: options.maxPayload ?? OVERLAY_MAX_PAYLOAD_BYTES,
        maxBufferedBytes: options.maxBufferedBytes ?? OVERLAY_MAX_BUFFERED_BYTES,
        rejectCloseTimeoutMs: options.rejectCloseTimeoutMs ?? OVERLAY_REJECT_CLOSE_TIMEOUT_MS,
        rejectUpgradeTimeoutMs: options.rejectUpgradeTimeoutMs ?? OVERLAY_REJECT_UPGRADE_TIMEOUT_MS,
        originLogIntervalMs: options.originLogIntervalMs ?? OVERLAY_ORIGIN_LOG_INTERVAL_MS
    });
    socket = runningServer;
    runningServer.on('listening', () => {
        console.info(`[WebSocket] WebSocket server started on port ${runningServer.address().port}`);
    });
    runningServer.on('error', (error) => {
        // Only a bind failure needs a supervisor restart. Other errors stay recoverable.
        console.error(`[WebSocket] Server error on port ${port}:`, error.message);
        if (exitOnServerError && OVERLAY_FATAL_SERVER_ERROR_CODES.includes(error.code)) {
            process.exit(1);
        }
    });
    runningServer.on('close', () => {
        clearOverlayHeartbeat();
        if (socket === runningServer) {
            socket = null;
        }
        // No clients are terminated here; the WebSocket server emits close once the last one goes.
        runningWebSocketServer.close();
    });
    if (heartbeatIntervalMs > 0) {
        overlayHeartbeatTimer = setInterval(sweepStaleChatWidgets, heartbeatIntervalMs);
        overlayHeartbeatTimer.unref?.();
    }
    runningServer.listen(port);
    return socket;
}
if (isMainModule) {
    ensureWebSocketServer();
    startBot();
}

function sendToAllChatWidgets(data) {
    let serialized = data;
    try {
        serialized = JSON.stringify(data);
    }
    catch (error) {
        // If the data can't be serialized, it can't be sent to the websockets.
        // But let's not explode; just log the issue and return.  Nothing's wrong with the WebSocket connection after all, only the input for this one call.
        console.error("Failed to serialize chat widget data!", error);
        return;
    }
    for (const connection of [...websockets]) {
        if (connection?.readyState !== WebSocket.OPEN) {
            continue;
        }
        const maxBufferedBytes = connection.maxBufferedBytes ?? OVERLAY_MAX_BUFFERED_BYTES;
        if (connection.bufferedAmount > maxBufferedBytes) {
            // Pongs bypass the send buffer, so the heartbeat never prunes a client that stays connected but stops draining.
            console.warn(`[WebSocket] Client buffered ${connection.bufferedAmount} bytes, disconnecting`);
            connection.terminate();
            continue;
        }
        try {
            connection.send(serialized);
        }
        catch (error) {
            console.error(`Sending to chat widget failed (${websockets.length} clients)!`, error);
        }
    }
}

/***************************************
 *          Channel Updates             *
 ***************************************/
// tesManager.queueSubscription("channel.update", subCondition, event => {
//     //Handle received Channel Update events
//     console.log(`${event.broadcaster_user_name}'s new title is ${event.title}`);
//     console.log(event);
// });


/***************************************
 *          New Follower               *
 ***************************************/
/* tesManager.queueSubscription("channel.follow", subConditionMod, event => {
    // Handle received New Follower events
    // console.log(event);
    updateStreaksSafely(event?.user_id, event?.user_name);
}); */

/***************************************
 *          Cheer (Bits)               *
 ***************************************/
tesManager.queueSubscription("channel.cheer", subCondition, event => {
    //Handle received Cheer events
    incentiveAmount = incentiveData.read('incentive.amount');
    incentiveAmount = incentiveAmount + event.bits / 100
    if (event.bits === 999) {
        setTimeout(() => { serverBoop(`22587336`, 1800, 'TNT') }, 5000);
    }
    incentiveData.update('incentive.amount', incentiveAmount);
    //updateIncentiveFile();
    if (!event?.is_anonymous) { // anonymous cheers, well, don't come with user info
        updateStreaksSafely(event?.user_id, event?.user_name);
    }
});

/***************************************
 *          Channel Points             *
 ***************************************/
tesManager.queueSubscription('channel.channel_points_custom_reward_redemption.add', subCondition, event => {
    //Check for which redemption it was and do things based off of the redemption


    if (event?.reward?.title === "Stream Streak") {
        // if they redeemed the Streak reward, we DO want the bot to call it out in chat for them
        updateStreaksSafely(event?.user_id, event?.user_name, true);
    }
    else {
        // if they redeemed any other reward, we DO NOT want the bot to call it out in chat for them (but we want to update their streak regardless)
        updateStreaksSafely(event?.user_id, event?.user_name, false);
    }
});

// Under no circumstances should a streak failure of any kind crash the bot.
function updateStreaksSafely(userId, userName, sayItOutLoud = false) {
    //first check if stream is online, if not, then exit function.
    return new Promise((resolve) => {
        apiGetRequest('streams', { user_id: broadcasterID, type: 'all', first: '1' })
            .then(data => {
                if (!data?.data || data.data[0] === undefined) {
                    console.info('[Streaks] Stream is offline, will not update streaks');
                    resolve(null);
                    return;
                }

                try {
                    if (userId && userName) {
                        console.info('[Streaks] Updating user streak!');
                        updateStreaks(userId, userName, sayItOutLoud);
                    } else {
                        // could have been something like an anonymous cheer
                        console.warn("[Streaks] No user given when updating a streak? That's probably okay once in a while.");
                    }
                    resolve(true);
                } catch (e) {
                    console.error("updateStreaks failed!", e);
                    resolve(false);
                }
            })
            .catch(error => {
                console.error('[Streaks] Failed to fetch stream info for streak update:', formatAxiosError(error));
                resolve(null);
            });
    });
}

function updateStreaks(userID, userName, sayItOutLoud = false) {
    if (!sayItOutLoud && streamAttendanceTracker.hasStreaked(userID)) {
        return;
    }

    let streak_List;
    try {
        streak_List = jsonfile.readFileSync(streak_Path);
    } catch (e) {
        console.error(`[Streaks] Failed to read streaks file from ${streak_Path}:`, e.message);
    }

    if (!streak_List || typeof streak_List !== "object") {
        console.warn("[Streaks] Streak data missing or invalid; initializing.");
        return;
    }

    if (!streak_List.Users) {
        streak_List.Users = {};
    }

    const currentStart = parseIsoDateTime(streak_List.Current_Stream?.Start);
    const lastStart = parseIsoDateTime(streak_List.Last_Stream?.Start);
    const lastEnd = parseIsoDateTime(streak_List.Last_Stream?.End);

    streamAttendanceTracker.synchronizeSession(streak_List.Current_Stream?.Start);

    if (!sayItOutLoud && streamAttendanceTracker.hasStreaked(userID)) {
        return;
    }

    const say = msg => {
        if (sayItOutLoud) {
            postMessage(botID, msg);
        }
    };

    const isNewSession = isNewStreamAttendanceSession(
        currentStart,
        lastStart,
        lastEnd
    );

    const userInfo = streak_List.Users[userID];
    const progression = calculateUserStreakProgression(
        userInfo,
        currentStart,
        lastStart,
        isNewSession
    );

    streak_List.Users[userID] = {
        User_Name: `${userName}`,
        Streak: progression.streak,
        Best_Streak: progression.bestStreak,
        Last_Updated: progression.lastUpdated
    };

    switch (progression.status) {
        case "started":
            say(`@${userName} has just started their watch streak!! this is just the beginning!!`);
            break;
        case "incremented":
            say(`@${userName} has watched ${progression.streak} streams in a row!!`);
            break;
        case "restarted":
            say(`@${userName} has just re-started their watch streak!! this is just the beginning you can do it this time!!`);
            break;
        case "current":
            say(`@${userName} is currently on a ${progression.streak} stream streak!`);
            break;
    }

    writeAtomicSync(streak_Path, streak_List, { spaces: 2, EOL: "\n" });
    streamAttendanceTracker.markStreaked(userID);
}

tesManager.queueSubscription('stream.online', subCondition, event => {
    setStreamLive(true);
    try {
        console.info("[Streaks] Stream online detected");
        const streakResult = processStreamStartStreak(streak_Path, event?.started_at, {
            readFn: jsonfile.readFileSync,
            writeFn: writeAtomicSync,
            onStreakReset: () => {
                streamAttendanceTracker.clear();
            }
        });
        if (!streakResult?.updated) {
            console.warn(`[Streaks] Stream start streak was not updated: ${streakResult?.reason || 'unknown'}`);
        }
    } catch (error) {
        console.error("[Streaks] Failed to handle the stream online event:", error);
    }
});

tesManager.queueSubscription('stream.offline', subCondition, event => {
    setStreamLive(false);
    let streak_List;
    try {
        streak_List = jsonfile.readFileSync(streak_Path);
    } catch (e) {
        console.error(`[Streaks] Failed to read streaks file on stream.offline from ${streak_Path}:`, e.message);
    }
    if (!streak_List || typeof streak_List !== 'object' || !streak_List.Last_Stream) {
        console.warn('[Streaks] Invalid or missing streaks data on stream.offline; skipping update');
        return;
    }
    //update stream times
    streak_List.Last_Stream.Backup_End = getUtcNowIsoString();
    try {
        writeAtomicSync(streak_Path, streak_List, { spaces: 2, EOL: "\n" });
        console.log('Stream Ended, logged to streaks');
    } catch (error) {
        console.error("[Streaks] Failed to persist the stream end state:", error);
    }
});

/**
 * Route one chat event through a message handler.
 *
 * @param {object} tags
 * @param {Function} handler Test-only injection seam.
 * @param {object} handlerOptions Test-only injection seam.
 * @returns {Promise<boolean>}
 */
async function handleChatMessage(tags, handler = messageHandler, handlerOptions = {}) {
    try {
        await handler(tags, handlerOptions);
        return true;
    } catch (error) {
        console.error("[Chat] Failed to handle message:", error);
        return false;
    }
}

tesManager.queueSubscription('channel.chat.message', subCondition2, tags => {
    handleChatMessage(tags);
});

let streamInfo = null;
let streamIsLive = false;

/**
 * Update the in-memory live flag used by the timed message gate.
 *
 * @param {boolean} live
 * @returns {void}
 */
export function setStreamLive(live) {
    streamIsLive = live === true;
}

/**
 * @returns {boolean} The cached live status used by the timed message gate.
 */
export function isStreamLive() {
    return streamIsLive;
}

const LIVE_POLL_INTERVAL_MS = 60 * 1000;
let livePollTimer = null;

if (isMainModule) {
    streamInfo = setTimeout(() => {
        void refreshStreamLive();
    }, 2000);
    livePollTimer = setInterval(() => {
        void pollStreamLive();
    }, LIVE_POLL_INTERVAL_MS);
}

/**
 * Read the live status and store it for the timed message gate.
 * A failed read clears the flag, because unknown status counts as offline.
 *
 * @param {object} [options] Test-only injection seam for the API read.
 * @param {Function} [options.fetchInfo] Replaces the API read.
 * @param {boolean} [options.trackStreak=true] Runs the streak bookkeeping.
 * @param {string} [options.streakPath] Replaces the streak file path.
 * @returns {Promise<void>}
 */
export async function refreshStreamLive(options = {}) {
    const fetchInfo = options.fetchInfo || getStreamInfo;
    const trackStreak = options.trackStreak !== false;
    try {
        const result = await fetchInfo(broadcasterID, 'all', '1', { trackStreak, streakPath: options.streakPath });
        setStreamLive(result?.online === true);
    } catch (error) {
        setStreamLive(false);
        console.error('[StreamInfo] Live status check failed; timed messages pause until the next check:', formatAxiosError(error));
    }
}

/**
 * One recurring live-status tick.
 * The poll skips the streak bookkeeping, because `stream.online` already runs it
 * and a repeat would warn on every tick for an unchanged stream start.
 *
 * @param {object} [options] Test-only injection seam for the API read.
 * @returns {Promise<void>}
 */
export async function pollStreamLive(options = {}) {
    await refreshStreamLive({ ...options, trackStreak: false });
}

/**
 * Read the stream info and, unless disabled, record the stream start for streaks.
 *
 * @param {string} broadcaster_id
 * @param {string} type
 * @param {string} first
 * @param {object} [options]
 * @param {boolean} [options.trackStreak=true] Runs the streak bookkeeping.
 * @param {Function} [options.fetch] Replaces the API read.
 * @param {string} [options.streakPath] Replaces the streak file path.
 * @returns {Promise<{online: boolean, data: unknown[]}>}
 */
export async function getStreamInfo(broadcaster_id, type, first, options = {}) {
    const trackStreak = options.trackStreak !== false;
    const apiGet = options.fetch || apiGetRequest;
    const streakPath = options.streakPath || streak_Path;
    if (trackStreak) {
        console.info('[Stream] Updating Stream Start Time');
    }
    try {
        const data = await apiGet('streams', { user_id: broadcaster_id, type: type, first: first });
        const streamList = data?.data;
        if (!Array.isArray(streamList) || streamList.length === 0 || !streamList[0]) {
            if (trackStreak) {
                console.info('[Stream] Stream is offline, will not update streaks');
            }
            return { online: false, data: [] };
        }
        const startedAt = streamList[0]?.started_at;
        if (trackStreak && startedAt) {
            const streakResult = processStreamStartStreak(streakPath, startedAt, {
                readFn: jsonfile.readFileSync,
                writeFn: writeAtomicSync,
                onStreakReset: () => {
                    streamAttendanceTracker.clear();
                }
            });
            if (!streakResult?.updated) {
                console.warn(`[Streaks] Stream start streak was not updated: ${streakResult?.reason || 'unknown'}`);
            }
        }
        return { online: true, data: streamList };
    } catch (error) {
        console.error('[StreamInfo] Failed to fetch stream info:', formatAxiosError(error));
        throw error;
    }
}



//

/***************************************
 *        New Subscriber               *
 ***************************************/
tesManager.queueSubscription("channel.subscribe", subCondition, event => {
    //Handle received New Subscriber events
    console.log(event);
    incentiveAmount = incentiveData.read('incentive.amount');
    updateStreaksSafely(event?.user_id, event?.user_name);
});

/***************************************
 *        Mod Action                   *
 ***************************************/
tesManager.queueSubscription("channel.chat.message_delete", { ...subCondition, user_id: broadcasterID }, messageDelete => {
    sendToAllChatWidgets({ kiawaAction: "Message_Delete", messageDelete });
});

tesManager.queueSubscription("channel.moderate", { ...subCondition, moderator_user_id: broadcasterID }, modAction => {
    sendToAllChatWidgets({ kiawaAction: "Mod_Action", modAction });
});

/***************************************
 *           Gift Sub(s)               *
 ***************************************/
//Gift Sub
tesManager.queueSubscription("channel.subscription.gift", subCondition, event => {
    //Handle received gift sub events
    console.log(event);
    incentiveAmount = incentiveData.read('incentive.amount');
    if (event.tier === '1000') {
        incentiveAmount = incentiveAmount + t1Value * event.total;
    }
    else if (event.tier === '2000') {
        incentiveAmount = incentiveAmount + t2Value * event.total;
    }
    else if (event.tier === '3000') {
        incentiveAmount = incentiveAmount + t3Value * event.total;
    }
    console.log(incentiveAmount);
    incentiveData.update('incentive.amount', incentiveAmount);
    //updateIncentiveFile();
    if (!event?.is_anonymous) { // anonymous gift subs, well, don't come with user info
        updateStreaksSafely(event?.user_id, event?.user_name);
    }
});

/***************************************
 *            Resub Message            *
 ***************************************/
//Resub
tesManager.queueSubscription("channel.subscription.message", subCondition, event => {
    //Handle received new sub in chat
    console.log(event);
    incentiveAmount = incentiveData.read('incentive.amount');
    if (event.tier === '1000') {
        incentiveAmount = incentiveAmount + t1Value;
    }
    else if (event.tier === '2000') {
        incentiveAmount = incentiveAmount + t2Value;
    }
    else if (event.tier === '3000') {
        incentiveAmount = incentiveAmount + t3Value;
    }
    else if (event.tier === '4000') {
        incentiveAmount = incentiveAmount + primeValue;
    }
    console.log(incentiveAmount);
    incentiveData.update('incentive.amount', incentiveAmount);
    //updateIncentiveFile();
    updateStreaksSafely(event?.user_id, event?.user_name);
});

/***************************************
 *             EVENT MODE              *
 ***************************************/
let Duelers = [];
const activeDuelTimeouts = new Set();

/**
 * Return the current duel queue length.
 *
 * @internal Test-only seam for deterministic behavioral coverage.
 * @returns {number}
 */
function getDuelQueueLength() {
    return Duelers.length;
}

function scheduleDuelAction(callback, delayMs) {
    const timeout = setTimeout(() => {
        activeDuelTimeouts.delete(timeout);
        callback();
    }, delayMs);
    activeDuelTimeouts.add(timeout);
    return timeout;
}

function cancelActiveDuels() {
    for (const timeout of activeDuelTimeouts) {
        clearTimeout(timeout);
    }
    activeDuelTimeouts.clear();
    Duelers = [];
}

async function setEventMode(enabled, options = {}) {
    const state = options.state || eventModeState;
    const notify = options.notify || ((message) => postMessage(botID, message));
    const cancelDuels = options.cancelDuels || cancelActiveDuels;
    const pauseTimers = options.pauseTimers || (() => timedMessagesScheduler.pause());
    const resumeTimers = options.resumeTimers || (() => timedMessagesScheduler.resume());
    const previousEnabled = state.isEnabled();

    try {
        state.setEnabled(enabled);
    } catch (error) {
        if (typeof state.restoreEnabled === "function") {
            try {
                state.restoreEnabled(previousEnabled);
            } catch (restoreError) {
                console.error("[EventMode] Could not restore the previous event mode state:", restoreError);
            }
        }
        console.error("[EventMode] Could not persist the event mode state:", error);
        try {
            await notify("Event mode could not be changed. Check the bot logs.");
        } catch (chatError) {
            console.error("[EventMode] Could not report the persistence failure:", chatError);
        }
        return false;
    }

    if (enabled) {
        cancelDuels();
        pauseTimers();
    } else {
        resumeTimers();
    }

    console.info(`[EventMode] Event mode is ${enabled ? "ON" : "OFF"}`);
    try {
        await notify(`Event mode ${enabled ? "ON kiawaCheer" : "OFF kiawaYay"}`);
    } catch (chatError) {
        console.error("[EventMode] Could not announce the event mode state:", chatError);
    }
    return true;
}

/***************************************
 *         D D D D DUEL!!!!!!          *
 ***************************************/
/**
 * Return the number of scheduled duel actions.
 *
 * @internal Test-only seam for deterministic behavioral coverage.
 * @returns {number}
 */
function getActiveDuelTimeoutCount() {
    return activeDuelTimeouts.size;
}

/**
 * Process queued duels and schedule their outcome actions.
 *
 * @internal Test-only injection seam for deterministic behavioral coverage.
 * @param {object} options
 * @returns {void}
 */
function processDuelQueue(options = {}) {
    const notify = options.notify || ((message) => postMessage(botID, message));
    const serverBoopFn = options.serverBoopFn || serverBoop;

    // queued duels are dropped so nobody gets timed out during an event
    if (eventModeState.isEnabled()) {
        cancelActiveDuels();
        return;
    }
    if (Duelers.length > 1) {
        let dueler1 = Duelers[0];
        let dueler2 = Duelers[1];
        notify(`Attention Chat! @${dueler1.dueler} is about to duel @${dueler2.dueler}!!`);
        scheduleDuelAction(() => {
            notify(`will ${dueler2.dueler}'s ${dueler2.weapon} be enough to defeat ${dueler1.dueler}'s ${dueler1.weapon}? Duelists take your places!`);
        }, 1000);
        scheduleDuelAction(() => { notify(`Fire in 3!`); }, 3000);
        scheduleDuelAction(() => { notify(`2!`); }, 4000);
        scheduleDuelAction(() => { notify(`1!`); }, 5000);
        //blow up somebody
        scheduleDuelAction(() => {
            if (eventModeState.isEnabled()) {
                Duelers = [];
                return;
            }

            //coin flip for the winnter
            const coinFlip = crypto.randomInt(0, 2);
            //player 1 wins
            if (coinFlip === 1) {
                notify(`@${dueler1.dueler} obliterated @${dueler2.dueler} with amazing use of their ${dueler1.weapon}`);
                serverBoopFn(`${dueler2.duelerID}`, 60 * 5, `Killed by ${dueler1.dueler}'s ${dueler1.weapon}`)
            }

            //player 2 wins
            else {
                notify(`@${dueler2.dueler} obliterated @${dueler1.dueler} with amazing use of their ${dueler2.weapon}`);
                serverBoopFn(`${dueler1.duelerID}`, 60 * 5, `Killed by ${dueler2.dueler}'s ${dueler2.weapon}`)
            };
            //cleanup and remove contestants from array
            Duelers = Duelers.slice(2);
        }
            , 6000);
    }
}

let duelInterval = null;
if (isMainModule) {
    duelInterval = setInterval(processDuelQueue, 15 * 1000);
}

// function updateIncentiveFile() {

//     const content = incentiveData.read('incentive.command') + ' $' + Number(incentiveData.read('incentive.amount')).toFixed(2) + ' / $' + incentiveData.read('incentive.goal');
//     //const content = Number(incentiveData.read('incentive.amount')).toFixed(0) + '/' + incentiveData.read('incentive.goal');
//     fs.writeFile(INCENTIVEPATH, content, err => {
//         if (err) {
//             console.error(err);
//         } else {
//             // file written successfully
//         }
//     });
// }

//this function will search the command list file and if it finds a command, will send the response to chat
async function postCommand(command) {
    try {
        const commandList = await jsonfile.readFile(command_Path);
        const commandInfo = commandList.find((search) => search.Tag === command);
        if (!commandInfo) {
            return;
        }
        postMessage(botID, commandInfo.Response);
    } catch (error) {
        console.error("[Command] Failed to post command:", error);
    }
}
// Chat activity and live status gate the timed message scheduler.
const activityWindowMs = parseActivityWindowMinutes(process.env.TIMED_MESSAGES_ACTIVITY_WINDOW_MINUTES) * 60 * 1000;
let lastActivityAtMs = 0;

let timedMessagesScheduler = new TimedMessagesScheduler({
    post: (tag) => postCommand(tag),
    readRecords: () => jsonfile.readFile(command_Path),
    isLive: () => streamIsLive,
    isActivityFresh: () => lastActivityAtMs > 0 && (getMonotonicMs() - lastActivityAtMs) <= activityWindowMs,
    isEventMode: () => eventModeState.isEnabled(),
    logger: console
});

/**
 * Replace the scheduler. Test-only seam.
 *
 * @param {TimedMessagesScheduler} scheduler
 * @returns {void}
 */
export function setTimedMessagesScheduler(scheduler) {
    timedMessagesScheduler.stop();
    timedMessagesScheduler = scheduler;
}

/**
 * Run one fallback rotation tick.
 *
 * @param {object} options Test-only injection seam for command delivery.
 * @returns {void}
 */
function handleTimedCommandsInterval(options = {}) {
    // no advertising during an event
    if (eventModeState.isEnabled()) {
        return;
    }
    const postCommandFn = options.postCommandFn || postCommand;
    timedMessagesScheduler.tickFallback(postCommandFn);
}

if (isMainModule && isTimersEnabled(process.env.TIMED_MESSAGES_ENABLED)) {
    timedMessagesScheduler.start().catch((error) => {
        console.error("[Timers] Could not start the timed message scheduler:", error);
    });
}

/**
 * Handle the broadcaster and moderator timer management commands.
 *
 * @param {string} command
 * @param {string[]} args
 * @param {{channel: string, ismod: boolean, notify?: Function}} options
 * @returns {Promise<void>}
 */
async function handleTimerCommand(command, args, options = {}) {
    if (options.ismod !== true) {
        return;
    }

    const channel = options.channel;
    const notify = options.notify || ((chatMessage) => postMessage(botID, chatMessage));
    if (!isTimersEnabled(process.env.TIMED_MESSAGES_ENABLED)) {
        await notify(`@${channel} timers are disabled.`);
        return;
    }

    if (command === "!timerlist") {
        await handleTimerList(channel, notify);
        return;
    }

    if (command === "!timeradd") {
        await handleTimerAdd(args, channel, notify);
        return;
    }

    if (command === "!timerremove") {
        await handleTimerRemove(args, channel, notify);
        return;
    }
}

/**
 * @param {string} rawTag
 * @returns {string}
 */
function normalizeTimerTag(rawTag) {
    return String(rawTag || "").trim().toLowerCase().replace(/^!/, "");
}

/**
 * Match a command record by tag, ignoring the stored tag casing.
 *
 * @param {object} candidate
 * @param {string} tag Lowercased, trimmed tag without the leading `!`.
 * @returns {boolean}
 */
function findTimerRecord(candidate, tag) {
    return typeof candidate.Tag === "string" && normalizeTimerTag(candidate.Tag) === tag;
}

/**
 * @param {string} channel
 * @param {Function} notify
 * @returns {Promise<void>}
 */
async function handleTimerList(channel, notify) {
    let records;
    try {
        records = await jsonfile.readFile(command_Path);
    } catch (error) {
        console.error("[Timers] Failed to read the command list:", error);
        await notify(`@${channel} timer update failed, check the bot logs.`);
        return;
    }

    const { entries } = selectTimedRecords(Array.isArray(records) ? records : []);

    if (entries.length === 0) {
        await notify(`@${channel} no timers configured; the built-in rotation is active.`);
        return;
    }
    await notify(`@${channel} timers: ${formatTimerList(entries)}`);
}

/**
 * @param {string[]} args
 * @param {string} channel
 * @param {Function} notify
 * @returns {Promise<void>}
 */
async function handleTimerAdd(args, channel, notify) {
    const intervalRange = `${MIN_INTERVAL_MINUTES}-${MAX_INTERVAL_MINUTES}`;
    if (args.length < 3) {
        await notify(`@${channel} usage: !timeradd <tag> <${intervalRange}>`);
        return;
    }

    const tag = normalizeTimerTag(args[1]);
    if (!tag) {
        await notify(`@${channel} usage: !timeradd <tag> <${intervalRange}>`);
        return;
    }

    const rawMinutes = String(args[2]).trim();
    if (!/^\d+$/.test(rawMinutes) || !isValidIntervalMinutes(Number(rawMinutes))) {
        await notify(`@${channel} interval ${intervalRange}.`);
        return;
    }
    const intervalMinutes = Number(rawMinutes);

    await commandFileLock(async () => {
        try {
            const records = await jsonfile.readFile(command_Path);
            if (!Array.isArray(records)) {
                throw new TypeError("Command list must be an array");
            }
            const record = records.find((candidate) => candidate && findTimerRecord(candidate, tag));
            if (!record) {
                await notify(`@${channel} unknown tag !${tag}.`);
                return;
            }
            if (!hasTimerResponse(record)) {
                await notify(`@${channel} !${tag} has no response.`);
                return;
            }

            const wasTimed = record.Timer === "Yes";
            record.Timer = "Yes";
            record.IntervalMinutes = intervalMinutes;
            writeAtomicSync(command_Path, records, { spaces: 2 });
            timedMessagesScheduler.startEntry(record.Tag, intervalMinutes);
            await notify(wasTimed
                ? `@${channel} !${tag} now every ${intervalMinutes} min.`
                : `@${channel} !${tag}: every ${intervalMinutes} min.`);
        } catch (error) {
            console.error("[Timers] Failed to add a timer:", error);
            await notify(`@${channel} timer update failed, check the bot logs.`);
        }
    });
}

/**
 * @param {string[]} args
 * @param {string} channel
 * @param {Function} notify
 * @returns {Promise<void>}
 */
async function handleTimerRemove(args, channel, notify) {
    if (args.length < 2) {
        await notify(`@${channel} usage: !timerremove <tag>`);
        return;
    }

    const tag = normalizeTimerTag(args[1]);
    if (!tag) {
        await notify(`@${channel} usage: !timerremove <tag>`);
        return;
    }

    await commandFileLock(async () => {
        try {
            const records = await jsonfile.readFile(command_Path);
            if (!Array.isArray(records)) {
                throw new TypeError("Command list must be an array");
            }
            const record = records.find((candidate) => candidate && findTimerRecord(candidate, tag));
            if (!record) {
                await notify(`@${channel} unknown tag !${tag}.`);
                return;
            }
            if (record.Timer !== "Yes") {
                await notify(`@${channel} !${tag} not timed.`);
                return;
            }

            record.Timer = "No";
            delete record.IntervalMinutes;
            writeAtomicSync(command_Path, records, { spaces: 2 });
            timedMessagesScheduler.stopEntry(record.Tag);
            const remaining = records.some((candidate) => candidate && candidate !== record && candidate.Timer === "Yes");
            const suffix = remaining ? "" : " Built-in rotation is active.";
            await notify(`@${channel} !${tag} off.${suffix}`);
        } catch (error) {
            console.error("[Timers] Failed to remove a timer:", error);
            await notify(`@${channel} timer update failed, check the bot logs.`);
        }
    });
}


//message handler
/**
 * Handle one chat message.
 *
 * @param {object} tags
 * @param {object} options Test-only injection seam for event-mode state and notifications.
 * @returns {Promise<void>}
 */
async function messageHandler(tags, options = {}) {
            const notify = options.notify || ((chatMessage) => postMessage(botID, chatMessage));
            const user_id=tags["chatter_user_id"];
            const message=tags.message.text;
            const channel=tags["chatter_user_name"];
            //determine if chat activity in last ten minutes
            if (tags.chatter_user_login != "kiawa_bot") {
                lastActivityAtMs = getMonotonicMs();
                updateStreaksSafely(tags.chatter_user_id, channel);
            }
            // resolve badges for this message
            const messageBadges = [];
            var ismod=false;
            var isvip=false;
            var isbroadcaster=false;
            if (tags.badges) {
                for (const {set_id, id} of tags.badges) {
                    //parse out the badges that are part of this message
                    const version = await getBadgeVersion(set_id, id);
                    if (version) {
                        messageBadges.push(version);
                    }
                    if(set_id==='moderator'){
                        ismod=true;
                    }

                    if(set_id==='broadcaster'){
                        ismod=true;
                        isbroadcaster=true;
                    }
                    if(set_id==='vip'){
                        isvip=true;
                    }
                }
            }

            //send to websocket
            sendToAllChatWidgets({ kiawaAction: "Message", tags, channel, message, messageBadges });

    ///////////////////////////////////
    //                               //
    //                               //
    //                               //
    //                               //
    //       SPECIAL COMMANDS        //
    //                               //
    //                               //
    //                               //
    //                               //
    ///////////////////////////////////
    // Ignore echoed messages.
    if (channel==="kiawa_bot") return;

    const {command, args} = parseChatCommand(message);

    // Event mode suppresses meme and spam commands during charity events.
    if (!shouldProcessChatCommand(command, eventModeState.isEnabled())) {
        return;
    }

    if (command === "!eventon" || command === "!eventoff") {
        if (!canManageEventMode(isbroadcaster)) {
            notify(`@${channel}, only the broadcaster can change event mode.`);
            return;
        }
        await setEventMode(command === "!eventon", options);
        return;
    }

    if (command === "!timeradd" || command === "!timerremove" || command === "!timerlist") {
        await handleTimerCommand(command, args, { channel, ismod, notify });
        return;
    }

    if (command === "!followage") {
        // Only the bare command looks up a follow time. Returning either way
        // keeps a custom command with the same tag from answering.
        if (args.length === 1) {
            await followageHelper.handle({ userId: user_id, userName: channel, isBroadcaster: isbroadcaster, notify });
        }
        return;
    }

    if (message.toLowerCase() === '!hello') {
        // "@alca, heya!"
        postMessage(botID, `@${channel}, heya!`);
    }

    //server
    if (message.toLowerCase() === '!server') {
        var pick = servers[Math.floor(Math.random() * servers.length)]
        postMessage(botID, `I am on ${pick} Server!`);


        //time for a timeout
        if (pick === 'the BOP') {
            //  setTimeout(() => {apiPostRequest('moderation/bans', 'broadcaster_id=37055465&moderator_id=37055465', `{"data": {"user_id":"${tags["user-id"]},"duration":"69","reason":"Boop"}}`)
            setTimeout(() => { serverBoop(`${user_id}`, 69, 'Boop') }, 5000);
        }
    }

    if (message.toLowerCase() === '!yabai') {
        var pick = Math.floor(Math.random() * 101)
        if (pick < 50) {
            postMessage(botID, `@${channel} is ${pick}% yabai kiawaLuck`);
        }
        if (pick > 50 && pick < 100) {
            postMessage(botID, `@${channel} is ${pick}% yabai kiawaS`);
        }
        if (pick === 50) {
            postMessage(botID, `@${channel} is ${pick}% yabai kiawaBlank`);
        }
        if (pick > 99) {
            postMessage(botID, `@${channel} is ${pick}% yabai kiawaBONK`);
        }
    }

    if (message.toLowerCase() === '!seiso') {
        var pick = Math.floor(Math.random() * 101)
        if (pick < 50) {
            postMessage(botID, `@${channel} is ${pick}% seiso kiawaS`);
        }
        if (pick > 50 && pick < 100) {
            postMessage(botID, `@${channel} is ${pick}% seiso kiawaAYAYA`);
        }
        if (pick === 50) {
            postMessage(botID, `@${channel} is ${pick}% seiso kiawaBlank`);
        }
        if (pick > 99) {
            postMessage(botID, `@${channel} is ${pick}% seiso kiawaPray`);
        }
    }
    ///////////////////////////////////
    //                               //
    //                               //
    //                               //
    //                               //
    //    CHAT COMMAND INTERFACE     //
    //                               //
    //                               //
    //                               //
    //                               //
    ///////////////////////////////////

    //add command
    if (command === '!addcommand') {

        //check if user is in the allow_List (AKA, is a MOD or approved person)
        if (allow_List.includes(channel) || ismod === true ) {

            const parsed = validateCommandArguments(command, args);
            if (!parsed.valid) {
                postMessage(botID, parsed.error || 'Usage: !addcommand <tag> <response>');
                return;
            }
            const command_Tag = parsed.tag;
            const command_Text = parsed.text;

            commandFileLock(async () => {
                try {
                    const command_List = await jsonfile.readFile(command_Path);
                    var command_Count = command_List.find(
                        (search) => {
                            return search.Command_Count;
                        }
                    );
                    command_Count = Number(command_Count?.Command_Count || 0) + 1;
                    const command_Formatted = { Index: `${command_Count}`, Tag: `${command_Tag}`, Response: `${command_Text}`, Timer: 'No' };
                    if (command_List[0]) {
                        command_List[0].Command_Count = `${command_Count}`;
                    }
                    command_List.push(command_Formatted);
                    writeAtomicSync(command_Path, command_List, { spaces: 2 });
                    postMessage(botID, `Added Command "!${command_Tag}"`);
                } catch (error) {
                    console.error('[Command] Failed to write command file:', error.message);
                    postMessage(botID, `Adding command failed, retrying...`);
                }
            });
        }
    }
    //edit command
    if (command === '!editcommand') {

        //check if user is in the allow_List (AKA, is a MOD or approved person)
        if (allow_List.includes(channel) || ismod === true) {

            const parsed = validateCommandArguments(command, args);
            if (!parsed.valid) {
                postMessage(botID, parsed.error || 'Usage: !editcommand <tag> <response>');
                return;
            }
            const command_Tag = parsed.tag;
            const command_Text = parsed.text;

            commandFileLock(async () => {
                try {
                    const command_List = await jsonfile.readFile(command_Path);
                    var command_Info = command_List.find(
                        (search) => {
                            return search.Tag === command_Tag;
                        }
                    );

                    if (!command_Info) {
                        postMessage(botID, `Command "!${command_Tag}" not found.`);
                        return;
                    }

                    command_List[Number(command_Info.Index)].Response = command_Text;
                    writeAtomicSync(command_Path, command_List, { spaces: 2 });
                    postMessage(botID, `Command "!${command_Tag}" Updated Successfully!`);
                } catch (err) {
                    console.error('[Command] Failed to edit command file:', err.message);
                }
            });
        }
    }
    ///////////////////////////////////
    //                               //
    //                               //
    //                               //
    //                               //
    //        TIME FOR QUOTES        //
    //                               //
    //                               //
    //                               //
    //                               //
    ///////////////////////////////////

    if (command === "!quote") {
        
        //check and see if a specific number was requested
        const rawId = args.slice(1).join(" ");
        let id = castIdToNumber(rawId);
        
        /** @type Quote */
        let quote;
        if (id > 0) {
            quote = quoteData.findByIndex(id);
        }
        else {
            quote = quoteData.findRandom();
        }
        
        if (quote) {
            // format all the bullshit and spit it out in the chat
            const message = `Quote #${quote.Index}: ${quote.Quote_Text} [${quote.Category}] [${quote.Date}]`;
            postMessage(botID, message);
        }
        else {
            const maxIndex = quoteData.getMaxIndex();
            postMessage(botID, `Number Provided out of range! The highest number is ${maxIndex}`);
        }
    }
    
    if (command === "!addquote") {
        //check if user is a mod or VIP allow_List.includes(tags.username) ||
        if (allow_List.includes(channel) || ismod === true || isvip === true) {
            
            //the remainder of the text is separated from the command, this is the quote text
            const textToAdd = args.slice(1).join(" ");
            
            //Grab the category info
            let categoryToAdd = "Unknown";
            try {
                const broadcast_info = await getChannelInfo(broadcasterID);
                if (broadcast_info && broadcast_info[0]?.game_name) {
                    categoryToAdd = broadcast_info[0].game_name;
                }
            } catch (err) {
                console.error('[Quote] Failed to get category info for quote:', formatAxiosError(err));
            }
            
            const addedQuote = quoteData.add(textToAdd, channel, categoryToAdd);
            
            if (addedQuote) {
                postMessage(botID, `Added Quote #${addedQuote.Index} ${addedQuote.Quote_Text} [${addedQuote.Category}] [${addedQuote.Date}]`);
            }
            else {
                postMessage(botID, `Quote couldn't be added... check the bot logs. kiawaSad`);
            }
        }
    }
    
    if (command === "!removequote") {
        if (isbroadcaster === true) {
            if (args.length === 2 && /^\d+$/.test(args[1])) {
                const removedQuote = quoteData.remove(args[1]);
                if (removedQuote) {
                    postMessage(botID, `Removed Quote #${removedQuote.Index}: ${removedQuote.Quote_Text}`);
                } else {
                    postMessage(botID, `Could not find Quote #${args[1]} to remove.`);
                }
            } else {
                postMessage(botID, `Usage: !removequote <number>`);
            }
        }
    }
    
    if (command === "!editquote") {
        //check if user is in the allow_List (AKA, is a MOD or approved person)
        if (allow_List.includes(channel) || ismod === true || isvip === true) {
            
            //check and see if a specific number was requested
            const idToUpdate = args[1] ? args[1].toLowerCase() : undefined;
            
            //this takes everything after the quote number and recombines it to be the updated quote text to be written
            const textToUpdate = args.slice(2).join(" ");
            
            //update the quote
            const updatedQuote = quoteData.edit(idToUpdate, textToUpdate);
            
            if (updatedQuote) {
                postMessage(botID, `Updated Quote #${updatedQuote.Index} ${updatedQuote.Quote_Text}`);
            }
            else {
                //Grab the highest quote ID
                const maxIndex = quoteData.getMaxIndex();
                postMessage(botID, `Number Provided out of range! The highest number is ${maxIndex}`);
            }
            
        }
    }

    if (command === '!so')

        //check if user is allowed to use the command (VIP/mods/allow list only)
        if (allow_List.includes(channel) || ismod === true || isvip === true) {
 
            //get user id
            try {
                const user_Name = args.slice(1).join(' ').replaceAll('@', '');
                if (!user_Name){
                    postMessage(botID, `You need to give me someone to shoutout silly!`);
                }
                else{
                    const user_Info = await getUserInfo(user_Name);
                    if (!user_Info[0]){
                        postMessage(botID, `Sorry, no idea who that is kiawaDed`);
                    }
                    else{
                        const userID=user_Info[0].id;
                        //use the user id to get the game name if their last streamed game
                        const broadcast_info = await getChannelInfo(userID);
                        //const broadcast_info= await axios.get('https://api.twitch.tv/helix/channels?broadcaster_id=37055465', axiosConfig);
                        const category = broadcast_info[0].game_name;
                        postMessage(botID, `join us in following @${user_Name}! they were recently streaming ${category}, over at twitch.tv/${user_Name} that's neat! kiawaCheer`);
                    }
                }
            }
            catch (err) {
                console.error("[Command] Failed to execute !so shoutout:", formatAxiosError(err));
            }
        }

    //update incentive goal and bot command id
    if (command === '!updateincentive') {
        //check if user is in the allow_List (AKA, is a MOD or approved person)
        if (allow_List.includes(channel) || ismod === true) {
            const parsed = validateCommandArguments(command, args);
            if (!parsed.valid) {
                postMessage(botID, parsed.error || 'Usage: !updateincentive <command> <goal>');
                return;
            }
            const currentGoal = Number(incentiveData.read('incentive.goal')) || 0;
            incentiveData.update('incentive.goal', parsed.goal);
            incentiveData.update('incentive.command', parsed.identifier);
            console.info('Incentive Goal Updated from $' + currentGoal + ' to $' + parsed.goal);
            postMessage(botID, 'Incentive Goal Updated from $' + currentGoal + ' to $' + parsed.goal);
        }
    }

    //command flow: person uses !duel
    //next person to use !duel will fight the initial person
    //bot easks each of them to select a weapon (it can be anything that they type)
    //determine a winner via coinflip, loser gets blasted for x amount of time
    //score added for number of duels won
    if (command === '!duel') {
        let dueler = `${channel}`;
        let duelerID = `${tags["chatter_user_id"]}`;
        let weapon = (args.slice(1).join(' ') ?? "").trim();
        if (!weapon) {
            weapon = 'fists';
        }

        if (Duelers.length > 20) {
            postMessage(botID, `@${channel} the duel queue is currently full! Please wait a moment and try again.`);
            return;
        }

        if (Duelers.length > 0 && Duelers[Duelers.length - 1].dueler === dueler) {
            postMessage(botID, `@${channel} is trying to duel themself and that's kind of sad...`)
        }
        else {
            Duelers.push({ dueler, weapon, duelerID })

            if (Duelers.length % 2 == 0) {

                postMessage(botID, `@${channel} has accepted ${Duelers[Duelers.length - 2].dueler}'s duel and will be fighting with their ${weapon}`)
            }
            else {
                postMessage(botID, `@${channel} wants to duel with their ${weapon}!! Type '!duel' to fight them!`);
            }
        }
    }
    if (command === '!addincentive') {
        //check if user is in the allow_List (AKA, is a MOD or approved person)
        if (allow_List.includes(channel) || ismod === true) {
            const parsed = validateCommandArguments(command, args);
            if (!parsed.valid) {
                postMessage(botID, parsed.error || 'Usage: !addincentive <amount>');
                return;
            }
            const currentAmount = Number(incentiveData.read('incentive.amount')) || 0;
            const new_Amount = currentAmount + parsed.amount;
            incentiveData.update('incentive.amount', new_Amount);
            console.info('Incentive Amount Updated from $' + currentAmount.toFixed(2) + ' to $' + new_Amount.toFixed(2));
            postMessage(botID, 'Incentive Amount Updated from $' + currentAmount.toFixed(2) + ' to $' + new_Amount.toFixed(2));
        }
    }

    if (command === "!timezone") {
        if (isbroadcaster === true) {
            postMessage(botID, `Current streamer timezone offset is ${getStreamerUtcOffset()} (${getStreamerIsoString()}).`);
        }
        return;
    }

    if (command === "!settimezone") {
        if (isbroadcaster === true) {
            const rawZone = args.slice(1).join(" ").trim();
            if (!rawZone) {
                postMessage(botID, `Usage: !settimezone <timezone or offset> (e.g. America/Chicago, UTC+2, +5, -8)`);
                return;
            }
            const success = setStreamerTimezone(rawZone);
            if (success) {
                const activeZone = getStreamerTimezone();
                try {
                    let streakList = jsonfile.readFileSync(streak_Path);
                    if (streakList && typeof streakList === "object") {
                        streakList.Timezone = activeZone;
                        writeAtomicSync(streak_Path, streakList, { spaces: 2, EOL: "\n" });
                    }
                } catch (err) {
                    console.error("[Streaks] Failed to persist updated timezone to streaks file:", err.message);
                }
                const rearmed = timedMessagesScheduler.reanchorWallSlots();
                postMessage(botID, `Streamer timezone updated. Current offset: ${getStreamerUtcOffset()} (${getStreamerIsoString()}).`);
                if (rearmed > 0) {
                    console.info(`[Timers] Re-anchored ${rearmed} pending timer slot(s) to the new timezone.`);
                }
            } else {
                postMessage(botID, `Invalid timezone or offset "${rawZone}". Please provide a valid IANA zone or UTC offset.`);
            }
        }
        return;
    }

    ///////////////////////////////////
    //                               //
    //                               //
    //                               //
    //                               //
    //       CHAT COMMAND CALL       //
    //                               //
    //                               //
    //                               //
    //                               //
    ///////////////////////////////////

    if (command) {
        postCommand(command.slice(1));
    }
}; //on message top level bracket
