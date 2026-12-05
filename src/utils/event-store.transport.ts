import winston from "winston";
import type TransportStream from "winston-transport";

/** winston's own Transport base class (winston-transport, which winston ships with) */
const Transport = (winston as unknown as { Transport: typeof TransportStream }).Transport;
import { redactForLog } from "./redact.utils";

/**
 * Keeps the backend's warnings and errors in the database (app_events, 90
 * days), so they survive restarts and deploys and can be searched under
 * Technical → Events. The console log is still written as before.
 *
 * Writes are batched and never wait the request. A failure to store is
 * printed once in a while, never logged back through the logger (no loops).
 * Ordinary refusals of a user's own request (a wrong password, a 404) are
 * left out; provider failures, 5xx and anything marked HIGH or CRITICAL stay.
 */

const MAX_CONTEXT_CHARS = 8_000;
const FLUSH_EVERY_MS = 2_000;
const MAX_BUFFER = 500;
/** More identity and card fields kept out, on top of the log redaction */
const ALSO_SENSITIVE = /idnumber|id_number|additionalidnumber|cardnumber|card_number|^pan$|dob|dateofbirth|accountpassword/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PROVIDERS: Array<[RegExp, string]> = [
    [/yellow ?card|\byc\b|ycError/i, "yellowcard"],
    [/fincra/i, "fincra"],
    [/ogateway/i, "ogateway"],
    [/spotflow/i, "spotflow"],
    [/paystack/i, "paystack"],
    [/zepto|smtp|mail/i, "email"],
];

type Row = {
    level: "warn" | "error";
    message: string;
    provider: string | null;
    transactionId: string | null;
    reference: string | null;
    context: Record<string, unknown> | null;
    createdAt: Date;
};

const scrub = (value: unknown, depth = 0): unknown => {
    if (value === null || typeof value !== "object") return value;
    if (depth > 6) return "[nested]";
    if (Array.isArray(value)) return value.slice(0, 50).map((v) => scrub(v, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
        out[key] = ALSO_SENSITIVE.test(key) && v !== undefined && v !== null && v !== "" ? "[redacted]" : scrub(v, depth + 1);
    }
    return out;
};

/** Whether a log line is worth keeping (see the file comment) */
export const keepEvent = (level: string, message: string, meta: Record<string, unknown>): boolean => {
    if (level !== "warn" && level !== "error") return false;
    if (message === "Route not found") return false;
    // errorResponseMessage logs every error it builds: a user's own 4xx is noise, unless marked serious
    const client = /^Error 4\d\d:/.exec(message);
    if (client) return meta.severity === "HIGH" || meta.severity === "CRITICAL";
    return true;
};

export const toEventRow = (level: "warn" | "error", message: string, meta: Record<string, unknown>): Row => {
    let context = scrub(redactForLog(meta)) as Record<string, unknown>;
    let text = "";
    try {
        text = JSON.stringify(context);
    } catch {
        context = { note: "context could not be stored" };
        text = "";
    }
    if (text.length > MAX_CONTEXT_CHARS) context = { truncated: true, preview: text.slice(0, MAX_CONTEXT_CHARS) };
    const haystack = `${message} ${text.slice(0, 2_000)}`;
    const provider = PROVIDERS.find(([pattern]) => pattern.test(haystack))?.[1] ?? null;
    const transactionId = typeof meta.transactionId === "string" && UUID.test(meta.transactionId) ? meta.transactionId : null;
    const ref = [meta.reference, meta.sequenceId, meta.customerReference, meta.originalRef].find((v) => typeof v === "string" && v.length <= 120);
    return {
        level,
        message: String(message).slice(0, 1_000),
        provider,
        transactionId,
        reference: (ref as string | undefined) ?? null,
        context: Object.keys(context ?? {}).length ? context : null,
        createdAt: new Date(),
    };
};

export class EventStoreTransport extends Transport {
    private buffer: Row[] = [];
    private timer: NodeJS.Timeout | null = null;
    private flushing = false;
    private lastFailurePrinted = 0;

    constructor() {
        super({ level: "warn" });
    }

    log(info: any, callback: () => void) {
        setImmediate(() => this.emit("logged", info));
        try {
            const { level, message, timestamp: _t, splat: _s, ...meta } = info ?? {};
            const plainLevel = String(level ?? "").replace(/\u001b\[[0-9;]*m/g, "");
            const text = typeof message === "string" ? message : String(message);
            if (keepEvent(plainLevel, text, meta)) {
                if (this.buffer.length < MAX_BUFFER) this.buffer.push(toEventRow(plainLevel as "warn" | "error", text, meta));
                if (!this.timer) {
                    this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, FLUSH_EVERY_MS);
                    this.timer.unref?.();
                }
            }
        } catch {
            // Never let storing an event break logging
        }
        callback();
    }

    /** Writes what's waiting (the database module is loaded here, so the logger has no import cycle) */
    async flush(): Promise<void> {
        if (this.flushing || !this.buffer.length) return;
        this.flushing = true;
        const rows = this.buffer.splice(0, this.buffer.length);
        try {
            const [{ exec }, { appEvents }] = await Promise.all([import("../repositories/utils"), import("../db/schema/content")]);
            await exec().insert(appEvents).values(rows);
        } catch (error: any) {
            // Printed straight to the console (at most once a minute), never logged back through the logger
            if (Date.now() - this.lastFailurePrinted > 60_000) {
                this.lastFailurePrinted = Date.now();
                console.error(`[event-store] couldn't store ${rows.length} event(s): ${error?.message ?? error}`);
            }
        } finally {
            this.flushing = false;
        }
    }
}
