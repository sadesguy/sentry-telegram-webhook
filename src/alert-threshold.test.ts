import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PersistentAlertThresholdStore, resolveErrorAlertThresholdConfig } from "./alert-threshold.js";

test("resolveErrorAlertThresholdConfig disables threshold when count or window is missing", () => {
    assert.deepEqual(resolveErrorAlertThresholdConfig({}), { enabled: false });
    assert.deepEqual(
        resolveErrorAlertThresholdConfig({
            ERROR_ALERT_THRESHOLD_COUNT: "5",
        }),
        { enabled: false },
    );
    assert.deepEqual(
        resolveErrorAlertThresholdConfig({
            ERROR_ALERT_THRESHOLD_COUNT: "0",
            ERROR_ALERT_THRESHOLD_WINDOW_MINUTES: "10",
        }),
        { enabled: false },
    );
    assert.deepEqual(
        resolveErrorAlertThresholdConfig({
            ERROR_ALERT_THRESHOLD_COUNT: "0.5",
            ERROR_ALERT_THRESHOLD_WINDOW_MINUTES: "10",
        }),
        { enabled: false },
    );
});

test("resolveErrorAlertThresholdConfig returns enabled config with default state file", () => {
    assert.deepEqual(
        resolveErrorAlertThresholdConfig({
            ERROR_ALERT_THRESHOLD_COUNT: "5",
            ERROR_ALERT_THRESHOLD_WINDOW_MINUTES: "10",
        }),
        {
            enabled: true,
            thresholdCount: 5,
            windowMs: 10 * 60 * 1000,
            stateFile: "./data/alert-state.json",
        },
    );
});

test("recordOccurrence suppresses below threshold and alerts at threshold", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "alert-threshold-"));
    try {
        const store = new PersistentAlertThresholdStore({
            enabled: true,
            thresholdCount: 3,
            windowMs: 60_000,
            stateFile: join(tempDir, "state.json"),
        });

        assert.deepEqual(await store.recordOccurrence("issue-1", 1_000), {
            enabled: true,
            shouldAlert: false,
            count: 1,
            thresholdCount: 3,
            windowMs: 60_000,
        });
        assert.equal((await store.recordOccurrence("issue-1", 2_000)).shouldAlert, false);
        assert.deepEqual(await store.recordOccurrence("issue-1", 3_000), {
            enabled: true,
            shouldAlert: true,
            count: 3,
            thresholdCount: 3,
            windowMs: 60_000,
        });
    } finally {
        await rm(tempDir, { recursive: true, force: true });
    }
});

test("recordOccurrence prunes timestamps outside the rolling window", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "alert-threshold-"));
    try {
        const store = new PersistentAlertThresholdStore({
            enabled: true,
            thresholdCount: 2,
            windowMs: 10_000,
            stateFile: join(tempDir, "state.json"),
        });

        assert.equal((await store.recordOccurrence("issue-1", 1_000)).shouldAlert, false);
        assert.deepEqual(await store.recordOccurrence("issue-1", 12_000), {
            enabled: true,
            shouldAlert: false,
            count: 1,
            thresholdCount: 2,
            windowMs: 10_000,
        });
    } finally {
        await rm(tempDir, { recursive: true, force: true });
    }
});

test("recordOccurrence persists state and reloads it in a new store", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "alert-threshold-"));
    try {
        const stateFile = join(tempDir, "nested", "state.json");
        const config = {
            enabled: true as const,
            thresholdCount: 2,
            windowMs: 60_000,
            stateFile,
        };

        const firstStore = new PersistentAlertThresholdStore(config);
        assert.equal((await firstStore.recordOccurrence("issue-1", 1_000)).shouldAlert, false);

        const persisted = JSON.parse(await readFile(stateFile, "utf8"));
        assert.deepEqual(persisted.entries["issue-1"], { timestamps: [1_000] });

        const secondStore = new PersistentAlertThresholdStore(config);
        assert.deepEqual(await secondStore.recordOccurrence("issue-1", 2_000), {
            enabled: true,
            shouldAlert: true,
            count: 2,
            thresholdCount: 2,
            windowMs: 60_000,
        });
    } finally {
        await rm(tempDir, { recursive: true, force: true });
    }
});
