import { Request, Response, NextFunction } from "express";
import BaseController from "../base-controller";
import TransactionService from "../../../services/transaction.service";
import transactionLimitService from "../../../services/transaction-limit.service";
import providerRateService from "../../../services/provider-rate.service";
import featuresService from "../../../services/features.service";
import TransactionRateLimitMiddleware from "../../../middlewares/transaction-rate-limit.middleware";
import { validateCreateYellowCardTransaction } from "../../../validators/z-yellowcard-transaction";
import { OGATEWAY_WAYS } from "../../../services/ogateway.service";
import errorResponseMessage, { ErrorSeverity } from "../../../common/messages/error-response-message";
import logger from "../../../utils/logger.utils";

/**
 * Sends and receives through OGateway (GHS and KES by mobile money) when an
 * admin routes a currency there. Same request and quote shapes as
 * YellowCard's, so the app uses one form and only switches the endpoint.
 * (The older /ogateway and /ghs paths are Fincra's GHS flow.)
 */
class OGatewayPaymentsController extends BaseController {
    private transactionService = new TransactionService();

    constructor() {
        super();
        this.setupRoutes();
    }

    private currencyOf(raw: unknown): string {
        const currency = String(raw ?? "").toUpperCase();
        if (!OGATEWAY_WAYS[currency]) throw errorResponseMessage.createError(400, "This currency isn't available this way", ErrorSeverity.LOW);
        return currency;
    }

    private handle(fn: (req: Request, res: Response) => Promise<unknown>, status = 200) {
        return async (req: Request, res: Response, next: NextFunction) => {
            try {
                this.sendSuccess(res, await fn(req, res), status);
            } catch (error) {
                next(error);
            }
        };
    }

    protected setupRoutes(): void {
        // The price of sending or receiving `amount` (in the currency), same shape as YellowCard's /quote
        this.router.get("/quote", this.handle(async (req) => {
            const direction = req.query.direction === "receive" ? "receive" : "send";
            const currency = this.currencyOf(req.query.currency ?? (direction === "send" ? req.query.to : req.query.from));
            const amount = req.query.amount !== undefined ? parseFloat(String(req.query.amount)) : 1;
            if (!isFinite(amount) || amount <= 0) throw errorResponseMessage.createError(400, "amount must be a positive number", ErrorSeverity.LOW);
            let price: Awaited<ReturnType<typeof providerRateService.price>>;
            try {
                price = await providerRateService.price(direction, currency, amount, null, "ogateway");
            } catch (error: any) {
                logger.warn("OGateway quote failed", { currency, direction, error: error?.message });
                throw errorResponseMessage.createError(503, `We couldn't get the ${currency} rate right now. Please try again in a few minutes.`, ErrorSeverity.MEDIUM, { code: "RATE_UNAVAILABLE" });
            }
            return {
                from: direction === "send" ? "NGN" : currency, to: direction === "send" ? currency : "NGN", direction, amount,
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
                ways: OGATEWAY_WAYS[currency],
            };
        }));

        // Send: the same body as YellowCard's send (destination.network is the mobile money network)
        this.router.post("/", TransactionRateLimitMiddleware.checkTransactionRateLimit, validateCreateYellowCardTransaction, this.handle(async (req, res) => {
            const user = res.locals.user;
            const body = req.body ?? {};
            const currency = this.currencyOf(body.toCurrency);
            const feature = featuresService.sendFeatureFor(currency);
            if (feature) await featuresService.assert(feature, user);
            const idempotencyKey = body.idempotencyKey || (req.headers["idempotency-key"] as string);
            // OGateway, or the route's backup if OGateway refuses it
            const transaction = await transactionLimitService.withUserLock(user.id, () =>
                this.transactionService.sendThroughRoute("ogateway", { ...body, toCurrency: currency, idempotencyKey }, user.id));
            return { transaction, message: "Payment initiated successfully." };
        }, 201));

        // Receive: the same body as YellowCard's collect (destination = the payer's mobile money)
        this.router.post("/collect", TransactionRateLimitMiddleware.checkTransactionRateLimit, this.handle(async (req, res) => {
            const user = res.locals.user;
            const body = req.body ?? {};
            const currency = this.currencyOf(body.fromCurrency);
            await featuresService.assertReceive(user, currency);
            const idempotencyKey = body.idempotencyKey || (req.headers["idempotency-key"] as string);
            const transaction = await transactionLimitService.withUserLock(user.id, () =>
                this.transactionService.collectThroughRoute("ogateway", { ...body, fromCurrency: currency, idempotencyKey }, user.id));
            return { transaction, message: "Payment request sent. The payer approves it on their phone." };
        }, 201));

        // How a payment stands (the app asks while it waits)
        this.router.post("/poll-status/:transactionId", this.handle(async (req, res) => {
            const view: any = await this.transactionService.findView(req.params.transactionId);
            const owner = typeof view?.user === "string" ? view.user : view?.user?.id;
            if (!view || owner !== res.locals.user.id) throw errorResponseMessage.resourceNotFound("Transaction");
            return this.transactionService.pollOGatewayStatus(req.params.transactionId);
        }));
    }
}

export default new OGatewayPaymentsController().router;
