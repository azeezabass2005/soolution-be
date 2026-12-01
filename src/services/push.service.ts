import webpush from "web-push";
import { and, eq, inArray } from "drizzle-orm";
import { pushKeys, pushSubscriptions } from "../db/schema";
import { exec, isUuid } from "../repositories/utils";
import errorResponseMessage, { ErrorSeverity } from "../common/messages/error-response-message";
import logger from "../utils/logger.utils";

export interface PushMessage {
    title: string;
    body?: string;
    /** An app path opened when the notification is tapped */
    link?: string | null;
    /** Notifications with the same tag replace each other instead of stacking */
    tag?: string;
}

/**
 * Browser / phone push notifications. Every in-app notification is also
 * pushed to the devices where the person turned push on. The signing keys
 * are made once and kept in the database, so nothing needs configuring.
 * Sending never throws; devices that have gone away are forgotten.
 */
class PushService {
    private keys: Promise<{ publicKey: string; privateKey: string }> | null = null;

    private loadKeys() {
        if (!this.keys) {
            this.keys = (async () => {
                const [row] = await exec().select().from(pushKeys).where(eq(pushKeys.kind, "singleton"));
                if (row) return row;
                const made = webpush.generateVAPIDKeys();
                await exec().insert(pushKeys).values({ kind: "singleton", ...made }).onConflictDoNothing();
                // Another instance may have made them first: use whichever was stored
                const [stored] = await exec().select().from(pushKeys).where(eq(pushKeys.kind, "singleton"));
                return stored;
            })().catch((error) => {
                this.keys = null;
                throw error;
            });
        }
        return this.keys;
    }

    async publicKey() {
        return (await this.loadKeys()).publicKey;
    }

    async subscribe(userId: string, input: { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } }, userAgent?: string) {
        const endpoint = String(input?.endpoint ?? "");
        const p256dh = String(input?.keys?.p256dh ?? "");
        const auth = String(input?.keys?.auth ?? "");
        if (!/^https:\/\//.test(endpoint) || endpoint.length > 1000 || !p256dh || !auth) {
            throw errorResponseMessage.createError(400, "This device's push details aren't valid", ErrorSeverity.LOW);
        }
        // An endpoint belongs to one browser: whoever signed in there last gets its notifications
        await exec().insert(pushSubscriptions).values({ user: userId, endpoint, p256dh, auth, userAgent: userAgent?.slice(0, 300) ?? null })
            .onConflictDoUpdate({ target: pushSubscriptions.endpoint, set: { user: userId, p256dh, auth, userAgent: userAgent?.slice(0, 300) ?? null, updatedAt: new Date() } });
        return { subscribed: true };
    }

    async unsubscribe(userId: string, endpoint: unknown) {
        await exec().delete(pushSubscriptions).where(and(eq(pushSubscriptions.user, userId), eq(pushSubscriptions.endpoint, String(endpoint ?? ""))));
        return { subscribed: false };
    }

    /** Pushes to every device of these users, a few at a time */
    async sendTo(userIds: string[], message: PushMessage) {
        const ids = [...new Set(userIds.filter((id) => isUuid(id)))];
        if (!ids.length) return 0;
        try {
            const devices: (typeof pushSubscriptions.$inferSelect)[] = [];
            for (let i = 0; i < ids.length; i += 1000) {
                devices.push(...(await exec().select().from(pushSubscriptions).where(inArray(pushSubscriptions.user, ids.slice(i, i + 1000)))));
            }
            if (!devices.length) return 0;
            const keys = await this.loadKeys();
            const payload = JSON.stringify({ title: message.title, body: message.body ?? "", link: message.link ?? "/dashboard", tag: message.tag });
            const options = { vapidDetails: { subject: "mailto:support@solutionpay.co", publicKey: keys.publicKey, privateKey: keys.privateKey }, TTL: 24 * 3600 };
            let sent = 0;
            const gone: string[] = [];
            for (let i = 0; i < devices.length; i += 20) {
                await Promise.all(devices.slice(i, i + 20).map(async (d) => {
                    try {
                        await webpush.sendNotification({ endpoint: d.endpoint, keys: { p256dh: d.p256dh, auth: d.auth } }, payload, options);
                        sent += 1;
                    } catch (error: any) {
                        // 404 / 410: the browser dropped this subscription
                        if (error?.statusCode === 404 || error?.statusCode === 410) gone.push(d.id);
                        else logger.warn("Push failed", { status: error?.statusCode, error: error?.message });
                    }
                }));
            }
            if (gone.length) await exec().delete(pushSubscriptions).where(inArray(pushSubscriptions.id, gone));
            return sent;
        } catch (error: any) {
            logger.warn("Couldn't send push notifications", { error: error?.message });
            return 0;
        }
    }
}

export default new PushService();
