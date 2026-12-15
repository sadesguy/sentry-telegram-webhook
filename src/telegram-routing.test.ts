import assert from "node:assert/strict";
import { IncomingMessage, Server, ServerResponse } from "node:http";
import { Socket } from "node:net";
import test from "node:test";
import { FixedWindowUpdateAccumulator } from "./telegram-update-scheduler.js";

test("webhook topics, labels and grouping use the same environment", async (t) => {
    // Capture the request handler and scheduled messages without opening any sockets.
    const listen = t.mock.method(Server.prototype, "listen", () => undefined);
    const schedule = t.mock.method(FixedWindowUpdateAccumulator.prototype, "schedule", () => undefined);
    Object.assign(process.env, {
        LOG_LEVEL: "silent",
        SELF_SENTRY_DSN: "",
        SENTRY_INTEGRATION_TOKEN: "",
        SHOULD_VALIDATE_SIGNATURE: "false",
        ERROR_ALERT_THRESHOLD_COUNT: "0",
        TELEGRAM_BOT_TOKEN: "",
        TELEGRAM_TOPIC_ID: "99",
        TELEGRAM_TOPICS_BY_ENV: "{}",
    });

    async function post(data: object, resource = "event_alert") {
        const server = listen.mock.calls.at(-1)?.this as Server;
        const [handler] = server.listeners("request");
        const request = new IncomingMessage(new Socket());
        request.method = "POST";
        request.url = "/sentry/webhook";
        request.headers.host = "localhost";
        request.rawHeaders = ["Content-Type", "application/json", "Sentry-Hook-Resource", resource];
        request.push(Buffer.from(JSON.stringify({ action: "triggered", data })));
        request.push(null);
        const response = new ServerResponse(request);
        const before = schedule.mock.callCount();
        await handler(request, response);
        assert.equal(response.statusCode, 200);
        assert.equal(schedule.mock.callCount(), before + 1);
        return schedule.mock.calls[before].arguments[1] as { entryKey: string; topicId: number; bodyMessage: string };
    }

    const production = { event: { issue_id: "15", environment: "production" } };
    const missing = { event: { issue_id: "15" } };
    await import("./main.js");
    const legacy = await post(production);
    assert.equal(legacy.topicId, 99);
    assert.equal((await post(missing)).entryKey, legacy.entryKey);

    process.env.TELEGRAM_TOPICS_BY_ENV = '{"production":87,"staging":42}';
    await import(new URL("./main.js?mapped", import.meta.url).href);
    const fallback = await post(missing);
    assert.equal(fallback.topicId, 99);
    assert.notEqual(fallback.entryKey, legacy.entryKey, "missing environment must not reuse old threshold counts");

    const prod = await post(production);
    const staging = await post({
        event: { issue_id: "15", environment: "staging", tags: [["environment", "production"]] },
    });
    assert.equal(prod.topicId, 87);
    assert.equal(staging.topicId, 42);
    assert.notEqual(prod.entryKey, staging.entryKey);
    assert.match(prod.bodyMessage, /Environment:<\/b> production/);
    assert.match(staging.bodyMessage, /Environment:<\/b> staging/);

    const error = await post(
        { error: { tags: { environment: "production" }, issue: { environment: "staging" } } },
        "error",
    );
    assert.equal(error.topicId, 87);
    assert.match(error.bodyMessage, /Environment: production/);
});
