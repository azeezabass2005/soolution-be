import featuresService from "../../../services/features.service";
import BaseController from "../base-controller";
import currencyAccessService from "../../../services/currency-access.service";
import ycRateService, { isYellowCardCurrency } from "../../../services/yc-rate.service";
import TransactionService from "../../../services/transaction.service";
import yellowCardService from "../../../services/yellowcard.service";
import { CURRENCY_COUNTRY } from "../../../common/payment-link.constants";
import { routeIsOff } from "../../../common/operations";
import providerRoutesService from "../../../services/provider-routes.service";
import errorResponseMessage, { ErrorSeverity } from "../../../common/messages/error-response-message";
import platformSettingsService from "../../../services/platform-settings.service";
import { Request, Response, NextFunction } from "express";
import { validateCreateYellowCardTransaction } from "../../../validators/z-yellowcard-transaction";
import TransactionRateLimitMiddleware from "../../../middlewares/transaction-rate-limit.middleware";

import transactionLimitService from "../../../services/transaction-limit.service";
class YellowCardTransactionController extends BaseController {

    private transactionService: TransactionService;

    constructor() {
        super();
        this.transactionService = new TransactionService();
        this.setupRoutes();
    }

    protected setupRoutes() {
        // Create a new YellowCard automatic payment
        this.router.post(
            "/",
            TransactionRateLimitMiddleware.checkTransactionRateLimit,
            validateCreateYellowCardTransaction,
            this.createTransaction.bind(this)
        );

        // What YellowCard supports for a currency: send/receive, limits and channel types (bank, momo)
        this.router.get("/country-config", this.getCountryConfig.bind(this));

        // Currencies available to send and receive on the configured routes
        this.router.get("/currencies", this.getCurrencies.bind(this));

        // Get YellowCard networks for a country
        this.router.get("/networks", this.getNetworks.bind(this));

        // Get YellowCard exchange rates
        this.router.get("/rates", this.getRates.bind(this));

        // Markup-adjusted quote for a specific pair (UI uses this to render
        // the same rate/fee breakdown the backend will book against).
        this.router.get("/quote", this.getQuote.bind(this));

        // Resolve a bank account before sending payment
        this.router.post("/resolve-bank", this.resolveBankAccount.bind(this));

        // Resolve a mobile money account before sending payment
        this.router.post("/resolve-momo", this.resolveMobileMoneyAccount.bind(this));

        // Lookup a YellowCard transaction status by our reference
        this.router.get("/status/:sequenceId", this.lookupTransactionStatus.bind(this));

        // Poll and sync payment status from YellowCard (used when webhooks aren't available)
        this.router.post("/poll-status/:transactionId", this.pollAndSyncStatus.bind(this));

        // Create a YellowCard collection (receive money)
        this.router.post(
            "/collect",
            TransactionRateLimitMiddleware.checkTransactionRateLimit,
            this.createCollectionTransaction.bind(this)
        );

        // Poll and sync collection status
        this.router.post("/poll-collection-status/:transactionId", this.pollCollectionStatus.bind(this));
    }

    private async createTransaction(req: Request, res: Response, next: NextFunction) {
        try {
            const user = res.locals.user;

            const idempotencyKey = req.body.idempotencyKey || req.headers["idempotency-key"] as string;

            // YellowCard, or the route's backup if YellowCard refuses it (the user just sees it in progress)
            const transaction = await transactionLimitService.withUserLock(user.id, () => this.transactionService.sendThroughRoute(
                "yellowcard",
                { ...req.body, idempotencyKey },
                user.id,
                req.ip,
                req.headers["user-agent"]
            ));

            return this.sendSuccess(res, {
                transaction,
                message: "Payment initiated successfully.",
            }, 201);
        } catch (error: any) {
            return next(error);
        }
    }

    private async getCountryConfig(req: Request, res: Response, next: NextFunction) {
        try {
            const currency = String(req.query.currency || "").toUpperCase();
            const country = String(req.query.country || CURRENCY_COUNTRY[currency] || "").toUpperCase();
            if (!/^[A-Z]{3}$/.test(currency) || !/^[A-Z]{2}$/.test(country)) {
                throw errorResponseMessage.createError(400, "Choose a supported currency", ErrorSeverity.LOW);
            }
            const countryConfig = await yellowCardService.getCountryConfig(country, currency);
            return this.sendSuccess(res, countryConfig);
        } catch (error: any) {
            return next(error);
        }
    }

    private async getCurrencies(_req: Request, res: Response, next: NextFunction) {
        try {
            // Currencies turned off for this user (or everyone) aren't offered; `off` lets the app hide GHS and RMB too
            // Sending to / receiving these currencies can also be off or beta-only for this user
            const user = res.locals.user;
            const [flow, off, greyed, canSend, canReceive] = await Promise.all([
                yellowCardService.flowCurrencies(),
                currencyAccessService.offFor(user?.id),
                currencyAccessService.greyed(),
                featuresService.has("african_sends", user ?? {}),
                featuresService.has("african_receives", user ?? {}),
            ]);
            const { available, viaYellowCard } = await providerRoutesService.availableMarkets(flow.markets);
            const forUser = (markets: typeof flow.markets) => {
                // Greyed-out routes leave the usable lists too; the app shows them as unavailable from `greyed`
                const usable = (way: "send" | "receive", currency: string, country?: string | null) => !routeIsOff(off, way, currency, country) && !routeIsOff(greyed, way, currency, country);
                const send = markets.send.filter(({ currency, country }) => (canSend || !featuresService.sendFeatureFor(currency)) && usable("send", currency, country));
                const receive = markets.receive.filter(({ currency, country }) => (canReceive || !featuresService.receiveFeatureFor(currency)) && usable("receive", currency, country));
                return {
                    send: [...new Set(send.map(({ currency }) => currency))],
                    receive: [...new Set(receive.map(({ currency }) => currency))],
                    markets: { send, receive },
                };
            };
            return this.sendSuccess(res, {
                ...forUser(viaYellowCard),
                unavailable: flow.unavailable,
                available: forUser(available),
                off: [...off],
                /** Routes shown greyed out ("Unavailable right now"): same keys as `off` */
                greyed: [...greyed],
            });
        } catch (error: any) {
            return next(error);
        }
    }

    private async getNetworks(req: Request, res: Response, next: NextFunction) {
        try {
            const country = req.query.country as string | undefined;
            const networks = await yellowCardService.getNetworks(country);
            return this.sendSuccess(res, networks);
        } catch (error: any) {
            return next(error);
        }
    }

    private async getRates(req: Request, res: Response, next: NextFunction) {
        try {
            const rates = await yellowCardService.getRates();
            return this.sendSuccess(res, rates);
        } catch (error: any) {
            return next(error);
        }
    }

    /**
     * Markup-adjusted single-pair quote with the fee preview.
     *
     * Query params:
     *   - from: source currency code (required)
     *   - to:   destination currency code (required)
     *   - direction: 'send' | 'receive' (required; matches the flow the user
     *     is in so the markup is applied with the right sign)
     *   - amount?: optional, defaults to 1 — used to compute convertedAmount
     *     and feeAmount for the breakdown
     */
    private async getQuote(req: Request, res: Response, next: NextFunction) {
        try {
            const from = String(req.query.from || "").toUpperCase();
            const to = String(req.query.to || "").toUpperCase();
            const directionRaw = String(req.query.direction || "send").toLowerCase();
            const direction = (directionRaw === 'receive' ? 'receive' : 'send') as 'send' | 'receive';
            const amount = req.query.amount !== undefined ? parseFloat(String(req.query.amount)) : 1;

            if (!from || !to || from === to) {
                return next({ response_code: 400, message: "from and to are required and must differ" });
            }
            if (!isFinite(amount) || amount <= 0) {
                return next({ response_code: 400, message: "amount must be a positive number" });
            }

            // A YellowCard currency against naira: the pair's own price (same as what's charged)
            const foreign = from === 'NGN' ? to : to === 'NGN' ? from : null;
            if (foreign && isYellowCardCurrency(foreign)) {
                // A CFA country's own pricing when one is asked for (e.g. ?country=BF)
                const country = typeof req.query.country === "string" && /^[A-Za-z]{2}$/.test(req.query.country) ? req.query.country.toUpperCase() : undefined;
                const price = await ycRateService.price(direction, foreign, amount, country);
                return this.sendSuccess(res, {
                    from, to, direction, amount,
                    providerRate: price.providerRate,
                    userRate: price.userRate,
                    rate: price.userRate,
                    convertedAmount: price.subtotalNgn,
                    feeAmount: price.feeAmount,
                    // The fee in the foreign currency too, so it can show in both
                    feeInCurrency: price.feeInCurrency,
                    feeCurrency: foreign,
                    feePercent: price.feePercent,
                    providerFeePercent: price.providerFeePercent,
                    totalAmount: price.totalNgn,
                    limits: price.limits,
                });
            }

            const providerRate = await yellowCardService.getImpliedRate(from, to, direction);
            const userRate = await platformSettingsService.applyRateMarkup(providerRate, direction);
            const convertedAmount = Math.round(amount * userRate * 100) / 100;

            // For YC the NGN-denominated side is always the platform side. Fee
            // base = whichever leg is in NGN (or convertedAmount if neither is).
            const feeBase = from === 'NGN' ? amount : (to === 'NGN' ? convertedAmount : convertedAmount);
            const { feeAmount, feePercent, providerFeePercent } = await platformSettingsService.computeFee('yellowcard', feeBase);

            const totalAmount = direction === 'send'
                ? Math.round((convertedAmount + feeAmount) * 100) / 100
                : Math.round((convertedAmount - feeAmount) * 100) / 100;

            return this.sendSuccess(res, {
                from,
                to,
                direction,
                amount,
                providerRate,
                userRate,
                rate: userRate,
                convertedAmount,
                feeAmount,
                feePercent,
                providerFeePercent,
                totalAmount,
            });
        } catch (error: any) {
            return next(error);
        }
    }

    private async resolveBankAccount(req: Request, res: Response, next: NextFunction) {
        try {
            const { accountNumber, networkId, country } = req.body;
            if (!accountNumber || !networkId || !country) {
                return next({
                    response_code: 400,
                    message: "accountNumber, networkId, and country are required",
                });
            }
            const result = await yellowCardService.resolveBankAccount(accountNumber, networkId, country);
            return this.sendSuccess(res, result);
        } catch (error: any) {
            return next(error);
        }
    }

    private async resolveMobileMoneyAccount(req: Request, res: Response, next: NextFunction) {
        try {
            const { accountNumber, networkId, country } = req.body;
            if (!accountNumber || !networkId || !country) {
                return next({
                    response_code: 400,
                    message: "accountNumber, networkId, and country are required",
                });
            }
            const result = await yellowCardService.resolveMobileMoneyAccount(accountNumber, networkId, country);
            return this.sendSuccess(res, result);
        } catch (error: any) {
            return next(error);
        }
    }

    private async lookupTransactionStatus(req: Request, res: Response, next: NextFunction) {
        try {
            const { sequenceId } = req.params;
            const paymentResult = await yellowCardService.lookupPaymentBySequenceId(sequenceId);
            return this.sendSuccess(res, { payment: paymentResult });
        } catch (error: any) {
            return next(error);
        }
    }

    /**
     * Poll YellowCard for the current payment status and sync it to our local transaction.
     * This is used when webhooks aren't available (e.g. localhost development).
     */
    /** Only the transaction's owner can check it (anyone else gets "not found") */
    private async assertOwn(transactionId: string, res: Response) {
        const view: any = await this.transactionService.findView(transactionId);
        const owner = typeof view?.user === "string" ? view.user : view?.user?.id;
        if (!view || owner !== res.locals.user?.id) throw errorResponseMessage.resourceNotFound("Transaction");
    }

    private async pollAndSyncStatus(req: Request, res: Response, next: NextFunction) {
        try {
            const { transactionId } = req.params;
            await this.assertOwn(transactionId, res);
            const result = await this.transactionService.pollYellowCardStatus(transactionId);
            return this.sendSuccess(res, result);
        } catch (error: any) {
            return next(error);
        }
    }

    private async createCollectionTransaction(req: Request, res: Response, next: NextFunction) {
        try {
            const user = res.locals.user;
            const idempotencyKey = req.body.idempotencyKey || req.headers["idempotency-key"] as string;

            // YellowCard, or the route's backup if YellowCard refuses it (a Fincra backup answers with its payment page)
            const transaction = await transactionLimitService.withUserLock(user.id, () => this.transactionService.collectThroughRoute(
                "yellowcard",
                { ...req.body, idempotencyKey },
                user.id,
            ));

            return this.sendSuccess(res, {
                transaction,
                message: "Collection request initiated. The sender will receive payment instructions.",
            }, 201);
        } catch (error: any) {
            return next(error);
        }
    }

    private async pollCollectionStatus(req: Request, res: Response, next: NextFunction) {
        try {
            const { transactionId } = req.params;
            await this.assertOwn(transactionId, res);
            const result = await this.transactionService.pollYellowCardCollectionStatus(transactionId);
            return this.sendSuccess(res, result);
        } catch (error: any) {
            return next(error);
        }
    }

}

export default new YellowCardTransactionController().router;
