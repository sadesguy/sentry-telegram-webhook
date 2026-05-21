import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const DEFAULT_ALERT_STATE_FILE = "./data/alert-state.json";

export type ErrorAlertThresholdConfig =
    | {
          enabled: false;
      }
    | {
          enabled: true;
          thresholdCount: number;
          windowMs: number;
          stateFile: string;
      };

export type AlertThresholdDecision = {
    enabled: boolean;
    shouldAlert: boolean;
    count: number;
    thresholdCount?: number;
    windowMs?: number;
};

type AlertThresholdState = {
    entries: Record<string, { timestamps: number[] }>;
};

function parsePositiveNumber(value: string | undefined): number | undefined {
    if (value === undefined || value.trim() === "") {
        return undefined;
    }

    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function parsePositiveInteger(value: string | undefined): number | undefined {
    const parsed = parsePositiveNumber(value);
    return parsed !== undefined && Number.isInteger(parsed) ? parsed : undefined;
}

function isState(value: unknown): value is AlertThresholdState {
    if (typeof value !== "object" || value === null || !("entries" in value)) {
        return false;
    }

    const entries = (value as { entries: unknown }).entries;
    if (typeof entries !== "object" || entries === null || Array.isArray(entries)) {
        return false;
    }

    return Object.values(entries).every((entry) => {
        if (typeof entry !== "object" || entry === null || !("timestamps" in entry)) {
            return false;
        }

        const timestamps = (entry as { timestamps: unknown }).timestamps;
        return Array.isArray(timestamps) && timestamps.every((timestamp) => Number.isFinite(timestamp));
    });
}

export function resolveErrorAlertThresholdConfig(env: Record<string, string | undefined>): ErrorAlertThresholdConfig {
    const thresholdCount = parsePositiveInteger(env.ERROR_ALERT_THRESHOLD_COUNT);
    const windowMinutes = parsePositiveNumber(env.ERROR_ALERT_THRESHOLD_WINDOW_MINUTES);

    if (thresholdCount === undefined || windowMinutes === undefined) {
        return { enabled: false };
    }

    return {
        enabled: true,
        thresholdCount,
        windowMs: windowMinutes * 60 * 1000,
        stateFile: env.ALERT_STATE_FILE?.trim() || DEFAULT_ALERT_STATE_FILE,
    };
}

export class PersistentAlertThresholdStore {
    private loaded = false;
    private operationQueue: Promise<void> = Promise.resolve();
    private state: AlertThresholdState = { entries: {} };

    constructor(private readonly config: ErrorAlertThresholdConfig) {}

    async recordOccurrence(entryKey: string, now = Date.now()): Promise<AlertThresholdDecision> {
        const previousOperation = this.operationQueue;
        const nextOperation = previousOperation
            .catch(() => undefined)
            .then(() => this.recordOccurrenceLocked(entryKey, now));

        this.operationQueue = nextOperation.then(
            () => undefined,
            () => undefined,
        );

        return await nextOperation;
    }

    private async recordOccurrenceLocked(entryKey: string, now: number): Promise<AlertThresholdDecision> {
        if (!this.config.enabled) {
            return {
                enabled: false,
                shouldAlert: true,
                count: 0,
            };
        }

        await this.load();

        const existingEntry = this.state.entries[entryKey];
        const windowStart = now - this.config.windowMs;
        this.pruneExpiredEntries(windowStart);

        const timestamps = (existingEntry?.timestamps ?? []).filter((timestamp) => timestamp >= windowStart);
        timestamps.push(now);

        this.state.entries[entryKey] = { timestamps };
        await this.save();

        return {
            enabled: true,
            shouldAlert: timestamps.length >= this.config.thresholdCount,
            count: timestamps.length,
            thresholdCount: this.config.thresholdCount,
            windowMs: this.config.windowMs,
        };
    }

    private pruneExpiredEntries(windowStart: number): void {
        for (const [entryKey, entry] of Object.entries(this.state.entries)) {
            const timestamps = entry.timestamps.filter((timestamp) => timestamp >= windowStart);
            if (timestamps.length === 0) {
                delete this.state.entries[entryKey];
            } else {
                this.state.entries[entryKey] = { timestamps };
            }
        }
    }

    private async load(): Promise<void> {
        if (this.loaded || !this.config.enabled) {
            return;
        }

        try {
            const rawState = await readFile(this.config.stateFile, "utf8");
            const parsedState: unknown = JSON.parse(rawState);
            if (isState(parsedState)) {
                this.state = parsedState;
            }
        } catch {
            this.state = { entries: {} };
        }

        this.loaded = true;
    }

    private async save(): Promise<void> {
        if (!this.config.enabled) {
            return;
        }

        await mkdir(dirname(this.config.stateFile), { recursive: true });
        const temporaryStateFile = `${this.config.stateFile}.tmp`;
        await writeFile(temporaryStateFile, `${JSON.stringify(this.state, null, 2)}\n`, "utf8");
        await rename(temporaryStateFile, this.config.stateFile);
    }
}
