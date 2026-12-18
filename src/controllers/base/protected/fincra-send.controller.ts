import { intlPhone } from "../../../common/payment-link.constants";
import { Request, Response, NextFunction } from "express";
import BaseController from "../base-controller";
import TransactionService from "../../../services/transaction.service";
import transactionLimitService from "../../../services/transaction-limit.service";
import providerRateService from "../../../services/provider-rate.service";
import providerRoutesService from "../../../services/provider-routes.service";
import TransactionRateLimitMiddleware from "../../../middlewares/transaction-rate-limit.middleware";
import { validateCreateYellowCardTransaction } from "../../../validators/z-yellowcard-transaction";
import { ycCountryFor } from "../../../common/payment-link.constants";
import { FINCRA_CHECKOUT_METHODS, FINCRA_PAYOUT_WAYS, isFincraCheckoutCurrency } from "../../../services/fincra.service";
import featuresService from "../../../services/features.service";
import errorResponseMessage, { ErrorSeverity } from "../../../common/messages/error-response-message";
import logger from "../../../utils/logger.utils";
import config from "../../../config/env.config";

/**
 * Sends and receives through Fincra for currencies an admin routes there.
 * Sends (KES, UGX, TZS, XAF, XOF, ZAR, ZMW, RWF): same request and quote
 * shapes as YellowCard's, so the app uses one form and only switches the
 * endpoint. Receives (KES, UGX, TZS, ZMW, XAF, XOF, ZAR): Fincra's hosted
 * checkout, then converted to naira. GHS keeps its own endpoints.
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

    /** A currency Fincra's checkout collects (not naira, and not GHS: that has its own flow) */
    private collectCurrencyOf(raw: unknown): string {
        const currency = String(raw ?? "").toUpperCase();
        if (currency === "NGN" || currency === "GHS" || !isFincraCheckoutCurrency(currency)) {
            throw errorResponseMessage.createError(400, "This currency can't be received this way", ErrorSeverity.LOW);
        }
        return currency;
    }

    /** Sends routed to Spotflow (KES) use these same endpoints: the app treats it like Fincra */
    private async sendProviderOf(currency: string, country?: unknown): Promise<"spotflow" | "fincra"> {
        const asked = typeof country === "string" && /^[A-Za-z]{2}$/.test(country) ? country.toUpperCase() : null;
        const routed = await providerRoutesService.providerFor("send", currency, ycCountryFor(currency, asked) || null).catch(() => null);
        return routed === "spotflow" ? "spotflow" : "fincra";
    }

    protected setupRoutes(): void {
        // The price of sending `amount` (in the currency), same shape as YellowCard's /quote
        this.router.get("/quote", async (req: Request, res: Response, next: NextFunction) => {
            try {
                // Receives: the price of `amount` paid in through Fincra's checkout
                if (req.query.direction === "receive") {
                    const currency = this.collectCurrencyOf(req.query.currency ?? req.query.from);
                    const amount = req.query.amount !== undefined ? parseFloat(String(req.query.amount)) : 1;
                    if (!isFinite(amount) || amount <= 0) throw errorResponseMessage.createError(400, "amount must be a positive number", ErrorSeverity.LOW);
                    const asked = typeof req.query.country === "string" && /^[A-Za-z]{2}$/.test(req.query.country) ? req.query.country.toUpperCase() : null;
                    let price: Awaited<ReturnType<typeof providerRateService.price>>;
                    try {
                        // Routed to Spotflow (KES): its checkout, at the admin's own rate and fee
                        const routed = await providerRoutesService.providerFor("receive", currency, ycCountryFor(currency, asked) || null).catch(() => null);
                        price = await providerRateService.price("receive", currency, amount, ycCountryFor(currency, asked) || null, routed === "spotflow" ? "spotflow" : "fincra");
                    } catch (error: any) {
                        logger.warn("Fincra receive quote failed", { currency, error: error?.message });
                        throw errorResponseMessage.createError(503, `We couldn't get the ${currency}→NGN rate right now. Please try again in a few minutes.`, ErrorSeverity.MEDIUM, { code: "RATE_UNAVAILABLE" });
                    }
                    return this.sendSuccess(res, {
                        from: currency, to: "NGN", direction: "receive", amount,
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
                        /** Paid on Fincra's page: these methods, whole amounts */
                        checkout: true,
                        methods: FINCRA_CHECKOUT_METHODS[currency as keyof typeof FINCRA_CHECKOUT_METHODS],
                    });
                }
                const currency = this.currencyOf(req.query.currency ?? req.query.to);
                const amount = req.query.amount !== undefined ? parseFloat(String(req.query.amount)) : 1;
                if (!isFinite(amount) || amount <= 0) throw errorResponseMessage.createError(400, "amount must be a positive number", ErrorSeverity.LOW);
                const asked = typeof req.query.country === "string" && /^[A-Za-z]{2}$/.test(req.query.country) ? req.query.country.toUpperCase() : null;
                const provider = await this.sendProviderOf(currency, asked);
                let price: Awaited<ReturnType<typeof providerRateService.price>>;
                try {
                    price = provider === "spotflow"
                        // Spotflow (KES): the admin's own rate and fee, whole amounts
                        ? await providerRateService.price("send", currency, amount, null, "spotflow")
                        : await providerRateService.price("send", currency, amount, asked ? ycCountryFor(currency, asked) : null);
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
                    // Spotflow pays mobile money only
                    ways: provider === "spotflow" ? { momo: true, bank: false } : FINCRA_PAYOUT_WAYS[currency],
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
                const idempotencyKey = body.idempotencyKey || (req.headers["idempotency-key"] as string);
                // Fincra (or Spotflow when KES sends are routed there), or the route's backup if it refuses
                const provider = await this.sendProviderOf(currency, body.destination?.country);
                const transaction = await transactionLimitService.withUserLock(user.id, () =>
                    this.transactionService.sendThroughRoute(provider, { ...body, toCurrency: currency, idempotencyKey }, user.id));
                this.sendSuccess(res, { transaction, message: "Payment initiated successfully." }, 201);
            } catch (error) {
                next(error);
            }
        });

        // Top up the naira wallet by paying the currency yourself on Fincra's page (the app sends the user there)
        this.router.post("/collect", TransactionRateLimitMiddleware.checkTransactionRateLimit, async (req: Request, res: Response, next: NextFunction) => {
            try {
                const user = res.locals.user;
                const body = req.body ?? {};
                const currency = this.collectCurrencyOf(body.currency ?? body.fromCurrency);
                await featuresService.assertReceive(user, currency);
                const idempotencyKey = body.idempotencyKey || (req.headers["idempotency-key"] as string);
                // Routed to Spotflow (KES): its checkout page instead (mobile money)
                if ((await providerRoutesService.providerFor("receive", currency, body.country)) === "spotflow") {
                    const transaction = await transactionLimitService.withUserLock(user.id, () => this.transactionService.createSpotflowCollectionTransaction(currency, {
                        amount: Number(body.amount),
                        ...(intlPhone(body.payFrom?.number, currency, body.country) ? { payer: { phone: intlPhone(body.payFrom?.number, currency, body.country)! } } : {}),
                        topUp: true,
                        redirectUrl: `${config.FRONTEND_URL}/dashboard/user/wallet?topup=done`,
                        idempotencyKey,
                        reason: body.reason,
                        narration: body.narration,
                    }, user.id));
                    return this.sendSuccess(res, { transaction, message: "Continue on the payment page to pay." }, 201);
                }
                await providerRoutesService.assertPrimary("fincra", "receive", currency, body.country);
                const transaction = await transactionLimitService.withUserLock(user.id, () => this.transactionService.createFincraCollectionTransaction(currency, {
                    amount: Number(body.amount),
                    country: typeof body.country === "string" ? body.country : undefined,
                    // A saved mobile money number fills in Fincra's page
                    ...(intlPhone(body.payFrom?.number, currency, body.country) ? { payer: { phone: intlPhone(body.payFrom?.number, currency, body.country)! } } : {}),
                    topUp: true,
                    // Fincra sends the user back to their wallet once they've paid
                    redirectUrl: `${config.FRONTEND_URL}/dashboard/user/wallet?topup=done`,
                    idempotencyKey,
                    reason: body.reason,
                    narration: body.narration,
                }, user.id));
                this.sendSuccess(res, { transaction, message: "Continue on the payment page to pay." }, 201);
            } catch (error) {
                next(error);
            }
        });

        // How a Fincra receive stands (the app asks when the user comes back from the payment page)
        this.router.post("/poll-status/:transactionId", async (req: Request, res: Response, next: NextFunction) => {
            try {
                const view: any = await this.transactionService.findView(req.params.transactionId);
                const owner = typeof view?.user === "string" ? view.user : view?.user?.id;
                if (!view || owner !== res.locals.user.id) throw errorResponseMessage.resourceNotFound("Transaction");
                this.sendSuccess(res, await this.transactionService.pollGhsStatus(req.params.transactionId));
            } catch (error) {
                next(error);
            }
        });
    }
}

export default new FincraSendController().router;
