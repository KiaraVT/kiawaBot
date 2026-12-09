import crypto from "node:crypto";
import fs from "node:fs";
import jsonfile from "jsonfile";

const DEFAULT_RENAME_RETRIES = 3;
const RETRY_BACKOFF_MS = [100, 1100, 2100];
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));

function waitForDelay(delayMs) {
    Atomics.wait(sleepBuffer, 0, 0, delayMs);
}

function createFileSuffix() {
    return `${Date.now()}.${crypto.randomBytes(4).toString("hex")}`;
}

function removeTemporaryFile(temporaryPath, unlinkSync, logger, errorLabel) {
    try {
        unlinkSync(temporaryPath);
    } catch (cleanupError) {
        if (cleanupError.code !== "ENOENT") {
            logger.warn(`${errorLabel} Failed to clean up temp file:`, cleanupError.message);
        }
    }
}

/**
 * Write JSON to a temporary file and replace the target atomically.
 *
 * @param {string} filePath
 * @param {unknown} data
 * @param {object} options
 * @param {object} dependencies
 * @returns {void}
 */
export function writeJsonFileAtomicSync(filePath, data, options = {}, dependencies = {}) {
    const writeFileSync = dependencies.writeFileSync || jsonfile.writeFileSync;
    const renameSync = dependencies.renameSync || fs.renameSync;
    const unlinkSync = dependencies.unlinkSync || fs.unlinkSync;
    const logger = dependencies.logger || console;
    const errorLabel = dependencies.errorLabel || "[FileUtils]";
    const retries = dependencies.retries ?? DEFAULT_RENAME_RETRIES;
    const sleepSync = dependencies.sleepSync || waitForDelay;

    let lastError;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
        const temporaryPath = `${filePath}.tmp.${createFileSuffix()}`;
        try {
            writeFileSync(temporaryPath, data, options);
            renameSync(temporaryPath, filePath);
            return;
        } catch (error) {
            lastError = error;
            removeTemporaryFile(temporaryPath, unlinkSync, logger, errorLabel);
            if (attempt < retries) {
                logger.warn(`${errorLabel} Error writing file ${filePath}, retrying`);
                const delayMs = RETRY_BACKOFF_MS[attempt] ?? RETRY_BACKOFF_MS.at(-1);
                sleepSync(delayMs);
            }
        }
    }

    throw lastError;
}

/**
 * Replace a file while preserving the original as a corrupted-file backup.
 *
 * @param {string} filePath
 * @param {unknown} data
 * @param {object} options
 * @param {object} dependencies
 * @returns {{corruptedPath: string | null}}
 */
export function replaceJsonFileWithQuarantine(filePath, data, options = {}, dependencies = {}) {
    const writeFileSync = dependencies.writeFileSync || jsonfile.writeFileSync;
    const renameSync = dependencies.renameSync || fs.renameSync;
    const unlinkSync = dependencies.unlinkSync || fs.unlinkSync;
    const existsSync = dependencies.existsSync || fs.existsSync;
    const logger = dependencies.logger || console;
    const errorLabel = dependencies.errorLabel || "[FileUtils]";
    const temporaryPath = `${filePath}.tmp.${createFileSuffix()}`;
    const corruptedPath = `${filePath}.corrupted.${createFileSuffix()}`;

    try {
        writeFileSync(temporaryPath, data, options);
        if (existsSync(filePath)) {
            renameSync(filePath, corruptedPath);
        }

        try {
            renameSync(temporaryPath, filePath);
        } catch (replaceError) {
            if (existsSync(corruptedPath)) {
                try {
                    renameSync(corruptedPath, filePath);
                } catch (restoreError) {
                    throw new AggregateError(
                        [replaceError, restoreError],
                        `Failed to replace ${filePath} and restore ${corruptedPath}`
                    );
                }
            }
            throw replaceError;
        }

        return { corruptedPath: existsSync(corruptedPath) ? corruptedPath : null };
    } catch (error) {
        removeTemporaryFile(temporaryPath, unlinkSync, logger, errorLabel);
        throw error;
    }
}
