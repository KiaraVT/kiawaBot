import fs from "node:fs";
import jsonfile from "jsonfile";
import {
    replaceJsonFileWithQuarantine,
    writeJsonFileAtomicSync
} from "./fileUtils.js";

const COMMANDS_ALLOWED_IN_EVENT_MODE = new Set([
    "!eventon",
    "!eventoff",
    "!addcommand",
    "!editcommand",
    "!addquote",
    "!editquote",
    "!removequote",
    "!quote",
    "!timezone",
    "!settimezone",
    "!so",
    "!addincentive",
    "!updateincentive"
]);

/**
 * Parse a chat message into a normalized command and argument list.
 *
 * @param {unknown} message
 * @returns {{command: string | undefined, args: string[]}}
 */
export function parseChatCommand(message) {
    if (typeof message !== "string") {
        return { command: undefined, args: [] };
    }

    const trimmedMessage = message.trim();
    if (!trimmedMessage) {
        return { command: undefined, args: [] };
    }

    const args = trimmedMessage.split(/\s+/);
    const command = args[0].toLowerCase();
    if (!command.startsWith("!") || command.length < 2) {
        return { command: undefined, args: [] };
    }

    args[0] = command;
    return { command, args };
}

/**
 * Determine whether a command can run while event mode is enabled.
 *
 * @param {string | undefined} command
 * @param {boolean} eventModeEnabled
 * @returns {boolean}
 */
export function shouldProcessChatCommand(command, eventModeEnabled) {
    if (!eventModeEnabled || !command) {
        return true;
    }

    return COMMANDS_ALLOWED_IN_EVENT_MODE.has(command);
}

/**
 * Determine whether the verified broadcaster badge grants event-mode control.
 *
 * @param {boolean} isBroadcaster
 * @returns {boolean}
 */
export function canManageEventMode(isBroadcaster) {
    return isBroadcaster === true;
}

/**
 * Persist and expose the event-mode state.
 */
export class EventModeState {
    /**
     * @param {string} filePath
     * @param {{readFileSync?: Function, writeFileSync?: Function, replaceFile?: Function, logger?: Console}} dependencies
     */
    constructor(filePath, dependencies = {}) {
        this.filePath = filePath;
        this.readFileSync = dependencies.readFileSync || jsonfile.readFileSync;
        this.writeFileSync = dependencies.writeFileSync || writeJsonFileAtomicSync;
        this.replaceFile = dependencies.replaceFile || replaceJsonFileWithQuarantine;
        this.logger = dependencies.logger || console;
        this.enabled = false;
    }

    /**
     * Load the persisted state.
     *
     * @returns {boolean}
     */
    load() {
        if (!fs.existsSync(this.filePath)) {
            this.enabled = false;
            return this.enabled;
        }

        try {
            const state = this.readFileSync(this.filePath);
            if (!state || typeof state !== "object" || typeof state.enabled !== "boolean") {
                throw new TypeError("Event mode state must contain a boolean enabled property");
            }

            this.enabled = state.enabled;
            return this.enabled;
        } catch (error) {
            this.logger.warn("[EventMode] Could not load persisted state. Disabling event mode.", error);
            this.enabled = false;
            try {
                this.replaceFile(this.filePath, { enabled: false }, { spaces: 2, EOL: "\n" });
            } catch (writeError) {
                this.logger.error("[EventMode] Could not restore the disabled state file:", writeError);
            }
            return this.enabled;
        }
    }

    /**
     * Persist a state change before updating the in-memory value.
     *
     * @param {boolean} enabled
     * @returns {boolean}
     */
    setEnabled(enabled) {
        if (typeof enabled !== "boolean") {
            throw new TypeError("Event mode state must be a boolean");
        }

        this.writeFileSync(this.filePath, { enabled }, { spaces: 2, EOL: "\n" });
        this.enabled = enabled;
        return this.enabled;
    }

    /**
     * Restore the in-memory state after a failed persistence attempt.
     *
     * @param {boolean} enabled
     * @returns {boolean}
     */
    restoreEnabled(enabled) {
        if (typeof enabled !== "boolean") {
            throw new TypeError("Event mode state must be a boolean");
        }
        this.enabled = enabled;
        return this.enabled;
    }

    /**
     * @returns {boolean}
     */
    isEnabled() {
        return this.enabled;
    }
}
