import { Request, Response, NextFunction } from "express";
import BaseController from "../../base-controller";
import RoleMiddleware, { accessOf } from "../../../../middlewares/role.middleware";
import treasuryMovesService, { FLOWS, type Actor, type MoveFlow } from "../../../../services/treasury-moves.service";
import fincraService, { FincraError } from "../../../../services/fincra.service";
import platformSettingsService from "../../../../services/platform-settings.service";
import errorResponseMessage, { ErrorSeverity } from "../../../../common/messages/error-response-message";
import { applySavedDestination } from "../../../../services/treasury-destinations.service";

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
 *   PUT  /:id                   edit a move { ...move, reason } (others' edits wait for a super admin)
 *   POST /:id/void              deletes a move: it stops counting, its transactions are free again (others' wait for a super admin)
 *   GET  /requests?status=      edits, deletions and saved-destination changes waiting for a super admin
 *   POST /requests/:id/approve|reject   (super admins)   POST /requests/:id/withdraw  (who asked)
 *   GET  /transfers             money sent from admin ("Move money"), newest first
 *   POST /transfers/:id/pair    { moveId | null } pairs it with its recorded move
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
            return treasuryMovesService.candidates(flow, {
                from: this.str(req.query.from), to: this.str(req.query.to), search: this.str(req.query.search)?.slice(0, 60),
                currency: this.str(req.query.currency)?.toUpperCase(), country: this.str(req.query.country)?.toUpperCase(),
                editing: this.str(req.query.editing),
            });
        }));
        this.router.post("/preview", this.handle(async (req) => treasuryMovesService.preview(req.body, this.str(req.query.editing))));
        this.router.post("/", this.handle(async (req, res) => treasuryMovesService.record(req.body, await this.actor(res))));
        this.router.post("/send-to-bank", this.handle(async (req, res) => treasuryMovesService.sendToBank(req.body, await this.actor(res))));

        this.router.get("/settings", this.handle(async () => {
            const { treasury } = await platformSettingsService.getOperations();
            return { reserveNgn: treasury.reserveNgn ?? 0, payoutBank: treasury.payoutBank ?? null };
        }));
        this.router.put("/settings", this.handle(async (req, res) => {
            const actor = await this.actor(res);
            if (!actor.superAdmin && req.body?.reserveNgn !== undefined) throw errorResponseMessage.createError(403, "Only a super admin can change the reserve", ErrorSeverity.LOW);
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
            // Our bank is a saved destination: anyone but a super admin asks for it
            if (!actor.superAdmin) {
                if (patch.payoutBank === undefined) throw errorResponseMessage.createError(400, "Nothing to change", ErrorSeverity.LOW);
                const request = await treasuryMovesService.requestSavedDestination("payout_bank", patch.payoutBank, String(req.body?.reason ?? "Change our bank account"), actor);
                const { treasury } = await platformSettingsService.getOperations();
                return { reserveNgn: treasury.reserveNgn ?? 0, payoutBank: treasury.payoutBank ?? null, request };
            }
            await platformSettingsService.updateSettings({ operations: { treasury: patch } } as any, actor.id);
            const { treasury } = await platformSettingsService.getOperations();
            return { reserveNgn: treasury.reserveNgn ?? 0, payoutBank: treasury.payoutBank ?? null };
        }));
        this.router.get("/banks", this.handle(async () => ({ banks: await fincraService.listBanks("NG", "NGN", "bank_account") })));

        this.router.post("/days/:day/close", this.handle(async (req, res) => treasuryMovesService.closeDay(req.params.day, await this.actor(res))));
        this.router.post("/days/:day/reopen", this.handle(async (req, res) => treasuryMovesService.reopenDay(req.params.day, await this.actor(res))));

        this.router.get("/requests", this.handle(async (req) => treasuryMovesService.requests(this.str(req.query.status) ?? "pending")));
        this.router.post("/requests/:id/:decision(approve|reject)", this.handle(async (req, res) =>
            treasuryMovesService.decideRequest(req.params.id, req.params.decision as "approve" | "reject", String(req.body?.note ?? ""), await this.actor(res), applySavedDestination)));
        this.router.post("/requests/:id/withdraw", this.handle(async (req, res) => treasuryMovesService.withdrawRequest(req.params.id, await this.actor(res))));
        this.router.get("/transfers", this.handle(async (req) => treasuryMovesService.transfers({ from: this.str(req.query.from), to: this.str(req.query.to) })));
        this.router.post("/transfers/:id/pair", this.handle(async (req, res) => {
            const moveId = req.body?.moveId ? String(req.body.moveId) : null;
            return treasuryMovesService.pair(req.params.id, moveId, await this.actor(res));
        }));

        this.router.get("/:id", this.handle(async (req) => treasuryMovesService.detail(req.params.id)));
        this.router.put("/:id", this.handle(async (req, res) => treasuryMovesService.edit(req.params.id, req.body, String(req.body?.reason ?? ""), await this.actor(res))));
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
