import { Request, Response, NextFunction } from "express";
import BaseController from "../../base-controller";
import RoleMiddleware, { accessOf } from "../../../../middlewares/role.middleware";
import treasuryMovesService, { FLOWS, type Actor, type MoveFlow } from "../../../../services/treasury-moves.service";
import fincraService, { FincraError } from "../../../../services/fincra.service";
import platformSettingsService from "../../../../services/platform-settings.service";
import errorResponseMessage, { ErrorSeverity } from "../../../../common/messages/error-response-message";

/**
 * Money moved between our provider accounts, or out to our bank (mounted at
 * /protected/admin/money-moves). Staff with "Money movement" record moves;
 * super admins also approve moves on closed days, reopen days, set the
 * reserve and our bank, and send profit to our bank.
 *
 *   GET  /                      moves (from, to, status), closed days, how many wait for approval
 *   GET  /available             what can go to our bank now
 *   GET  /candidates?flow=      transactions the flow can still cover (from, to, search)
 *   POST /preview               the figures for what's typed so far (saves nothing)
 *   POST /                      record a move
 *   POST /send-to-bank          pay profit from Fincra to our bank (super admins)
 *   GET  /:id                   a move and the transactions it covers
 *   POST /:id/approve|reject    a move on a closed day (super admins)
 *   POST /:id/void              stops a move counting; its transactions are free again
 *   POST /:id/refresh           asks Fincra how a payout to our bank went
 *   POST /days/:day/close       locks a day
 *   POST /days/:day/reopen      unlocks it (super admins)
 *   GET  /settings, PUT /settings   the reserve and our bank (changing them: super admins)
 *   GET  /banks                 Nigerian banks, for our bank account
 */
class AdminTreasuryMovesController extends BaseController {
    constructor() {
        super();
        this.setupRoutes();
    }

    protected setupRoutes(): void {
        this.router.use(RoleMiddleware.can("treasury.moves"));

        this.router.get("/", this.handle(async (req) => treasuryMovesService.list({ from: this.str(req.query.from), to: this.str(req.query.to), status: this.str(req.query.status) })));
        this.router.get("/available", this.handle(async () => treasuryMovesService.available()));
        this.router.get("/candidates", this.handle(async (req) => {
            const flow = this.str(req.query.flow) as MoveFlow;
            if (!FLOWS[flow]) throw errorResponseMessage.createError(400, "Pick the flow", ErrorSeverity.LOW);
            return treasuryMovesService.candidates(flow, { from: this.str(req.query.from), to: this.str(req.query.to), search: this.str(req.query.search)?.slice(0, 60) });
        }));
        this.router.post("/preview", this.handle(async (req) => treasuryMovesService.preview(req.body)));
        this.router.post("/", this.handle(async (req, res) => treasuryMovesService.record(req.body, await this.actor(res))));
        this.router.post("/send-to-bank", this.handle(async (req, res) => treasuryMovesService.sendToBank(req.body, await this.actor(res))));

        this.router.get("/settings", this.handle(async () => {
            const { treasury } = await platformSettingsService.getOperations();
            return { reserveNgn: treasury.reserveNgn ?? 0, payoutBank: treasury.payoutBank ?? null };
        }));
        this.router.put("/settings", this.handle(async (req, res) => {
            const actor = await this.actor(res);
            if (!actor.superAdmin) throw errorResponseMessage.createError(403, "Only a super admin can change the reserve or our bank", ErrorSeverity.LOW);
            const patch: Record<string, unknown> = {};
            if (req.body?.reserveNgn !== undefined) patch.reserveNgn = req.body.reserveNgn;
            if (req.body?.payoutBank !== undefined) {
                const bank = req.body.payoutBank;
                if (bank !== null) {
                    // The name comes from the bank, not from what was typed
                    const accountNumber = String(bank?.accountNumber ?? "").replace(/\s/g, "");
                    const bankCode = String(bank?.bankCode ?? "").trim();
                    if (!/^\d{10}$/.test(accountNumber) || !bankCode) throw errorResponseMessage.createError(400, "Pick the bank and enter the 10-digit account number", ErrorSeverity.LOW);
                    const resolved: any = await fincraService.resolveAccount({ currency: "NGN", accountNumber, bankCode });
                    const accountName = String(resolved?.accountName || "").trim();
                    if (!accountName) throw errorResponseMessage.createError(400, "The bank didn't confirm that account. Check the number and bank.", ErrorSeverity.LOW);
                    patch.payoutBank = { bankCode, bankName: String(bank?.bankName ?? "").trim(), accountNumber, accountName };
                } else patch.payoutBank = null;
            }
            await platformSettingsService.updateSettings({ operations: { treasury: patch } } as any, actor.id);
            const { treasury } = await platformSettingsService.getOperations();
            return { reserveNgn: treasury.reserveNgn ?? 0, payoutBank: treasury.payoutBank ?? null };
        }));
        this.router.get("/banks", this.handle(async () => ({ banks: await fincraService.listBanks("NG", "NGN", "bank_account") })));

        this.router.post("/days/:day/close", this.handle(async (req, res) => treasuryMovesService.closeDay(req.params.day, await this.actor(res))));
        this.router.post("/days/:day/reopen", this.handle(async (req, res) => treasuryMovesService.reopenDay(req.params.day, await this.actor(res))));

        this.router.get("/:id", this.handle(async (req) => treasuryMovesService.detail(req.params.id)));
        this.router.post("/:id/:decision(approve|reject)", this.handle(async (req, res) =>
            treasuryMovesService.decide(req.params.id, req.params.decision as "approve" | "reject", String(req.body?.note ?? ""), await this.actor(res))));
        this.router.post("/:id/void", this.handle(async (req, res) => treasuryMovesService.void(req.params.id, String(req.body?.reason ?? ""), await this.actor(res))));
        this.router.post("/:id/refresh", this.handle(async (req) => treasuryMovesService.refreshPayout(req.params.id)));
    }

    private async actor(res: Response): Promise<Actor> {
        const access = await accessOf(res);
        return { id: res.locals.user.id, superAdmin: access.superAdmin };
    }

    private str(value: unknown): string | undefined {
        return typeof value === "string" && value.trim() ? value.trim() : undefined;
    }

    private handle(fn: (req: Request, res: Response) => Promise<unknown>) {
        return async (req: Request, res: Response, next: NextFunction) => {
            try {
                this.sendSuccess(res, await fn(req, res));
            } catch (error: any) {
                if (error instanceof FincraError) {
                    const status = Number(error.status);
                    return next(errorResponseMessage.createError(status >= 400 && status < 500 ? 400 : 503, error.message, ErrorSeverity.LOW));
                }
                next(error);
            }
        };
    }
}

export default new AdminTreasuryMovesController().router;
