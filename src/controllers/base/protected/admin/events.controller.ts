import { Request, Response, NextFunction } from "express";
import { and, count, desc, eq, gte, ilike, lte, or, sql, type SQL } from "drizzle-orm";
import BaseController from "../../base-controller";
import RoleMiddleware from "../../../../middlewares/role.middleware";
import { appEvents } from "../../../../db/schema";
import { exec } from "../../../../repositories/utils";

/**
 * GET /protected/admin/events — the backend's stored warnings and errors
 * (90 days), newest first, for super admins (Technical):
 *   ?level=warn|error  &provider=yellowcard|fincra|ogateway|…
 *   &q=text (message, reference or transaction id)  &from=YYYY-MM-DD &to=YYYY-MM-DD  &page=1 &limit=50
 * Also GET /summary: counts per provider and level over the last 24 hours.
 */
class AdminEventsController extends BaseController {
    constructor() {
        super();
        this.setupRoutes();
    }

    protected setupRoutes(): void {
        this.router.use(RoleMiddleware.can("technical"));
        this.router.get("/summary", async (_req: Request, res: Response, next: NextFunction) => {
            try {
                const rows = await exec()
                    .select({ provider: appEvents.provider, level: appEvents.level, n: count() })
                    .from(appEvents)
                    .where(gte(appEvents.createdAt, sql`now() - interval '24 hours'`))
                    .groupBy(appEvents.provider, appEvents.level);
                this.sendSuccess(res, { last24h: rows.map((r) => ({ provider: r.provider ?? "app", level: r.level, count: Number(r.n) })) });
            } catch (error) {
                next(error);
            }
        });
        this.router.get("/", async (req: Request, res: Response, next: NextFunction) => {
            try {
                const text = (v: unknown, max = 120) => (typeof v === "string" ? v.trim().slice(0, max) : "");
                const where: SQL[] = [];
                const level = text(req.query.level);
                if (level === "warn" || level === "error") where.push(eq(appEvents.level, level));
                const provider = text(req.query.provider, 20).toLowerCase();
                if (provider === "app") where.push(sql`${appEvents.provider} is null`);
                else if (provider) where.push(eq(appEvents.provider, provider));
                const day = /^\d{4}-\d{2}-\d{2}$/;
                const from = text(req.query.from, 10);
                const to = text(req.query.to, 10);
                if (day.test(from)) where.push(gte(appEvents.createdAt, new Date(`${from}T00:00:00+01:00`)));
                if (day.test(to)) where.push(lte(appEvents.createdAt, new Date(`${to}T23:59:59.999+01:00`)));
                const q = text(req.query.q);
                if (q) {
                    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
                    where.push(or(ilike(appEvents.message, like), ilike(appEvents.reference, like), sql`${appEvents.transactionId}::text = ${q}`, sql`${appEvents.context}::text ilike ${like}`)!);
                }
                const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? "50"), 10) || 50, 1), 200);
                const page = Math.max(parseInt(String(req.query.page ?? "1"), 10) || 1, 1);
                const condition = where.length ? and(...where) : undefined;
                const [rows, [{ n }]] = await Promise.all([
                    exec().select().from(appEvents).where(condition).orderBy(desc(appEvents.createdAt)).limit(limit).offset((page - 1) * limit),
                    exec().select({ n: count() }).from(appEvents).where(condition),
                ]);
                this.sendSuccess(res, { events: rows, total: Number(n), page, limit });
            } catch (error) {
                next(error);
            }
        });
    }
}

export default new AdminEventsController().router;
