import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
    replaceJsonFileWithQuarantine,
    writeJsonFileAtomicSync
} from "../../fileUtils.js";

test("writeJsonFileAtomicSync writes JSON without leaving temporary files", () => {
    const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "atomic-json-write-"));
    const targetPath = path.join(tempDirectory, "state.json");
    try {
        writeJsonFileAtomicSync(targetPath, { enabled: true }, { spaces: 2 });

        assert.deepEqual(JSON.parse(fs.readFileSync(targetPath, "utf8")), { enabled: true });
        assert.deepEqual(fs.readdirSync(tempDirectory), ["state.json"]);
    } finally {
        fs.rmSync(tempDirectory, { recursive: true, force: true });
    }
});

test("writeJsonFileAtomicSync retries a transient rename failure with backoff", () => {
    const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "atomic-json-retry-"));
    const targetPath = path.join(tempDirectory, "state.json");
    const delays = [];
    let renameAttempts = 0;
    try {
        writeJsonFileAtomicSync(
            targetPath,
            { enabled: true },
            { spaces: 2 },
            {
                renameSync(sourcePath, destinationPath) {
                    renameAttempts += 1;
                    if (renameAttempts === 1) {
                        throw new Error("transient rename failure");
                    }
                    fs.renameSync(sourcePath, destinationPath);
                },
                sleepSync(delayMs) {
                    delays.push(delayMs);
                },
                logger: { warn() {} }
            }
        );

        assert.equal(renameAttempts, 2);
        assert.deepEqual(delays, [100]);
        assert.deepEqual(JSON.parse(fs.readFileSync(targetPath, "utf8")), { enabled: true });
    } finally {
        fs.rmSync(tempDirectory, { recursive: true, force: true });
    }
});

test("writeJsonFileAtomicSync exhausts retries with bounded backoff and cleans temporary files", () => {
    const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "atomic-json-exhaust-"));
    const targetPath = path.join(tempDirectory, "state.json");
    const delays = [];
    let renameAttempts = 0;
    try {
        assert.throws(() => {
            writeJsonFileAtomicSync(
                targetPath,
                { enabled: true },
                { spaces: 2 },
                {
                    renameSync() {
                        renameAttempts += 1;
                        throw new Error("persistent rename failure");
                    },
                    sleepSync(delayMs) {
                        delays.push(delayMs);
                    },
                    logger: { warn() {} }
                }
            );
        }, /persistent rename failure/);

        assert.equal(renameAttempts, 4);
        assert.deepEqual(delays, [100, 1100, 2100]);
        assert.deepEqual(fs.readdirSync(tempDirectory), []);
    } finally {
        fs.rmSync(tempDirectory, { recursive: true, force: true });
    }
});

test("writeJsonFileAtomicSync leaves the original untouched after a write failure", () => {
    const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "atomic-json-write-failure-"));
    const targetPath = path.join(tempDirectory, "state.json");
    const delays = [];
    try {
        fs.writeFileSync(targetPath, "original", "utf8");

        assert.throws(() => {
            writeJsonFileAtomicSync(
                targetPath,
                { enabled: true },
                { spaces: 2 },
                {
                    writeFileSync() {
                        throw new Error("write failure");
                    },
                    sleepSync(delayMs) {
                        delays.push(delayMs);
                    },
                    logger: { warn() {} }
                }
            );
        }, /write failure/);

        assert.equal(fs.readFileSync(targetPath, "utf8"), "original");
        assert.deepEqual(delays, [100, 1100, 2100]);
        assert.deepEqual(fs.readdirSync(tempDirectory), ["state.json"]);
    } finally {
        fs.rmSync(tempDirectory, { recursive: true, force: true });
    }
});

test("replaceJsonFileWithQuarantine restores the original after replacement failure", () => {
    const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "atomic-json-restore-"));
    const targetPath = path.join(tempDirectory, "state.json");
    let renameAttempts = 0;
    try {
        fs.writeFileSync(targetPath, "original", "utf8");

        assert.throws(() => {
            replaceJsonFileWithQuarantine(
                targetPath,
                { enabled: false },
                { spaces: 2 },
                {
                    renameSync(sourcePath, destinationPath) {
                        renameAttempts += 1;
                        if (renameAttempts === 2) {
                            throw new Error("replacement rename failure");
                        }
                        fs.renameSync(sourcePath, destinationPath);
                    },
                    logger: { warn() {} }
                }
            );
        }, /replacement rename failure/);

        assert.equal(fs.readFileSync(targetPath, "utf8"), "original");
        assert.equal(fs.readdirSync(tempDirectory).some((name) => name.includes(".tmp.")), false);
    } finally {
        fs.rmSync(tempDirectory, { recursive: true, force: true });
    }
});

test("replaceJsonFileWithQuarantine preserves the backup when restoration also fails", () => {
    const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "atomic-json-restore-failure-"));
    const targetPath = path.join(tempDirectory, "state.json");
    let renameAttempts = 0;
    try {
        fs.writeFileSync(targetPath, "original", "utf8");

        let thrownError;
        try {
            replaceJsonFileWithQuarantine(
                targetPath,
                { enabled: false },
                { spaces: 2 },
                {
                    renameSync(sourcePath, destinationPath) {
                        renameAttempts += 1;
                        if (renameAttempts === 2) {
                            throw new Error("replacement rename failure");
                        }
                        if (renameAttempts === 3) {
                            throw new Error("restore rename failure");
                        }
                        fs.renameSync(sourcePath, destinationPath);
                    },
                    logger: { warn() {} }
                }
            );
        } catch (error) {
            thrownError = error;
        }

        assert.ok(thrownError instanceof AggregateError);
        assert.equal(thrownError.errors[0].message, "replacement rename failure");
        assert.equal(thrownError.errors[1].message, "restore rename failure");
        assert.equal(fs.existsSync(targetPath), false);
        const backupName = fs.readdirSync(tempDirectory).find((name) => name.includes(".corrupted."));
        assert.equal(fs.readFileSync(path.join(tempDirectory, backupName), "utf8"), "original");
    } finally {
        fs.rmSync(tempDirectory, { recursive: true, force: true });
    }
});

test("writeJsonFileAtomicSync rethrows the original error when cleanup also fails", () => {
    const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "atomic-json-cleanup-failure-"));
    const targetPath = path.join(tempDirectory, "state.json");
    const delays = [];
    try {
        assert.throws(() => {
            writeJsonFileAtomicSync(
                targetPath,
                { enabled: true },
                { spaces: 2 },
                {
                    renameSync() {
                        throw new Error("original rename failure");
                    },
                    unlinkSync() {
                        throw new Error("cleanup failure");
                    },
                    sleepSync(delayMs) {
                        delays.push(delayMs);
                    },
                    logger: { warn() {} }
                }
            );
        }, /original rename failure/);

        assert.deepEqual(delays, [100, 1100, 2100]);
    } finally {
        fs.rmSync(tempDirectory, { recursive: true, force: true });
    }
});

test("replaceJsonFileWithQuarantine preserves the original file", () => {
    const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "atomic-json-quarantine-"));
    const targetPath = path.join(tempDirectory, "state.json");
    try {
        fs.writeFileSync(targetPath, "{invalid", "utf8");

        const result = replaceJsonFileWithQuarantine(targetPath, { enabled: false }, { spaces: 2 });

        assert.match(path.basename(result.corruptedPath), /^state\.json\.corrupted\.\d+\.[a-f0-9]{8}$/);
        assert.equal(fs.readFileSync(result.corruptedPath, "utf8"), "{invalid");
        assert.deepEqual(JSON.parse(fs.readFileSync(targetPath, "utf8")), { enabled: false });
        assert.equal(fs.readdirSync(tempDirectory).some((name) => name.includes(".tmp.")), false);
    } finally {
        fs.rmSync(tempDirectory, { recursive: true, force: true });
    }
});
