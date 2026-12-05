import logger from "./logger.utils";

/**
 * Requests for pages that don't exist (mostly bots probing for /index.php,
 * /wp-admin…). Each used to be a warning line; now they're counted and one
 * line a day says how many, and which paths were asked for most.
 */
class NotFoundCounter {
    private total = 0;
    private paths = new Map<string, number>();
    private since = Date.now();

    count(method: string, path: string) {
        this.total += 1;
        const key = `${method} ${String(path).slice(0, 80)}`;
        if (this.paths.size < 500 || this.paths.has(key)) this.paths.set(key, (this.paths.get(key) ?? 0) + 1);
    }

    /** One info line for the day; then starts again */
    report() {
        if (this.total > 0) {
            const top = [...this.paths.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([path, n]) => `${path} ×${n}`);
            logger.info("Unknown pages asked for (mostly bots)", { total: this.total, sinceHours: Math.round((Date.now() - this.since) / 3_600_000), top });
        }
        this.total = 0;
        this.paths.clear();
        this.since = Date.now();
    }
}

export default new NotFoundCounter();
