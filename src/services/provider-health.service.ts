import logger from "../utils/logger.utils";
import type { Direction, Provider } from "../common/provider-routes";

/** How long a provider sits out after running short of funds for a currency */
export const PAUSE_MS = 15 * 60 * 1000;

/**
 * Which providers have just failed for a currency, so new payments can go to
 * the backup the admin set (provider-routes). Kept in memory: a pause is
 * short-lived and a restart simply tries the main provider again.
 */
class ProviderHealthService {
    private paused = new Map<string, { until: number; reason: string }>();

    private key(provider: Provider, direction: Direction, currency: string) {
        return `${provider}:${direction}:${currency.toUpperCase()}`;
    }

    /** The provider couldn't pay (e.g. its balance with us is too low): sit it out for a while */
    pause(provider: Provider, direction: Direction, currency: string, reason: string, now = Date.now()) {
        const until = now + PAUSE_MS;
        this.paused.set(this.key(provider, direction, currency), { until, reason });
        logger.warn("Provider paused for new payments; the backup takes them if one is set", { provider, direction, currency, reason, until: new Date(until).toISOString() });
    }

    /** A payment went through: the provider is fine again */
    clear(provider: Provider, direction: Direction, currency: string) {
        this.paused.delete(this.key(provider, direction, currency));
    }

    /** Whether new payments should avoid this provider right now */
    pausedUntil(provider: Provider, direction: Direction, currency: string, now = Date.now()): { until: Date; reason: string } | null {
        const k = this.key(provider, direction, currency);
        const p = this.paused.get(k);
        if (!p) return null;
        if (p.until <= now) {
            this.paused.delete(k);
            return null;
        }
        return { until: new Date(p.until), reason: p.reason };
    }
}

export default new ProviderHealthService();
