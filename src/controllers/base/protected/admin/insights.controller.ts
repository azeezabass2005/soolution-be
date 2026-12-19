import treasuryMovesService from "../../../../services/treasury-moves.service";
import { NextFunction, Request, Response } from "express";
import treasuryService from "../../../../services/treasury.service";
import dashboardService from "../../../../services/dashboard.service";
import BaseController from "../../base-controller";
import RoleMiddleware from "../../../../middlewares/role.middleware";
import adminProfitService, { PROFIT_KINDS, type ProfitKind } from "../../../../services/admin-profit.service";
import adminBalancesService from "../../../../services/admin-balances.service";
import errorResponseMessage, { ErrorSeverity } from "../../../../common/messages/error-response-message";
import { isUuid } from "../../../../utils/id.utils";
import usdRatesService from "../../../../services/usd-rates.service";
import moneyMovementService from "../../../../services/money-movement.service";

/** What the treasury summary needs to give its figures in USD at each day's rate */
const usdFigures = async (expenses: Array<{ amountNgn: unknown; occurredOn: string }>) => {
    const toUsd = await usdRatesService.toUsd();
    return { toUsd, expensesUsd: expenses.reduce((sum, e) => sum + toUsd(Number(e.amountNgn) || 0, e.occurredOn), 0) };
};

const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** A Lagos calendar day's start or end (WAT, UTC+1) */
const lagosDay = (ymd: string, end: boolean) => new Date(`${ymd}T${end ? "23:59:59.999" : "00:00:00.000"}+01:00`);

/**
 * Admin money insights (mounted at /protected/admin/insights):
 *   GET /profit     profit per transaction and per end-to-end flow
 *   GET /balances   provider balances against our books
 */
class AdminInsightsController extends BaseController {
    constructor() {
        super();
    }

    protected setupRoutes(): void {
        // Positions & Revenue: admins whose role has it (not only super admins)
        this.router.use(RoleMiddleware.can("profit_balances"));
        this.router.get("/profit", this.profit.bind(this));
        this.router.get("/balances", this.balances.bind(this));
        // Whether provider balances cover what's going out
        this.router.get("/liquidity", this.wrap(async () => ({ lines: await treasuryService.liquidity() })));
        // The cost of moving money (taken off gross profit to give net)
        this.router.get("/expenses", this.wrap(async (req) => {
            const [expenses, toUsd] = await Promise.all([treasuryService.expenses(this.day(req.query.from), this.day(req.query.to)), usdRatesService.toUsd()]);
            // Each in USD at the rate of the day it happened
            return { expenses: expenses.map((e: any) => ({ ...e, amountUsd: Math.round(toUsd(Number(e.amountNgn) || 0, e.occurredOn) * 100) / 100 })) };
        }));
        // When money moves to provider wallets: the modes, whether the market is moving fast, and moves due or done
        this.router.get("/money-moves", this.wrap(async () => moneyMovementService.overview()));
        this.router.post("/money-moves/:id/:decision(done|dismissed)", this.wrap(async (req, res) => {
            if (!isUuid(req.params.id)) throw errorResponseMessage.createError(400, "Unknown move", ErrorSeverity.LOW);
            const move = await moneyMovementService.decide(req.params.id, req.params.decision as "done" | "dismissed", res.locals.user.id);
            if (!move) throw errorResponseMessage.createError(409, "This move was already marked", ErrorSeverity.LOW);
            return { move };
        }));
        // "Cost of moving money" is now the charges on each money move: old entries are kept, read-only
        const replaced = this.wrap(async () => { throw errorResponseMessage.createError(409, "Record the charges on the money move instead (Money movement).", ErrorSeverity.LOW); });
        this.router.post("/expenses", replaced);
        this.router.delete("/expenses/:id", replaced);
    }

    private async profit(req: Request, res: Response, next: NextFunction) {
        try {
            const { from, to, userId, kinds } = req.query as Record<string, string | undefined>;
            if ((from && !DAY.test(from)) || (to && !DAY.test(to))) {
                return next(errorResponseMessage.createError(400, "Dates must look like 2026-11-19", ErrorSeverity.LOW));
            }
            const wanted = String(kinds || "").split(",").map((k) => k.trim()).filter((k): k is ProfitKind => (PROFIT_KINDS as string[]).includes(k));
            const rows = await adminProfitService.rows({
                from: from ? lagosDay(from, false) : undefined,
                to: to ? lagosDay(to, true) : undefined,
                userId: userId && isUuid(userId) ? userId : undefined,
                kinds: wanted,
            });
            // Naira through user wallets in the same window: funded, received, sent, paid out
            const walletFlows = await dashboardService.walletFlows({ from: from ? lagosDay(from, false) : undefined, to: to ? lagosDay(to, true) : undefined });
            // Revenue, gross and net profit for the same days (net takes off recorded expenses)
            // Old "cost of moving money" entries and the charges on money moves
            const expenses = [...await treasuryService.expenses(from, to), ...await treasuryMovesService.charges(from, to)];
            const summary = treasuryService.summarize(rows, expenses.reduce((sum, e) => sum + (Number(e.amountNgn) || 0), 0), await usdFigures(expenses));
            return this.sendSuccess(res, {
                summary,
                walletFlows,
                totals: adminProfitService.totals(rows),
                flows: adminProfitService.flows(rows),
                // Each row with its day's USD rate, so it shows in USD at the rate of the day it happened
                rows: await (async () => { const rateOf = await usdRatesService.rateOf(); return rows.slice(0, 1000).map((r) => ({ ...r, ngnPerUsd: rateOf(r.at) || null })); })(),
                truncated: rows.length > 1000,
            });
        } catch (error) {
            return next(error);
        }
    }

    private day(value: unknown): string | undefined {
        return typeof value === "string" && DAY.test(value) ? value : undefined;
    }

    private wrap(fn: (req: Request, res: Response) => Promise<unknown>) {
        return async (req: Request, res: Response, next: NextFunction) => {
            try {
                this.sendSuccess(res, await fn(req, res));
            } catch (error) {
                next(error);
            }
        };
    }

    private async balances(_req: Request, res: Response, next: NextFunction) {
        try {
            const [report, reasons] = await Promise.all([adminBalancesService.report(), treasuryService.booksDifferenceReasons()]);
            return this.sendSuccess(res, { ...report, differenceReasons: reasons });
        } catch (error) {
            return next(error);
        }
    }
}

export default new AdminInsightsController().router;
