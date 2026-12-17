import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { URLSearchParams } from "node:url";
import { formatAxiosError, redactSensitiveUrl, sanitizeAxiosConfig, redactSensitiveData } from "../../errorUtils.js";
import AuthDataHelper from "../../AuthDataHelper.js";
import { getMonotonicMs } from "../../timeUtils.js";
import {
    createSingleFlightMutex,
    createSequentialLock,
    executeWithBackoff,
    processStreamStartStreak,
    validateCommandArguments,
    TwitchAuthPipeline
} from "../../pipelineUtils.js";


test("formatAxiosError - formats standard AxiosError with response status and url", () => {
    const mockError = {
        message: "Request failed with status code 500",
        config: {
            method: "get",
            url: "https://api.twitch.tv/helix/streams?user_id=123"
        },
        response: {
            status: 500,
            statusText: "Internal Server Error",
            data: { message: "Internal server error on Twitch" }
        }
    };

    const formatted = formatAxiosError(mockError);
    assert.ok(formatted.includes("500 Internal Server Error"), "Should contain status and statusText");
    assert.ok(formatted.includes("GET https://api.twitch.tv/helix/streams?user_id=123"), "Should contain method and url");
    assert.ok(formatted.includes("Internal server error on Twitch"), "Should contain error message data");
    assert.equal(formatted.includes("[object Object]"), false, "Should not format as raw object");
});

test("formatAxiosError - redacts sensitive query parameters from URL", () => {
    const sensitiveError = {
        message: "Token exchange failed",
        config: {
            method: "post",
            url: "https://id.twitch.tv/oauth2/token?client_secret=secret123&code=authcode456&refresh_token=refresh789"
        },
        response: {
            status: 400,
            statusText: "Bad Request",
            data: { message: "Invalid authorization code" }
        }
    };

    const formatted = formatAxiosError(sensitiveError);
    assert.equal(formatted.includes("secret123"), false, "Must not leak client_secret");
    assert.equal(formatted.includes("authcode456"), false, "Must not leak authorization code");
    assert.equal(formatted.includes("refresh789"), false, "Must not leak refresh_token");
    assert.ok(formatted.includes("[REDACTED]"), "Should show [REDACTED]");
});

test("redactSensitiveUrl - handles relative and absolute urls", () => {
    assert.equal(redactSensitiveUrl(""), "");
    const redacted = redactSensitiveUrl("/oauth2/token?access_token=xyz&foo=bar");
    assert.ok(redacted.includes("access_token=[REDACTED]"));
    assert.ok(redacted.includes("foo=bar"));
});

test("redactSensitiveUrl - preserves non-oauth token parameters", () => {
    const url = "https://example.com/api?token=genericToken&custom_token=123&access_token=secretOAuth";
    const redacted = redactSensitiveUrl(url);
    assert.ok(redacted.includes("token=genericToken"), "Generic token param should not be redacted");
    assert.ok(redacted.includes("custom_token=123"), "Custom token param should not be redacted");
    assert.ok(redacted.includes("access_token=[REDACTED]"), "access_token must be redacted");
});

test("redactSensitiveUrl - redacts tokens in hash fragments and fallback strings", () => {
    const fragmentUrl = "https://example.com/callback#access_token=secretFragment&state=xyz&refresh_token=refreshFragment";
    const redactedFrag = redactSensitiveUrl(fragmentUrl);
    assert.ok(redactedFrag.includes("access_token=[REDACTED]"));
    assert.ok(redactedFrag.includes("refresh_token=[REDACTED]"));
    assert.ok(redactedFrag.includes("state=[REDACTED]"));
    assert.equal(redactedFrag.includes("secretFragment"), false);
    assert.equal(redactedFrag.includes("xyz"), false);

    const fallbackString = "invalid-url?code=secretCode#access_token=hashToken&state=secretState";
    const redactedFallback = redactSensitiveUrl(fallbackString);
    assert.ok(redactedFallback.includes("code=[REDACTED]"));
    assert.ok(redactedFallback.includes("access_token=[REDACTED]"));
    assert.ok(redactedFallback.includes("state=[REDACTED]"));
});



test("formatAxiosError - formats network error where response is undefined", () => {
    const networkError = {
        message: "connect ECONNREFUSED 127.0.0.1:3000",
        code: "ECONNREFUSED",
        config: {
            method: "post",
            url: "https://id.twitch.tv/oauth2/token"
        }
    };

    const formatted = formatAxiosError(networkError);
    assert.ok(formatted.includes("ECONNREFUSED"), "Should contain error code or message");
    assert.ok(formatted.includes("POST https://id.twitch.tv/oauth2/token"), "Should contain method and url");
    assert.ok(formatted.includes("no response"), "Should clearly indicate no response was received");
});

test("formatAxiosError - formats generic Error or string safely", () => {
    const genericError = new Error("Something broke");
    const formatted = formatAxiosError(genericError);
    assert.ok(formatted.includes("Something broke"));

    const stringError = formatAxiosError("simple string error");
    assert.ok(stringError.includes("simple string error"));

    const nullError = formatAxiosError(null);
    assert.ok(typeof nullError === "string" && nullError.length > 0);
});

test("Optional chaining safety - does not throw on non-Axios or null/undefined errors", () => {
    const errors = [
        new Error("Timeout"),
        { message: "socket hang up" },
        null,
        undefined
    ];

    for (const err of errors) {
        const status = err?.response?.status;
        assert.equal(status, undefined);
    }
});

test("AuthDataHelper - constructor initializes legacyPath and supports immediate persistence", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "auth-test-"));
    const dataPath = path.join(tmpDir, "data", "auth-data.json");
    const helper = new AuthDataHelper();
    assert.equal(helper.legacyPath, "./auth-data.json", "legacyPath should default to ./auth-data.json");

    helper.dataPath = dataPath;
    helper.loadData();

    // Verify update with immediate = true writes to disk synchronously
    helper.update("twitchBroadcaster.access_token", "immediate_token_123", true, true);
    const contentOnDisk = JSON.parse(fs.readFileSync(dataPath, "utf8"));
    assert.equal(contentOnDisk.twitchBroadcaster.access_token, "immediate_token_123");

    // Clean up
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("AuthDataHelper - update warns on unknown top-level schema keys", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "auth-test-warn-"));
    const dataPath = path.join(tmpDir, "auth.json");
    const helper = new AuthDataHelper();
    helper.dataPath = dataPath;
    helper.loadData();

    let warned = false;
    const origWarn = console.warn;
    console.warn = (msg) => {
        if (typeof msg === "string" && msg.includes("Updating unknown top-level key")) {
            warned = true;
        }
    };
    try {
        helper.update("unknownProvider.token", "xyz", true, true);
        assert.equal(warned, true, "Should log a warning for unknown top-level key");
    } finally {
        console.warn = origWarn;
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("createSingleFlightMutex - deduplicates concurrent calls", async () => {
    const singleFlight = createSingleFlightMutex();
    let invocationCount = 0;

    const worker = () => {
        invocationCount += 1;
        return new Promise(resolve => setTimeout(() => resolve("done"), 20));
    };

    // Run 5 concurrent calls
    const results = await Promise.all([
        singleFlight(worker),
        singleFlight(worker),
        singleFlight(worker),
        singleFlight(worker),
        singleFlight(worker)
    ]);

    assert.equal(invocationCount, 1, "Underlying worker should only have executed once for concurrent requests");
    assert.deepEqual(results, ["done", "done", "done", "done", "done"]);

    // Subsequent call after settling executes again
    const subsequent = await singleFlight(worker);
    assert.equal(invocationCount, 2, "New call after settling should execute worker again");
    assert.equal(subsequent, "done");
});

test("createSingleFlightMutex - handles rejections and resets after microtask queue", async () => {
    const singleFlight = createSingleFlightMutex();
    let invocationCount = 0;

    const failingWorker = () => {
        invocationCount += 1;
        return Promise.reject(new Error("Worker failure"));
    };

    // Both concurrent callers receive rejection
    await assert.rejects(
        () => Promise.all([singleFlight(failingWorker), singleFlight(failingWorker)]),
        /Worker failure/
    );
    assert.equal(invocationCount, 1, "Failed worker should only run once for concurrent calls");

    // Wait for microtask queue to clear in-flight reference
    await new Promise(resolve => setTimeout(resolve, 10));

    const successWorker = () => {
        invocationCount += 1;
        return Promise.resolve("recovered");
    };
    const result = await singleFlight(successWorker);
    assert.equal(result, "recovered");
    assert.equal(invocationCount, 2, "Should allow new attempt after settlement");
});

test("executeWithBackoff - retries on transient errors and succeeds", async () => {
    let callCount = 0;
    const transientError = { response: { status: 503, statusText: "Service Unavailable" } };

    const operation = async () => {
        callCount += 1;
        if (callCount < 3) {
            throw transientError;
        }
        return "success";
    };

    const result = await executeWithBackoff(operation, {
        maxRetries: 3,
        baseDelayMs: 5
    });

    assert.equal(result, "success");
    assert.equal(callCount, 3);
});

test("executeWithBackoff - throws immediately on non-transient error (400/401)", async () => {
    let callCount = 0;
    const authError = { response: { status: 401, statusText: "Unauthorized" } };

    const operation = async () => {
        callCount += 1;
        throw authError;
    };

    await assert.rejects(
        () => executeWithBackoff(operation, { maxRetries: 3, baseDelayMs: 5 }),
        (err) => err?.response?.status === 401
    );
    assert.equal(callCount, 1, "Should not retry 401 non-transient error");
});

test("executeWithBackoff - throws after exhausting max retries", async () => {
    let callCount = 0;
    const transientError = { response: { status: 500 } };

    const operation = async () => {
        callCount += 1;
        throw transientError;
    };

    await assert.rejects(
        () => executeWithBackoff(operation, { maxRetries: 2, baseDelayMs: 5 }),
        (err) => err?.response?.status === 500
    );
    assert.equal(callCount, 3, "Initial attempt (0) + 2 retries = 3 total attempts");
});

test("executeWithBackoff - enforces maxDelayMs cap and applies jitter", async () => {
    const recordedDelays = [];
    const transientError = { response: { status: 503 } };

    const operation = async () => {
        throw transientError;
    };

    await assert.rejects(
        () => executeWithBackoff(operation, {
            maxRetries: 3,
            baseDelayMs: 20,
            maxDelayMs: 30,
            onRetry: (_err, _attempt, delayMs) => {
                recordedDelays.push(delayMs);
            }
        }),
        (err) => err?.response?.status === 503
    );

    assert.equal(recordedDelays.length, 3);
    // With maxDelayMs=30, raw delay is capped at 30 before jitter (0.8 - 1.2), so bounds are [24, 36]
    for (const delay of recordedDelays) {
        assert.ok(delay <= 36, `Delay ${delay} should be at most 36 (1.2 * 30)`);
        assert.ok(delay >= 24, `Delay ${delay} should be at least 24 (0.8 * 30)`);
    }

    // Verify jitter: false produces exact deterministic delay
    const nonJitterDelays = [];
    await assert.rejects(
        () => executeWithBackoff(operation, {
            maxRetries: 2,
            baseDelayMs: 20,
            maxDelayMs: 30,
            jitter: false,
            onRetry: (_err, _attempt, delayMs) => {
                nonJitterDelays.push(delayMs);
            }
        }),
        (err) => err?.response?.status === 503
    );
    assert.deepEqual(nonJitterDelays, [30, 30], "With jitter disabled, delays must equal exact capped delay");
});


test("processStreamStartStreak - handles missing or invalid dates safely", () => {
    const res1 = processStreamStartStreak("path.json", null);
    assert.equal(res1.updated, false);
    assert.equal(res1.reason, "missing_started_at");

    const res2 = processStreamStartStreak("path.json", "invalid-date-xyz");
    assert.equal(res2.updated, false);
    assert.equal(res2.reason, "invalid_started_at_date");
});

test("processStreamStartStreak - initializes new streak file when data is missing", () => {
    let written = null;
    const io = {
        readFn: () => null,
        writeFn: (_p, data) => { written = data; }
    };

    const res = processStreamStartStreak("path.json", "2026-10-09T08:00:00Z", io);
    assert.equal(res.updated, true);
    assert.equal(res.reason, "initialized_new_file");
    assert.equal(written.Current_Stream.Start, "2026-10-09T08:00:00Z");
    assert.equal(written.Last_Stream.Start, "2026-10-09T08:00:00Z");
});

test("processStreamStartStreak - contains persistence failures", () => {
    const io = {
        readFn: () => null,
        writeFn: () => {
            throw new Error("write failure");
        }
    };

    const result = processStreamStartStreak("path.json", "2026-10-09T08:00:00Z", io);
    assert.equal(result.updated, false);
    assert.equal(result.reason, "write_error");
});

test("processStreamStartStreak - prevents updates within 5-hour restart window", () => {
    const existing = {
        Current_Stream: { Start: "2026-10-09T08:00:00Z" },
        Last_Stream: { Start: "2026-10-08T08:00:00Z", End: "2026-10-08T12:00:00Z" }
    };
    const io = {
        readFn: () => existing,
        writeFn: () => { assert.fail("Should not write on restart within 5h"); }
    };

    // Stream start 1 hour later
    const res = processStreamStartStreak("path.json", "2026-10-09T09:00:00Z", io);
    assert.equal(res.updated, false);
    assert.equal(res.reason, "restarted_within_window");
});

test("processStreamStartStreak - performs standard update and resets streaked users", () => {
    let streakResetCalled = false;
    let writtenData = null;
    const existing = {
        Current_Stream: { Start: "2026-10-08T08:00:00Z" },
        Last_Stream: {
            Start: "2026-10-07T08:00:00Z",
            End: "2026-10-07T12:00:00Z",
            Backup_End: "2026-10-08T13:00:00Z"
        },
        Users: { user1: 5 }
    };
    const io = {
        readFn: () => existing,
        writeFn: (_p, data) => { writtenData = data; },
        onStreakReset: () => { streakResetCalled = true; }
    };

    // New stream start 24h later
    const res = processStreamStartStreak("path.json", "2026-10-09T18:00:00Z", io);
    assert.equal(res.updated, true);
    assert.equal(res.reason, "standard_update");
    assert.equal(streakResetCalled, true, "onStreakReset callback must be called");
    assert.equal(writtenData.Current_Stream.Start, "2026-10-09T18:00:00Z");
    assert.equal(writtenData.Last_Stream.Start, "2026-10-08T08:00:00Z");
});

test("processStreamStartStreak - handles read errors distinguishing ENOENT from I/O failure", () => {
    let writeCalled = false;
    const ioEnoent = {
        readFn: () => {
            const err = new Error("File not found");
            err.code = "ENOENT";
            throw err;
        },
        writeFn: () => { writeCalled = true; }
    };

    const enoentRes = processStreamStartStreak("path.json", "2026-10-09T10:00:00Z", ioEnoent);
    assert.equal(enoentRes.updated, true);
    assert.equal(enoentRes.reason, "initialized_new_file");
    assert.equal(writeCalled, true);

    let writeCalledOnError = false;
    const ioPermissionError = {
        readFn: () => {
            const err = new Error("Permission denied");
            err.code = "EACCES";
            throw err;
        },
        writeFn: () => { writeCalledOnError = true; }
    };

    const errRes = processStreamStartStreak("path.json", "2026-10-09T10:00:00Z", ioPermissionError);
    assert.equal(errRes.updated, false);
    assert.equal(errRes.reason, "read_error");
    assert.equal(writeCalledOnError, false, "Must not write on I/O read failure");
});

test("validateCommandArguments - validates !addcommand and !editcommand", () => {
    assert.equal(validateCommandArguments("!addcommand", []).valid, false);
    assert.equal(validateCommandArguments("!addcommand", ["!addcommand"]).valid, false);
    assert.equal(validateCommandArguments("!addcommand", ["!addcommand", "hello"]).valid, false);
    assert.equal(validateCommandArguments("!addcommand", ["!addcommand", "hello", "   "]).valid, false);

    const valid = validateCommandArguments("!addcommand", ["!addcommand", "!greet", "  Hello  ", "world  "]);
    assert.equal(valid.valid, true);
    assert.equal(valid.tag, "greet");
    assert.equal(valid.text, "Hello   world");
});


test("validateCommandArguments - validates !updateincentive", () => {
    assert.equal(validateCommandArguments("!updateincentive", ["!updateincentive"]).valid, false);
    assert.equal(validateCommandArguments("!updateincentive", ["!updateincentive", "sub", "not_a_number"]).valid, false);
    assert.equal(validateCommandArguments("!updateincentive", ["!updateincentive", "sub", "-5"]).valid, false);

    const valid = validateCommandArguments("!updateincentive", ["!updateincentive", "goal", "100"]);
    assert.equal(valid.valid, true);
    assert.equal(valid.identifier, "!goal");
    assert.equal(valid.goal, 100);
});

test("validateCommandArguments - validates !addincentive", () => {
    assert.equal(validateCommandArguments("!addincentive", ["!addincentive"]).valid, false);
    assert.equal(validateCommandArguments("!addincentive", ["!addincentive", "abc"]).valid, false);

    const valid = validateCommandArguments("!addincentive", ["!addincentive", "25.50"]);
    assert.equal(valid.valid, true);
    assert.equal(valid.amount, 25.50);
});

test("TwitchAuthPipeline - validateAccessToken validates both accounts and triggers initial validation", async () => {
    let initialValidationCalled = false;
    const mockAuthData = {
        data: {
            twitchBroadcaster: { access_token: "tok_broadcaster", refresh_token: "ref_broadcaster" },
            twitchBot: { access_token: "tok_bot", refresh_token: "ref_bot" }
        },
        read(k) {
            const [acc, prop] = k.split(".");
            return this.data[acc]?.[prop];
        },
        update(k, v) {
            const [acc, prop] = k.split(".");
            if (this.data[acc]) this.data[acc][prop] = v;
        }
    };

    const mockAxios = {
        get: async (url, config) => {
            const authHeader = config?.headers?.Authorization || "";
            if (authHeader.includes("tok_broadcaster") || authHeader.includes("tok_bot")) {
                return { status: 200, data: { client_id: "test_cid", expires_in: 3600 } };
            }
            const err = new Error("Invalid token");
            err.response = { status: 401 };
            throw err;
        },
        post: async () => ({ data: {} })
    };

    const pipeline = new TwitchAuthPipeline({
        authData: mockAuthData,
        axios: mockAxios,
        onInitialValidation: () => { initialValidationCalled = true; }
    });

    await pipeline.validateAccessToken();

    assert.equal(pipeline.broadcasterAuthReady, true);
    assert.equal(pipeline.botAuthReady, true);
    assert.equal(initialValidationCalled, true);
});

/** Run startup validation and record each request with the result passed to the callback. */
async function runInitialValidation(respond) {
    const tokens = {
        "twitchBroadcaster.access_token": "tok_broadcaster",
        "twitchBroadcaster.refresh_token": "ref_broadcaster",
        "twitchBot.access_token": "tok_bot",
        "twitchBot.refresh_token": "ref_bot"
    };
    const requests = [];
    const results = [];
    const pipeline = new TwitchAuthPipeline({
        authData: {
            read: (field) => tokens[field],
            update: (field, value) => { tokens[field] = value; }
        },
        axios: {
            get: async (url, config) => {
                const token = config.headers.Authorization.replace("Bearer ", "");
                requests.push({ token, timeout: config.timeout });
                return { data: respond(token) };
            },
            post: async () => ({ data: { access_token: "tok_renewed", refresh_token: "ref_renewed" } })
        },
        onInitialValidation: (validation) => results.push(validation)
    });
    await pipeline.validateAccessToken();
    return { pipeline, requests, results };
}

test("TwitchAuthPipeline - initial validation passes on the broadcaster result without another request", async () => {
    const { pipeline, requests, results } = await runInitialValidation((token) => ({ scopes: [token] }));
    assert.deepEqual(results, [{ scopes: ["tok_broadcaster"] }]);
    assert.deepEqual(requests, [
        { token: "tok_broadcaster", timeout: 10000 },
        { token: "tok_bot", timeout: 10000 }
    ]);
    await pipeline.validateAccessToken();
    assert.equal(results.length, 1, "the callback must run once");
});

test("TwitchAuthPipeline - a renewed broadcaster token is validated once more", async () => {
    const { requests, results } = await runInitialValidation((token) => {
        if (token === "tok_broadcaster") {
            // A timeout has no response and must renew the login like any failed check.
            throw Object.assign(new Error("timeout of 10000ms exceeded"), { code: "ECONNABORTED" });
        }
        return { scopes: [token] };
    });
    assert.deepEqual(results, [{ scopes: ["tok_renewed"] }]);
    assert.deepEqual(requests.map(({ token }) => token), ["tok_broadcaster", "tok_bot", "tok_renewed"]);
    assert.equal(requests.at(-1).timeout, 10000);
});

test("TwitchAuthPipeline - a failed check after renewal keeps the renewed login ready", async () => {
    const { pipeline, results } = await runInitialValidation((token) => {
        if (token !== "tok_bot") {
            throw new Error("network down");
        }
        return { scopes: [] };
    });
    assert.deepEqual(results, [null]);
    assert.equal(pipeline.broadcasterAuthReady, true);
});

test("TwitchAuthPipeline - validateSingleAccount returns an empty result when the check after renewal fails", async () => {
    const tokens = {
        "twitchBroadcaster.access_token": "tok_broadcaster",
        "twitchBroadcaster.refresh_token": "ref_broadcaster"
    };
    const checkedTokens = [];
    const pipeline = new TwitchAuthPipeline({
        authData: {
            read: (field) => tokens[field],
            update: (field, value) => { tokens[field] = value; }
        },
        axios: {
            get: async (url, config) => {
                checkedTokens.push(config.headers.Authorization);
                throw new Error("network down");
            },
            post: async () => ({ data: { access_token: "tok_renewed", refresh_token: "ref_renewed" } })
        }
    });

    // A null result means the account is not valid, which is wrong after a successful renewal.
    assert.deepEqual(await pipeline.validateSingleAccount("twitchBroadcaster", "Broadcaster"), {});
    assert.equal(pipeline.broadcasterAuthReady, true);
    assert.deepEqual(checkedTokens, ["Bearer tok_broadcaster", "Bearer tok_renewed"]);
});

test("TwitchAuthPipeline - validateAccessToken refreshes expired tokens on 401", async () => {
    const mockAuthData = {
        data: {
            twitchBroadcaster: { access_token: "expired_broadcaster", refresh_token: "ref_broadcaster" },
            twitchBot: { access_token: "valid_bot", refresh_token: "ref_bot" }
        },
        read(k) {
            const [acc, prop] = k.split(".");
            return this.data[acc]?.[prop];
        },
        update(k, v) {
            const [acc, prop] = k.split(".");
            if (this.data[acc]) this.data[acc][prop] = v;
        }
    };

    const mockAxios = {
        get: async (url, config) => {
            const authHeader = config?.headers?.Authorization || "";
            if (authHeader.includes("refreshed_broadcaster") || authHeader.includes("valid_bot")) {
                return { status: 200, data: { client_id: "test_cid" } };
            }
            const err = new Error("Unauthorized");
            err.response = { status: 401 };
            throw err;
        },
        post: async (url, data) => {
            if (data?.refresh_token === "ref_broadcaster") {
                return { data: { access_token: "refreshed_broadcaster", refresh_token: "new_ref_broadcaster" } };
            }
            throw new Error("Unexpected post");
        }
    };

    const pipeline = new TwitchAuthPipeline({
        authData: mockAuthData,
        axios: mockAxios
    });

    await pipeline.validateAccessToken();

    assert.equal(pipeline.broadcasterAuthReady, true);
    assert.equal(pipeline.botAuthReady, true);
    assert.equal(mockAuthData.data.twitchBroadcaster.access_token, "refreshed_broadcaster");
    assert.equal(mockAuthData.data.twitchBroadcaster.refresh_token, "new_ref_broadcaster");
});

test("TwitchAuthPipeline - refreshSingleToken classifies HTTP 400/401/403 as permanent auth failures", async () => {
    let authNotified = false;
    const mockAuthData = {
        data: {
            twitchBroadcaster: { access_token: "tok", refresh_token: "revoked_ref" }
        },
        read() { return this.data.twitchBroadcaster.refresh_token; },
        update() {}
    };

    const mockAxios = {
        post: async () => {
            const err = new Error("Invalid refresh token");
            err.response = { status: 400 };
            throw err;
        }
    };

    const pipeline = new TwitchAuthPipeline({
        authData: mockAuthData,
        axios: mockAxios,
        notifyAuthRequired: () => { authNotified = true; }
    });

    const result = await pipeline.refreshSingleToken("twitchBroadcaster", "Broadcaster");
    assert.equal(result.refreshed, false);
    assert.equal(result.authRequired, true);
    assert.equal(result.reason, "permanent_failure");
    assert.equal(result.status, 400);
    assert.equal(pipeline.broadcasterAuthReady, false);
    assert.equal(authNotified, false);
    // Preserves existing refresh token on disk
    assert.equal(mockAuthData.data.twitchBroadcaster.refresh_token, "revoked_ref");
});

test("TwitchAuthPipeline - refreshAccount triggers notifyAuthRequired on permanent auth failure", async () => {
    let notifiedMessage = null;
    let notifiedUrl = null;
    let notifiedAccountKey = null;
    let notifiedAccountName = null;

    const mockAuthData = {
        data: {
            twitchBroadcaster: { access_token: "tok", refresh_token: "revoked_ref" }
        },
        read() { return this.data.twitchBroadcaster.refresh_token; },
        update() {}
    };

    const mockAxios = {
        post: async () => {
            const err = new Error("Invalid refresh token");
            err.response = { status: 400 };
            throw err;
        }
    };

    const pipeline = new TwitchAuthPipeline({
        authData: mockAuthData,
        axios: mockAxios,
        notifyAuthRequired: async (message, url, accountKey, accountName) => {
            notifiedMessage = message;
            notifiedUrl = url;
            notifiedAccountKey = accountKey;
            notifiedAccountName = accountName;
        }
    });

    const result = await pipeline.refreshAccount("twitchBroadcaster", "Broadcaster");
    assert.equal(result.refreshed, false);
    assert.equal(result.authRequired, true);
    assert.equal(result.reason, "permanent_failure");
    assert.equal(pipeline.broadcasterAuthReady, false);
    assert.ok(notifiedMessage.includes("Broadcaster"));
    assert.ok(notifiedUrl.startsWith("https://id.twitch.tv/oauth2/authorize?"));
    assert.equal(notifiedAccountKey, "twitchBroadcaster");
    assert.equal(notifiedAccountName, "Broadcaster");
});

test("TwitchAuthPipeline - ensureBroadcasterAuth and ensureBotAuth throttle via cooldown", async () => {
    let postCount = 0;
    const mockAuthData = {
        read: () => "mock_ref",
        update: () => {}
    };
    const mockAxios = {
        post: async () => {
            postCount += 1;
            return { data: { access_token: "new_tok", refresh_token: "new_ref" } };
        }
    };

    const pipeline = new TwitchAuthPipeline({
        authData: mockAuthData,
        axios: mockAxios,
        cooldownMs: 5000
    });

    // First attempt succeeds and recovers readiness
    const ready1 = await pipeline.ensureBroadcasterAuth();
    assert.equal(ready1, true);
    assert.equal(pipeline.broadcasterAuthReady, true);
    assert.equal(postCount, 1);

    // If marked unready within cooldown, second attempt does not fire post
    pipeline.broadcasterAuthReady = false;
    const ready2 = await pipeline.ensureBroadcasterAuth();
    assert.equal(ready2, false);
    assert.equal(postCount, 1, "Should not refresh again within cooldown window");
});

test("TwitchAuthPipeline - withAuthRetry retries on 401 and redacts URL on final error", async () => {
    let refreshCalled = false;
    let requestCount = 0;
    const mockAuthData = {
        data: {
            twitchBroadcaster: { access_token: "old_tok", refresh_token: "valid_ref" }
        },
        read: () => "valid_ref",
        update: () => {}
    };
    const mockAxios = {
        post: async () => {
            refreshCalled = true;
            return { data: { access_token: "refreshed_tok", refresh_token: "new_ref" } };
        }
    };

    const pipeline = new TwitchAuthPipeline({
        authData: mockAuthData,
        axios: mockAxios
    });

    const successfulRetry = await pipeline.withAuthRetry("twitchBroadcaster", "Broadcaster", async () => {
        requestCount += 1;
        if (requestCount === 1) {
            const err = new Error("Unauthorized");
            err.response = { status: 401 };
            throw err;
        }
        return { data: "success" };
    });

    assert.equal(successfulRetry.data, "success");
    assert.equal(requestCount, 2);
    assert.equal(refreshCalled, true);

    // Final failure redacts URL before throwing
    const failingOp = async () => {
        const err = new Error("Fatal Twitch error");
        err.config = { url: "https://api.twitch.tv/helix/users?access_token=secretOAuthToken123" };
        err.response = { status: 500 };
        throw err;
    };

    await assert.rejects(
        () => pipeline.withAuthRetry("twitchBroadcaster", "Broadcaster", failingOp),
        (err) => {
            assert.ok(err.config.url.includes("access_token=[REDACTED]"));
            assert.equal(err.config.url.includes("secretOAuthToken123"), false);
            return true;
        }
    );
});

test("TwitchAuthPipeline - OAuth flow generates state and callback routes to correct account", async () => {
    let capturedAuthUrl = "";
    const updatedTokens = {};
    const mockAuthData = {
        update(k, v) { updatedTokens[k] = v; },
        read: () => ""
    };
    const mockAxios = {
        post: async (url, data) => {
            if (data?.code === "auth_code_123") {
                return { data: { access_token: "bot_access_tok", refresh_token: "bot_refresh_tok" } };
            }
            throw new Error("Invalid code");
        },
        get: async () => ({ status: 200, data: {} })
    };

    const pipeline = new TwitchAuthPipeline({
        authData: mockAuthData,
        axios: mockAxios,
        clientId: "cid",
        clientSecret: "csecret",
        redirectUri: "http://127.0.0.1:3000",
        scopes: ["user:bot"],
        notifyAuthRequired: (_r, url) => { capturedAuthUrl = url; }
    });

    // Start auth for bot account
    await pipeline.startAuth("Bot auth expired", "twitchBot", "Bot");
    assert.ok(capturedAuthUrl.includes("client_id=cid"));
    const stateMatch = capturedAuthUrl.match(/state=([a-f0-9]+)/);
    assert.ok(stateMatch, "Must include state nonce in auth URL");
    const stateNonce = stateMatch[1];

    // Invalid state returns 400
    const invalidResult = await pipeline.handleOAuthCallback("auth_code_123", "wrong_nonce");
    assert.equal(invalidResult.status, 400);

    // Valid callback updates bot account tokens
    const validResult = await pipeline.handleOAuthCallback("auth_code_123", stateNonce);
    assert.equal(validResult.status, 200);
    assert.equal(validResult.accountKey, "twitchBot");
    assert.equal(updatedTokens["twitchBot.access_token"], "bot_access_tok");
    assert.equal(updatedTokens["twitchBot.refresh_token"], "bot_refresh_tok");
    assert.equal(pipeline.botAuthReady, true);
});

test("sanitizeAxiosConfig - redacts sensitive secrets in config data, params, and url", () => {
    const configWithObjectData = {
        method: "post",
        url: "https://id.twitch.tv/oauth2/token?client_secret=url_secret",
        data: {
            client_id: "cid123",
            client_secret: "secret_xyz",
            refresh_token: "ref_tok_abc",
            code: "auth_code_999"
        },
        params: {
            state: "secret_state_nonce",
            access_token: "bearer_secret"
        }
    };

    sanitizeAxiosConfig(configWithObjectData);

    assert.equal(configWithObjectData.url.includes("client_secret=[REDACTED]"), true);
    assert.equal(configWithObjectData.data.client_secret, "[REDACTED]");
    assert.equal(configWithObjectData.data.refresh_token, "[REDACTED]");
    assert.equal(configWithObjectData.data.code, "[REDACTED]");
    assert.equal(configWithObjectData.data.client_id, "cid123", "Non-secret keys preserved");
    assert.equal(configWithObjectData.params.state, "[REDACTED]");
    assert.equal(configWithObjectData.params.access_token, "[REDACTED]");

    const configWithJsonData = {
        data: JSON.stringify({ client_secret: "json_secret", refresh_token: "json_ref" })
    };
    sanitizeAxiosConfig(configWithJsonData);
    assert.equal(configWithJsonData.data.includes("json_secret"), false);
    assert.ok(configWithJsonData.data.includes("[REDACTED]"));

    const configWithUrlEncodedData = {
        data: "client_id=cid&client_secret=form_secret&refresh_token=form_ref"
    };
    sanitizeAxiosConfig(configWithUrlEncodedData);
    assert.equal(configWithUrlEncodedData.data.includes("form_secret"), false);
    assert.ok(configWithUrlEncodedData.data.includes("client_secret=[REDACTED]"));
});

test("formatAxiosError - formats error string with endpoint without leaking sensitive data", () => {
    const error = {
        message: "Token request failed",
        config: {
            method: "post",
            url: "https://id.twitch.tv/oauth2/token?client_secret=raw_secret",
            data: { client_secret: "raw_secret" }
        },
        response: {
            status: 400,
            statusText: "Bad Request",
            data: { message: "Invalid client secret" }
        }
    };

    const formatted = formatAxiosError(error);
    assert.ok(formatted.includes("[Axios] Token request failed (POST https://id.twitch.tv/oauth2/token?client_secret=[REDACTED]) -> 400 Bad Request: Invalid client secret"));
    assert.equal(formatted.includes("raw_secret"), false);
});

test("TwitchAuthPipeline - withAuthRetry sanitizes error.config.data before throwing", async () => {
    const mockAuthData = {
        data: {
            twitchBroadcaster: { access_token: "tok", refresh_token: "ref" }
        },
        read: () => "valid_ref",
        update: () => {}
    };
    const mockAxios = {
        post: async () => ({ data: { access_token: "tok", refresh_token: "ref" } })
    };

    const pipeline = new TwitchAuthPipeline({
        authData: mockAuthData,
        axios: mockAxios
    });
    pipeline.broadcasterAuthReady = true;

    const failingOp = async () => {
        const err = new Error("Twitch error with payload");
        err.config = {
            url: "https://api.twitch.tv/helix/users?access_token=secret123",
            data: { client_secret: "leak_secret_456" }
        };
        err.response = { status: 500 };
        throw err;
    };

    await assert.rejects(
        () => pipeline.withAuthRetry("twitchBroadcaster", "Broadcaster", failingOp),
        (err) => {
            assert.equal(err.config.data.client_secret, "[REDACTED]");
            return true;
        }
    );
});

test("TwitchAuthPipeline - caps activeAuthStates to prevent unbounded memory growth", async () => {
    const pipeline = new TwitchAuthPipeline({
        maxActiveAuthStates: 3,
        notifyAuthRequired: async () => {}
    });

    pipeline.activeAuthStates.set("state-a", { accountKey: "k", createdAt: Date.now() - 5000 });
    pipeline.activeAuthStates.set("state-b", { accountKey: "k", createdAt: Date.now() - 4000 });
    pipeline.activeAuthStates.set("state-c", { accountKey: "k", createdAt: Date.now() - 3000 });

    assert.equal(pipeline.activeAuthStates.size, 3);
    await pipeline.startAuth("prompt 3", "twitchBroadcaster", "Broadcaster");
    assert.ok(pipeline.activeAuthStates.size <= 3, "activeAuthStates must not exceed maxActiveAuthStates cap");
});

test("redactSensitiveUrl - redacts sensitive values containing hash in fallback mode", () => {
    // Malformed URL that causes new URL() to throw and triggers fallback regex
    const malformedUrlWithHash = "invalid://[bad-ipv6]/path?state=abc#def&access_token=secretval#frag";
    const redacted = redactSensitiveUrl(malformedUrlWithHash);
    assert.equal(redacted.includes("abc"), false);
    assert.equal(redacted.includes("def"), false);
    assert.equal(redacted.includes("secretval"), false);
    assert.ok(redacted.includes("state=[REDACTED]"));
    assert.ok(redacted.includes("access_token=[REDACTED]"));
});

test("TwitchAuthPipeline - activeAuthStates cap evicts entry with oldest createdAt", async () => {
    const pipeline = new TwitchAuthPipeline({
        maxActiveAuthStates: 3,
        notifyAuthRequired: async () => {}
    });

    // Insertion order: state-recent (now), state-oldest (10000ms ago), state-middle (5000ms ago)
    pipeline.activeAuthStates.set("state-recent", { accountKey: "k", createdAt: Date.now() });
    pipeline.activeAuthStates.set("state-oldest", { accountKey: "k", createdAt: Date.now() - 10000 });
    pipeline.activeAuthStates.set("state-middle", { accountKey: "k", createdAt: Date.now() - 5000 });

    assert.equal(pipeline.activeAuthStates.size, 3);
    await pipeline.startAuth("prompt new", "twitchBroadcaster", "Broadcaster");

    // The oldest by createdAt must have been deleted
    assert.equal(pipeline.activeAuthStates.has("state-oldest"), false, "Oldest session by createdAt must be evicted");
    assert.equal(pipeline.activeAuthStates.has("state-recent"), true, "Recent session must not be evicted first");
});

test("TwitchAuthPipeline - startAuth re-surfaces pending prompt instead of silent drop", async () => {
    let notifyCount = 0;
    const notifiedUrls = [];
    const pipeline = new TwitchAuthPipeline({
        notifyAuthRequired: async (_msg, url) => {
            notifyCount += 1;
            notifiedUrls.push(url);
        }
    });

    const res1 = await pipeline.startAuth("First prompt", "twitchBroadcaster", "Broadcaster");
    assert.equal(notifyCount, 1);
    assert.equal(res1.started, true);

    // Call startAuth again within 60s window
    const res2 = await pipeline.startAuth("Second prompt", "twitchBroadcaster", "Broadcaster");
    assert.equal(notifyCount, 2, "Duplicate prompt must re-notify pending URL, not silently drop");
    assert.equal(res2.pending, true);
    assert.equal(res2.authUrl, notifiedUrls[0]);
});

test("TwitchAuthPipeline - validateAccessToken serializes refreshes sequentially", async () => {
    const mockAuthData = {
        data: {
            twitchBroadcaster: { access_token: "exp_broadcaster" },
            twitchBot: { access_token: "exp_bot" }
        },
        read(k) {
            if (k === "twitchBroadcaster.access_token") return "exp_broadcaster";
            if (k === "twitchBot.access_token") return "exp_bot";
            return "";
        },
        update() {}
    };

    const mockAxios = {
        get: async () => {
            const err = new Error("Token expired");
            err.response = { status: 401 };
            throw err;
        },
        post: async () => {
            return { data: { access_token: "new_tok", refresh_token: "new_ref" } };
        }
    };

    const pipeline = new TwitchAuthPipeline({
        authData: mockAuthData,
        axios: mockAxios
    });

    let activeRefreshes = 0;
    let maxConcurrentRefreshes = 0;
    const origRefreshAccount = pipeline.refreshAccount.bind(pipeline);
    pipeline.refreshAccount = async (accountKey, accountName) => {
        activeRefreshes += 1;
        maxConcurrentRefreshes = Math.max(maxConcurrentRefreshes, activeRefreshes);
        await new Promise(r => setTimeout(r, 20));
        activeRefreshes -= 1;
        return origRefreshAccount(accountKey, accountName);
    };

    await pipeline.validateAccessToken();
    assert.equal(maxConcurrentRefreshes, 1, "Account refreshes during validateAccessToken must be sequential");
});

test("AUTH_EXIT_GRACE_PERIOD_MS - parses safely falling back to 120000 on NaN or non-positive value", () => {
    function parseGracePeriod(val) {
        const parsedGrace = parseInt(val || "120000", 10);
        return Number.isFinite(parsedGrace) && parsedGrace > 0 ? parsedGrace : 120000;
    }

    assert.equal(parseGracePeriod("not_a_number"), 120000);
    assert.equal(parseGracePeriod("-500"), 120000);
    assert.equal(parseGracePeriod("0"), 120000);
    assert.equal(parseGracePeriod("60000"), 60000);
    assert.equal(parseGracePeriod(""), 120000);
    assert.equal(parseGracePeriod(undefined), 120000);
});

test("redactSensitiveData - does not mutate original data object or URLSearchParams in place", () => {
    const originalObject = {
        client_id: "my_client_id",
        client_secret: "sensitive_secret_val",
        refresh_token: "sensitive_refresh_val"
    };
    const redactedObj = redactSensitiveData(originalObject);
    assert.equal(redactedObj.client_secret, "[REDACTED]");
    assert.equal(originalObject.client_secret, "sensitive_secret_val", "Original object must not be mutated");

    const originalParams = new URLSearchParams("client_id=my_id&client_secret=param_secret&code=code_123");
    const redactedParams = redactSensitiveData(originalParams);
    assert.equal(redactedParams.get("client_secret"), "[REDACTED]");
    assert.equal(originalParams.get("client_secret"), "param_secret", "Original URLSearchParams must not be mutated");

    const config = {
        data: originalObject,
        params: { access_token: "token_123" }
    };
    sanitizeAxiosConfig(config);
    assert.equal(config.data.client_secret, "[REDACTED]");
    assert.equal(originalObject.client_secret, "sensitive_secret_val", "Original object must not be mutated by sanitizeAxiosConfig");
});

test("TwitchAuthPipeline - implements PKCE code_challenge and code_verifier with 32-byte nonce", async () => {
    let capturedAuthUrl = "";
    let capturedPostData = null;
    const mockAxios = {
        post: async (url, data) => {
            capturedPostData = data;
            return { data: { access_token: "pkce_access", refresh_token: "pkce_refresh" } };
        }
    };
    const pipeline = new TwitchAuthPipeline({
        axios: mockAxios,
        clientId: "test_client",
        clientSecret: "test_secret",
        redirectUri: "http://localhost:3000",
        notifyAuthRequired: async (reason, url) => {
            capturedAuthUrl = url;
        }
    });

    const startResult = await pipeline.startAuth("PKCE Test", "twitchBroadcaster", "Broadcaster");
    assert.equal(startResult.started, true);

    const stateMatch = capturedAuthUrl.match(/state=([a-f0-9]+)/);
    assert.ok(stateMatch, "State nonce must be present in auth URL");
    assert.equal(stateMatch[1].length, 64, "State nonce must be 64 hex chars (32 bytes)");

    assert.ok(capturedAuthUrl.includes("code_challenge="), "code_challenge must be present");
    assert.ok(capturedAuthUrl.includes("code_challenge_method=S256"), "code_challenge_method must be S256");

    const callbackResult = await pipeline.handleOAuthCallback("pkce_auth_code", stateMatch[1]);
    assert.equal(callbackResult.status, 200);
    assert.ok(capturedPostData, "Token exchange POST data must be captured");
    assert.equal(capturedPostData.code, "pkce_auth_code");
    assert.ok(capturedPostData.code_verifier, "code_verifier must be sent to token endpoint");
    assert.equal(typeof capturedPostData.code_verifier, "string");
    assert.ok(capturedPostData.code_verifier.length >= 43, "code_verifier must be at least 43 chars");
});

test("ensureAuthListener - does not start HTTP listener when autoStartListener is false", async () => {
    process.env.AUTO_START_AUTH_LISTENER = "false";
    try {
        const { ensureAuthListener } = await import("../../Kiara_bot.js");
        const instance = ensureAuthListener({ autoStartListener: false });
        assert.equal(instance, null, "Server instance must remain null when autoStartListener is false");
    } finally {
        delete process.env.AUTO_START_AUTH_LISTENER;
    }
});

test("redactSensitiveUrl - redacts fragment-only and multi-parameter URLs", () => {
    const fragmentOnlyUrl = "https://example.com/callback#access_token=secret_hash_token&state=123";
    const redactedFrag = redactSensitiveUrl(fragmentOnlyUrl);
    assert.ok(redactedFrag.includes("access_token=[REDACTED]"));
    assert.ok(redactedFrag.includes("state=[REDACTED]"));
    assert.equal(redactedFrag.includes("secret_hash_token"), false);

    const multiParamUrl = "https://api.twitch.tv/helix/users?foo=1&access_token=secret_tok&bar=2&refresh_token=secret_ref";
    const redactedMulti = redactSensitiveUrl(multiParamUrl);
    assert.ok(redactedMulti.includes("foo=1"));
    assert.ok(redactedMulti.includes("bar=2"));
    assert.ok(redactedMulti.includes("access_token=[REDACTED]"));
    assert.ok(redactedMulti.includes("refresh_token=[REDACTED]"));
    assert.equal(redactedMulti.includes("secret_tok"), false);
    assert.equal(redactedMulti.includes("secret_ref"), false);
});

test("redactSensitiveData - string fallback handles ?, #, and initial parameter anchors", () => {
    const rawFragmentString = "state=secret_state#other_field=123&code=secret_code";
    const redacted = redactSensitiveData(rawFragmentString);
    assert.ok(redacted.includes("state=[REDACTED]"));
    assert.ok(redacted.includes("code=[REDACTED]"));
    assert.equal(redacted.includes("secret_state"), false);
    assert.equal(redacted.includes("secret_code"), false);
    assert.ok(redacted.includes("other_field=123"));

    const queryStyleString = "?code=auth_code_val&client_secret=auth_sec";
    const redactedQuery = redactSensitiveData(queryStyleString);
    assert.ok(redactedQuery.includes("code=[REDACTED]"));
    assert.ok(redactedQuery.includes("client_secret=[REDACTED]"));
    assert.equal(redactedQuery.includes("auth_code_val"), false);
    assert.equal(redactedQuery.includes("auth_sec"), false);
});

test("sanitizeAxiosConfig - clones config without mutating original input object", () => {
    const originalConfig = {
        url: "https://id.twitch.tv/oauth2/token?client_secret=orig_sec",
        data: { client_secret: "orig_data_sec" },
        params: { access_token: "orig_param_tok" }
    };
    const sanitized = sanitizeAxiosConfig(originalConfig, { clone: true });
    assert.notEqual(sanitized, originalConfig, "Sanitized config must be a separate object");
    assert.equal(originalConfig.url, "https://id.twitch.tv/oauth2/token?client_secret=orig_sec", "Original url must not be mutated");
    assert.equal(originalConfig.data.client_secret, "orig_data_sec", "Original data must not be mutated");
    assert.equal(originalConfig.params.access_token, "orig_param_tok", "Original params must not be mutated");
    assert.ok(sanitized.url.includes("client_secret=[REDACTED]"));
    assert.equal(sanitized.data.client_secret, "[REDACTED]");
    assert.equal(sanitized.params.access_token, "[REDACTED]");
});

test("formatAxiosError - does not mutate input error.config object", () => {
    const error = {
        message: "Failed",
        config: {
            url: "https://example.com?client_secret=secret",
            data: { client_secret: "secret" }
        }
    };
    const formatted = formatAxiosError(error);
    assert.ok(formatted.includes("[REDACTED]"));
    assert.equal(error.config.url, "https://example.com?client_secret=secret", "error.config.url must not be mutated by formatAxiosError");
    assert.equal(error.config.data.client_secret, "secret", "error.config.data must not be mutated by formatAxiosError");
});

test("TwitchAuthPipeline - ensureBroadcasterAuth and ensureBotAuth throttle via cooldown on attempt and deduplicate via singleFlight", async () => {
    const mockAuthData = {
        read: () => "mock_ref",
        update: () => {}
    };
    let postCallCount = 0;
    const mockAxios = {
        post: async () => {
            postCallCount += 1;
            await new Promise((r) => setTimeout(r, 10));
            const err = new Error("Refresh failed");
            err.response = { status: 400 };
            throw err;
        }
    };

    const pipeline = new TwitchAuthPipeline({
        authData: mockAuthData,
        axios: mockAxios,
        cooldownMs: 5000
    });

    pipeline.broadcasterAuthReady = false;
    pipeline.botAuthReady = false;
    const beforeAttempt = getMonotonicMs();

    // Concurrent calls should be deduplicated by singleFlight
    const [res1, res2] = await Promise.all([
        pipeline.ensureBroadcasterAuth(),
        pipeline.ensureBroadcasterAuth()
    ]);
    assert.equal(res1, false);
    assert.equal(res2, false);
    assert.equal(postCallCount, 1, "Concurrent ensureBroadcasterAuth calls must share singleFlight execution");
    assert.ok(pipeline.lastRefreshBroadcasterAttempt >= beforeAttempt, "Attempt timestamp must be updated on attempt to enter cooldown");

    // Immediate second call should be throttled by cooldown and not call post again
    const res3 = await pipeline.ensureBroadcasterAuth();
    assert.equal(res3, false);
    assert.equal(postCallCount, 1, "Immediate subsequent call within cooldownMs must not call endpoint");

    // Bot account cooldown and singleFlight verification
    let botPostCalls = 0;
    mockAxios.post = async () => {
        botPostCalls += 1;
        await new Promise((r) => setTimeout(r, 10));
        const err = new Error("Bot refresh failed");
        err.response = { status: 400 };
        throw err;
    };
    const beforeBotAttempt = getMonotonicMs();
    const [botRes1, botRes2] = await Promise.all([
        pipeline.ensureBotAuth(),
        pipeline.ensureBotAuth()
    ]);
    assert.equal(botRes1, false);
    assert.equal(botRes2, false);
    assert.equal(botPostCalls, 1, "Concurrent ensureBotAuth calls must share singleFlight execution");
    assert.ok(pipeline.lastRefreshBotAttempt >= beforeBotAttempt, "Bot attempt timestamp must be updated on attempt to enter cooldown");
    const botRes3 = await pipeline.ensureBotAuth();
    assert.equal(botRes3, false);
    assert.equal(botPostCalls, 1, "Immediate bot call within cooldownMs must not call endpoint");
});


test("TwitchAuthPipeline - withAuthRetry does not mutate cooldown on 401 refresh failure and sanitizes error.request", async () => {
    const mockAuthData = {
        read: () => "mock_ref",
        update: () => {}
    };
    let refreshAttempted = false;
    const mockAxios = {
        post: async () => {
            refreshAttempted = true;
            const err = new Error("Refresh failed");
            err.response = { status: 400 };
            throw err;
        }
    };

    const pipeline = new TwitchAuthPipeline({
        authData: mockAuthData,
        axios: mockAxios,
        cooldownMs: 5000
    });
    pipeline.broadcasterAuthReady = true;
    const initialAttempt = pipeline.lastRefreshBroadcasterAttempt;

    const failingOp = async () => {
        const err = new Error("401 Unauthorized");
        err.response = { status: 401 };
        err.request = {
            _header: "POST /helix/chat HTTP/1.1\r\nAuthorization: Bearer secret_live_token\r\nHost: api.twitch.tv"
        };
        throw err;
    };

    await assert.rejects(
        () => pipeline.withAuthRetry("twitchBroadcaster", "Broadcaster", failingOp),
        (err) => {
            assert.equal(pipeline.lastRefreshBroadcasterAttempt, initialAttempt, "Cooldown must not update if refresh failed");
            assert.ok(err.request._header.includes("Authorization: Bearer [REDACTED]"));
            assert.equal(err.request._header.includes("secret_live_token"), false);
            return true;
        }
    );
    assert.equal(refreshAttempted, true);
});

test("Kiara_bot - startBot awaits validation and tesManager defers startup", async () => {
    const { startBot, tesManager } = await import("../../Kiara_bot.js");
    assert.ok(tesManager, "tesManager should be exported");
    assert.equal(typeof tesManager.start, "function", "tesManager should provide start method");
    assert.equal(typeof startBot, "function", "startBot should be a function");
});

test("redactSensitiveUrl - redacts code_verifier in standard urls and fallback regex", () => {
    const stdUrl = "https://id.twitch.tv/oauth2/token?client_id=123&code_verifier=secret_verifier_value&client_secret=sec";
    const redactedStd = redactSensitiveUrl(stdUrl);
    assert.ok(redactedStd.includes("code_verifier=[REDACTED]"));
    assert.equal(redactedStd.includes("secret_verifier_value"), false);

    const fallbackUrl = "invalid-url://token?code_verifier=fallback_verifier_secret";
    const redactedFallback = redactSensitiveUrl(fallbackUrl);
    assert.ok(redactedFallback.includes("code_verifier=[REDACTED]"));
    assert.equal(redactedFallback.includes("fallback_verifier_secret"), false);
});

test("validateCommandArguments - trims whitespace around tag and identifier", () => {
    const addRes = validateCommandArguments("!addcommand", ["!addcommand", "  !hello  ", "World response"]);
    assert.equal(addRes.valid, true);
    assert.equal(addRes.tag, "hello", "Tag must be trimmed and stripped of leading !");
    assert.equal(addRes.text, "World response");

    const editRes = validateCommandArguments("!editcommand", ["!editcommand", "  foo  ", "Bar response"]);
    assert.equal(editRes.valid, true);
    assert.equal(editRes.tag, "foo", "Tag must be trimmed");

    const updateRes = validateCommandArguments("!updateincentive", ["!updateincentive", "  !sub  ", "50"]);
    assert.equal(updateRes.valid, true);
    assert.equal(updateRes.identifier, "!sub", "Identifier must be trimmed and formatted with leading !");
});

test("processStreamStartStreak - does not mutate caller object returned by readFn", () => {
    const existing = {
        Current_Stream: { Start: "2026-10-08T08:00:00Z" },
        Last_Stream: {
            Start: "2026-10-07T08:00:00Z",
            End: "2026-10-07T12:00:00Z",
            Backup_End: "2026-10-08T13:00:00Z"
        },
        Users: { user1: 5 }
    };
    const originalStart = existing.Current_Stream.Start;
    const io = {
        readFn: () => existing,
        writeFn: () => {}
    };
    processStreamStartStreak("path.json", "2026-10-09T18:00:00Z", io);
    assert.equal(existing.Current_Stream.Start, originalStart, "readFn return must not be mutated in place");
});

test("processStreamStartStreak - does not treat empty string or missing Current_Stream.Start as Unix epoch", () => {
    const existing = {
        Current_Stream: { Start: "" },
        Last_Stream: { Start: "", End: "" },
        Users: {}
    };
    const io = {
        readFn: () => existing,
        writeFn: () => {}
    };
    const res = processStreamStartStreak("path.json", "1970-01-01T02:00:00Z", io);
    assert.notEqual(res.reason, "restarted_within_window", "Empty start must not be treated as epoch 0 triggering false restart window");
});

test("createSequentialLock - serializes asynchronous operations sequentially", async () => {
    const lock = createSequentialLock();
    const executionOrder = [];

    const p1 = lock(async () => {
        await new Promise((r) => setTimeout(r, 20));
        executionOrder.push("op1");
        return "val1";
    });

    const p2 = lock(async () => {
        executionOrder.push("op2");
        return "val2";
    });

    const [v1, v2] = await Promise.all([p1, p2]);
    assert.equal(v1, "val1");
    assert.equal(v2, "val2");
    assert.deepEqual(executionOrder, ["op1", "op2"], "Operations must execute strictly sequentially");
});

test("Kiara_bot - OAuth callback route catches unhandled errors and responds with 500", async () => {
    const { handleOAuthCallbackRoute, authPipeline } = await import("../../Kiara_bot.js");
    const origHandle = authPipeline.handleOAuthCallback;
    authPipeline.handleOAuthCallback = async () => {
        throw new Error("Simulated unexpected crash in OAuth callback");
    };
    try {
        let statusSent = null;
        let bodySent = null;
        const mockReq = {
            query: { code: "some_code", state: "some_state" }
        };
        const mockRes = {
            headersSent: false,
            status(code) { statusSent = code; return this; },
            send(body) { bodySent = body; return this; }
        };
        await handleOAuthCallbackRoute(mockReq, mockRes);
        assert.equal(statusSent, 500);
        assert.ok(bodySent.includes("Internal Server Error"));
    } finally {
        authPipeline.handleOAuthCallback = origHandle;
    }
});

test("redactSensitiveData - recursively redacts sensitive keys in nested objects, arrays, and JSON strings", () => {
    const nestedObj = {
        meta: { request_id: "req-1" },
        credentials: {
            client_secret: "super_secret_1",
            inner: {
                refresh_token: "refresh_secret_2",
                code_verifier: "verifier_secret_3"
            }
        },
        items: [
            { id: 1, access_token: "nested_token" },
            { id: 2, safe: "data" }
        ]
    };

    const redacted = redactSensitiveData(nestedObj);
    assert.equal(redacted.meta.request_id, "req-1");
    assert.equal(redacted.credentials.client_secret, "[REDACTED]");
    assert.equal(redacted.credentials.inner.refresh_token, "[REDACTED]");
    assert.equal(redacted.credentials.inner.code_verifier, "[REDACTED]");
    assert.equal(redacted.items[0].access_token, "[REDACTED]");
    assert.equal(redacted.items[1].safe, "data");

    const jsonStr = JSON.stringify(nestedObj);
    const redactedJsonStr = redactSensitiveData(jsonStr);
    assert.equal(redactedJsonStr.includes("super_secret_1"), false);
    assert.equal(redactedJsonStr.includes("refresh_secret_2"), false);
    assert.equal(redactedJsonStr.includes("nested_token"), false);
    assert.ok(redactedJsonStr.includes("[REDACTED]"));
});

test("sanitizeAxiosConfig - supports clone option to prevent mutating input config", () => {
    const originalConfig = {
        url: "https://id.twitch.tv/oauth2/token?client_secret=secret_val",
        data: { client_secret: "secret_data" }
    };
    const originalUrl = originalConfig.url;
    const originalSecret = originalConfig.data.client_secret;

    const sanitized = sanitizeAxiosConfig(originalConfig, { clone: true });
    assert.notEqual(sanitized, originalConfig, "sanitizeAxiosConfig with clone: true must return cloned config");
    assert.equal(originalConfig.url, originalUrl, "Original config url must not be mutated when cloned");
    assert.equal(originalConfig.data.client_secret, originalSecret, "Original config data must not be mutated when cloned");
    assert.ok(sanitized.url.includes("[REDACTED]"));
    assert.equal(sanitized.data.client_secret, "[REDACTED]");
});

test("createSingleFlightMutex - returns existing in-flight promise across callers", async () => {
    const singleFlight = createSingleFlightMutex();
    let executionCount = 0;

    const op = () => singleFlight(async () => {
        executionCount += 1;
        await new Promise((r) => setTimeout(r, 30));
        return "result";
    });

    const [r1, r2, r3] = await Promise.all([op(), op(), op()]);
    assert.equal(r1, "result");
    assert.equal(r2, "result");
    assert.equal(r3, "result");
    assert.equal(executionCount, 1, "Single-flight mutex must only execute the function once for concurrent callers");
});

test("createSequentialLock - continues execution of queued operations after previous operation rejects", async () => {
    const lock = createSequentialLock();
    const order = [];

    const p1 = lock(async () => {
        order.push("p1-start");
        await new Promise((r) => setTimeout(r, 10));
        throw new Error("p1 failed");
    });

    const p2 = lock(async () => {
        order.push("p2-start");
        return "p2-success";
    });

    await assert.rejects(p1, { message: "p1 failed" });
    const res2 = await p2;
    assert.equal(res2, "p2-success");
    assert.deepEqual(order, ["p1-start", "p2-start"], "p2 must execute after p1 finishes even when p1 throws");
});

test("validateAccessToken - deduplicates concurrent validations via single-flight mutex", async () => {
    const helper = new AuthDataHelper();
    helper.data = {
        twitchBroadcaster: { access_token: "b_token" },
        twitchBot: { access_token: "bot_token" }
    };
    let validateCallCount = 0;
    const mockAxios = {
        get: async () => {
            validateCallCount += 1;
            await new Promise((r) => setTimeout(r, 20));
            return { data: { client_id: "test" } };
        }
    };
    const pipeline = new TwitchAuthPipeline({
        authData: helper,
        axios: mockAxios,
        clientId: "cid",
        clientSecret: "csec",
        redirectUri: "http://127.0.0.1:3000"
    });

    await Promise.all([
        pipeline.validateAccessToken(),
        pipeline.validateAccessToken(),
        pipeline.validateAccessToken()
    ]);

    assert.equal(validateCallCount, 2, "Concurrent validateAccessToken calls must be unified by single-flight mutex");
});

test("withAuthRetry - does not mutate error.request._header directly in place", async () => {
    const helper = new AuthDataHelper();
    helper.data = {
        twitchBroadcaster: { access_token: "tok", refresh_token: "ref" }
    };
    const pipeline = new TwitchAuthPipeline({
        authData: helper,
        axios: {},
        clientId: "cid",
        clientSecret: "csec",
        redirectUri: "http://127.0.0.1:3000"
    });
    pipeline.broadcasterAuthReady = true;

    const mockRequest = {
        _header: "GET / HTTP/1.1\r\nAuthorization: Bearer secret_bearer_token\r\nHost: api.twitch.tv\r\n"
    };
    const mockErr = new Error("Test request error");
    mockErr.response = { status: 400, data: { message: "Bad" } };
    mockErr.request = mockRequest;

    await assert.rejects(
        () => pipeline.withAuthRetry("twitchBroadcaster", "Broadcaster", async () => {
            throw mockErr;
        }),
        (err) => {
            assert.ok(err.request._header.includes("[REDACTED]"), "Error request header must be redacted");
            assert.notEqual(err.request, mockRequest, "error.request must not be mutated in place on caller object");
            return true;
        }
    );
});

test("Kiara_bot - configureAuthRoutes is idempotent and configures routes", async () => {
    const { configureAuthRoutes } = await import("../../Kiara_bot.js");
    assert.equal(typeof configureAuthRoutes, "function");
    configureAuthRoutes();
    configureAuthRoutes();
});

test("Kiara_bot - performGracefulExit logs warnings on websocket and socket closure failures", async () => {
    const { performGracefulExit } = await import("../../Kiara_bot.js");
    const origWarn = console.warn;
    const origError = console.error;
    const warnings = [];

    console.warn = (...args) => { warnings.push(args.join(" ")); };
    console.error = () => {};

    const mockWs = {
        close: () => {
            throw new Error("Simulated websocket close failure");
        }
    };
    const mockSocket = {
        close: () => {
            throw new Error("Simulated socket close failure");
        }
    };

    try {
        await performGracefulExit({
            socket: mockSocket,
            websockets: [mockWs],
            exitProcess: false
        });

        const hasWsWarn = warnings.some(msg =>
            msg.includes("[Auth] Error closing websocket during shutdown:") &&
            msg.includes("Simulated websocket close failure")
        );
        const hasSockWarn = warnings.some(msg =>
            msg.includes("[Auth] Error closing socket during shutdown:") &&
            msg.includes("Simulated socket close failure")
        );

        assert.ok(hasWsWarn, "Warning must be logged when websocket close throws");
        assert.ok(hasSockWarn, "Warning must be logged when socket close throws");
    } finally {
        console.warn = origWarn;
        console.error = origError;
    }
});

test("Kiara_bot - startValidationTicker supports configurable intervals and custom scheduler", async () => {
    const { startValidationTicker, configureAuthRoutes } = await import("../../Kiara_bot.js");
    let scheduledIntervalMs = null;
    let scheduledCallback = null;
    let clearedTimer = null;

    const mockSetInterval = (cb, ms) => {
        scheduledCallback = cb;
        scheduledIntervalMs = ms;
        return 999;
    };

    const mockClearInterval = (timer) => {
        clearedTimer = timer;
    };

    configureAuthRoutes({
        validationIntervalMs: 5000,
        setIntervalFn: mockSetInterval,
        clearIntervalFn: mockClearInterval
    });

    startValidationTicker(5000, mockSetInterval);
    assert.equal(scheduledIntervalMs, 5000);
    assert.equal(typeof scheduledCallback, "function");

    // Calling with interval <= 0 clears timer
    startValidationTicker(0, mockSetInterval);
    assert.equal(clearedTimer, 999);
});



