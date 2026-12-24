import type { AxiosError, AxiosInstance, AxiosResponse, InternalAxiosRequestConfig } from "axios";
import logger from "./logger.utils";
import { redactForLog } from "./redact.utils";

/**
 * Prints every call to a payment provider in the runtime log: the request
 * (method, endpoint, query, body) and the answer (HTTP status, time taken,
 * body), so a provider's exact reply can be read when something goes wrong.
 * Secrets, card and identity fields are blanked; long bodies are cut short.
 * Logged at "info", which production prints.
 */

const MAX_CHARS = 4_000;
/** Identity and card fields, on top of the usual log redaction */
const IDENTITY = /idnumber|id_number|additionalidnumber|cardnumber|card_number|^pan$|^dob$|dateofbirth|accountpassword/i;

/** Customers' details: masked so the logs can still be matched up, without showing who they are */
const PERSON_NAME = /^(accountname|account_name|accountholdername|holdername|firstname|first_name|lastname|last_name|middlename|middle_name|fullname|full_name|customername|payername|sendername|momoname|beneficiaryname)$/i;
const PHONE = /phone|msisdn|^mobile(number)?$/i;
const ACCOUNT_NUMBER = /^(accountnumber|account_number|momonumber|iban|walletnumber)$/i;
const EMAIL = /email/i;
const ADDRESS = /^(address|street|addressline\d?)$/i;
/** Objects describing a person, where a bare "name" is theirs (not a bank's or a network's) */
const PERSON_PARENT = /^(recipient|sender|customer|beneficiary|source|payer|destination|user|owner|kyc|customerdetails)$/i;

const lastFour = (v: string) => {
    const digits = v.replace(/\s+/g, "");
    return digits.length > 4 ? `••••${digits.slice(-4)}` : "••••";
};
const initials = (v: string) => v.split(/\s+/).filter(Boolean).map((w) => `${w[0]}•••`).join(" ");
const maskEmail = (v: string) => {
    const [local, domain] = v.split("@");
    return domain ? `${local?.[0] ?? ""}•••@${domain}` : "•••";
};

const mask = (key: string, v: unknown, parent: string): unknown => {
    if (typeof v !== "string" || !v) return undefined;
    if (PERSON_NAME.test(key) || (key.toLowerCase() === "name" && PERSON_PARENT.test(parent))) return initials(v);
    if (PHONE.test(key) || ACCOUNT_NUMBER.test(key)) return lastFour(v);
    if (EMAIL.test(key)) return maskEmail(v);
    if (ADDRESS.test(key)) return "[address]";
    return undefined;
};

const blank = (value: unknown, depth = 0, parent = ""): unknown => {
    if (value === null || typeof value !== "object") return value;
    if (depth > 6) return "[nested]";
    if (Array.isArray(value)) return value.slice(0, 50).map((v) => blank(v, depth + 1, parent));
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
        if (IDENTITY.test(key) && v !== undefined && v !== null && v !== "") { out[key] = "[redacted]"; continue; }
        const masked = mask(key, v, parent);
        out[key] = masked !== undefined ? masked : blank(v, depth + 1, key);
    }
    return out;
};

/** A body ready to print: parsed when it's JSON text, redacted, and cut short */
export const printable = (body: unknown): unknown => {
    if (body === undefined || body === null || body === "") return undefined;
    let value: unknown = body;
    if (typeof body === "string") {
        try {
            value = JSON.parse(body);
        } catch {
            // Plain text or an HTML page (a firewall block, for instance): squeeze it
            const text = body.replace(/\s+/g, " ").trim();
            return text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS)}… [${text.length} chars]` : text;
        }
    }
    if (typeof Buffer !== "undefined" && Buffer.isBuffer(value)) return `[binary ${value.length} bytes]`;
    const safe = blank(redactForLog(value));
    let text: string;
    try {
        text = JSON.stringify(safe);
    } catch {
        return "[body could not be printed]";
    }
    return text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS)}… [${text.length} chars]` : safe;
};

type Timed = InternalAxiosRequestConfig & { __startedAt?: number };

const endpoint = (config?: InternalAxiosRequestConfig) => {
    if (!config) return "?";
    const url = config.url || "";
    if (/^https?:\/\//i.test(url)) return url;
    return `${(config.baseURL || "").replace(/\/$/, "")}${url.startsWith("/") ? "" : "/"}${url}`;
};

export function logProviderCalls(client: AxiosInstance, provider: string): AxiosInstance {
    client.interceptors.request.use((config: Timed) => {
        config.__startedAt = Date.now();
        try {
            logger.info(`[${provider}] → ${String(config.method || "get").toUpperCase()} ${endpoint(config)}`, {
                params: config.params ? printable(config.params) : undefined,
                body: printable(config.data),
            });
        } catch {
            // Logging never stops a call
        }
        return config;
    });

    client.interceptors.response.use(
        (response: AxiosResponse) => {
            try {
                const config = response.config as Timed;
                logger.info(`[${provider}] ← ${response.status} ${String(config.method || "get").toUpperCase()} ${endpoint(config)}`, {
                    ms: config.__startedAt ? Date.now() - config.__startedAt : undefined,
                    body: printable(response.data),
                });
            } catch {
                // Logging never stops a call
            }
            return response;
        },
        (error: AxiosError) => {
            try {
                const config = error.config as Timed | undefined;
                const method = String(config?.method || "get").toUpperCase();
                logger.info(`[${provider}] ← ${error.response?.status ?? "no answer"} ${method} ${endpoint(config)}`, {
                    ms: config?.__startedAt ? Date.now() - config.__startedAt : undefined,
                    error: error.response ? undefined : `${error.code || ""} ${error.message}`.trim(),
                    body: printable(error.response?.data),
                });
            } catch {
                // Logging never stops a call
            }
            return Promise.reject(error);
        },
    );
    return client;
}
