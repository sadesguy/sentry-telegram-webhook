export type TelegramUpdateTimerConfig = {
    updateDebounceMs: number;
    minRequestIntervalMs: number;
};

export type TimerScheduler = {
    now(): number;
    setTimeout(callback: () => void, delayMs: number): unknown;
    clearTimeout(timerId: unknown): void;
};

export type AsyncClock = {
    now(): number;
    sleep(delayMs: number): Promise<void>;
};

function parseNonNegativeInteger(value: string | undefined): number {
    if (value === undefined || value.trim() === "") {
        return 0;
    }

    const parsed = Number(value);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
}

const realTimerScheduler: TimerScheduler = {
    now: () => Date.now(),
    setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
    clearTimeout: (timerId) => clearTimeout(timerId as ReturnType<typeof setTimeout>),
};

const realAsyncClock: AsyncClock = {
    now: () => Date.now(),
    sleep: async (delayMs) => {
        await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    },
};

export function resolveTelegramUpdateTimerConfig(env: Record<string, string | undefined>): TelegramUpdateTimerConfig {
    return {
        updateDebounceMs: parseNonNegativeInteger(env.TELEGRAM_UPDATE_DEBOUNCE_MS),
        minRequestIntervalMs: parseNonNegativeInteger(env.TELEGRAM_MIN_REQUEST_INTERVAL_MS),
    };
}

export class FixedWindowUpdateAccumulator<T> {
    private readonly pendingByKey = new Map<string, { timerId: unknown; value: T }>();

    constructor(
        private readonly options: {
            windowMs: number;
            onFlush: (value: T, key: string) => Promise<void> | void;
            scheduler?: TimerScheduler;
            onError?: (error: unknown, key: string) => void;
        },
    ) {}

    schedule(key: string, value: T): void {
        const existingEntry = this.pendingByKey.get(key);
        if (existingEntry !== undefined) {
            existingEntry.value = value;
            return;
        }

        if (this.options.windowMs <= 0) {
            void Promise.resolve(this.options.onFlush(value, key)).catch((error: unknown) => {
                this.options.onError?.(error, key);
            });
            return;
        }

        const scheduler = this.options.scheduler ?? realTimerScheduler;
        const entry = {
            timerId: undefined as unknown,
            value,
        };
        entry.timerId = scheduler.setTimeout(() => {
            const latestEntry = this.pendingByKey.get(key);
            if (latestEntry === undefined) {
                return;
            }

            this.pendingByKey.delete(key);
            void Promise.resolve(this.options.onFlush(latestEntry.value, key)).catch((error: unknown) => {
                this.options.onError?.(error, key);
            });
        }, this.options.windowMs);

        this.pendingByKey.set(key, entry);
    }

    cancel(key: string): void {
        const existingEntry = this.pendingByKey.get(key);
        if (existingEntry === undefined) {
            return;
        }

        const scheduler = this.options.scheduler ?? realTimerScheduler;
        scheduler.clearTimeout(existingEntry.timerId);
        this.pendingByKey.delete(key);
    }
}

export class TelegramRequestLimiter {
    private nextAvailableAt = 0;
    private queue: Promise<void> = Promise.resolve();

    constructor(
        private readonly options: {
            minIntervalMs: number;
            clock?: AsyncClock;
        },
    ) {}

    async run<T>(operation: () => Promise<T> | T): Promise<T> {
        const previousOperation = this.queue;
        const nextOperation = previousOperation
            .catch(() => undefined)
            .then(async () => {
                const clock = this.options.clock ?? realAsyncClock;
                const delayMs = Math.max(0, this.nextAvailableAt - clock.now());
                if (delayMs > 0) {
                    await clock.sleep(delayMs);
                }

                this.nextAvailableAt = clock.now() + Math.max(0, this.options.minIntervalMs);
                return await operation();
            });

        this.queue = nextOperation.then(
            () => undefined,
            () => undefined,
        );

        return await nextOperation;
    }
}
