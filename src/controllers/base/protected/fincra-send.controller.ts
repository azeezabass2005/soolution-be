import { Request, Response, NextFunction } from "express";
import BaseController from "../base-controller";
import TransactionService from "../../../services/transaction.service";
import transactionLimitService from "../../../services/transaction-limit.service";
import providerRateService from "../../../services/provider-rate.service";
import TransactionRateLimitMiddleware from "../../../middlewares/transaction-rate-limit.middleware";
import { validateCreateYellowCardTransaction } from "../../../validators/z-yellowcard-transaction";
import { ycCountryFor } from "../../../common/payment-link.constants";
import { FINCRA_PAYOUT_WAYS } from "../../../services/fincra.service";
import errorResponseMessage, { ErrorSeverity } from "../../../common/messages/error-response-message";
import logger from "../../../utils/logger.utils";

/**
 * Sends through Fincra for currencies an admin routes there (KES, UGX, TZS,
 * XAF, XOF, ZAR). Same request and quote shapes as YellowCard's, so the app
 * uses one form and only switches the endpoint. GHS keeps its own endpoint.
 */
class FincraSendController extends BaseController {
    private transactionService = new TransactionService();

    constructor() {
        super();
        this.setupRoutes();
    }

    private currencyOf(raw: unknown): string {
        const currency = String(raw ?? "").toUpperCase();
        if (!FINCRA_PAYOUT_WAYS[currency]) throw errorResponseMessage.createError(400, "Fincra doesn't send this currency", ErrorSeverity.LOW);
        return currency;
    }

    protected setupRoutes(): void {
        // The price of sending `amount` (in the currency), same shape as YellowCard's /quote
        this.router.get("/quote", async (req: Request, res: Response, next: NextFunction) => {
            try {
                const currency = this.currencyOf(req.query.currency ?? req.query.to);
                const amount = req.query.amount !== undefined ? parseFloat(String(req.query.amount)) : 1;
                if (!isFinite(amount) || amount <= 0) throw errorResponseMessage.createError(400, "amount must be a positive number", ErrorSeverity.LOW);
                const asked = typeof req.query.country === "string" && /^[A-Za-z]{2}$/.test(req.query.country) ? req.query.country.toUpperCase() : null;
                let price: Awaited<ReturnType<typeof providerRateService.price>>;
                try {
                    price = await providerRateService.price("send", currency, amount, asked ? ycCountryFor(currency, asked) : null);
                } catch (error: any) {
                    // The partner's own error stays in the log; the user gets something to act on
                    logger.warn("Fincra quote failed", { currency, error: error?.message });
                    throw errorResponseMessage.createError(503, `We couldn't get the NGN→${currency} rate right now. Please try again in a few minutes.`, ErrorSeverity.MEDIUM, { code: "RATE_UNAVAILABLE" });
                }
                this.sendSuccess(res, {
                    from: "NGN", to: currency, direction: "send", amount,
                    providerRate: price.providerRate,
                    userRate: price.userRate,
                    rate: price.userRate,
                    convertedAmount: price.subtotalNgn,
                    feeAmount: price.feeAmount,
                    feeInCurrency: price.feeInFeeCurrency,
                    feeCurrency: price.feeCurrency,
                    feePercent: price.feePercent,
                    providerFeePercent: price.subtotalNgn > 0 ? Math.round((price.providerFee / price.subtotalNgn) * 100 * 10_000) / 10_000 : 0,
                    totalAmount: price.totalNgn,
                    limits: price.limits,
                    ways: FINCRA_PAYOUT_WAYS[currency],
                });
            } catch (error) {
                next(error);
            }
        });

        // Send: the same body as YellowCard's send (destination.network is the mobile money network or the bank)
        this.router.post("/", TransactionRateLimitMiddleware.checkTransactionRateLimit, validateCreateYellowCardTransaction, async (req: Request, res: Response, next: NextFunction) => {
            try {
                const user = res.locals.user;
                const body = req.body ?? {};
                const currency = this.currencyOf(body.toCurrency);
                const country = ycCountryFor(currency, body.destination?.country);
                const isBank = String(body.destination?.accountType || "").toLowerCase() === "bank";
                const idempotencyKey = body.idempotencyKey || (req.headers["idempotency-key"] as string);
                const transaction = await transactionLimitService.withUserLock(user.id, () => this.transactionService.createFincraPayoutTransaction(currency, country, {
                    ...body,
                    amount: Number(body.amount),
                    destination: {
                        accountType: isBank ? "bank" : "momo",
                        accountName: String(body.destination.accountName),
                        accountNumber: String(body.destination.accountNumber),
                        ...(isBank
                            ? { bank: body.destination.bankCode || body.destination.network || body.destination.bankName, bankName: body.destination.bankName }
                            : { network: body.destination.network }),
                    },
                    idempotencyKey,
                }, user.id));
                this.sendSuccess(res, { transaction, message: "Payment initiated successfully." }, 201);
            } catch (error) {
                next(error);
            }
        });
    }
}

export default new FincraSendController().router;
