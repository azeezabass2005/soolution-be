import fincraService from "./fincra.service";
import { adjustUserRate } from "../common/user-rates";
import ogatewayService from "./ogateway.service";
import platformSettingsService, { type RateDirection } from "./platform-settings.service";
import { NO_LIMITS, applyFeeRule, applyRateRule, limitProblem, rulesForAmount, type TxLimits } from "../common/pricing";
import { pairFees } from "./ghs-rate.service";

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Providers priced here (YellowCard has its own, through USD: yc-rate.service) */
export type RatedProvider = "fincra" | "ogateway" | "spotflow";

export class ManualRateMissingError extends Error {}

/** The pricing pair for a currency: sends NGN-KES, receives KES-NGN */
export const fincraPair = (direction: RateDirection, currency: string) =>
    direction === "send" ? `NGN-${currency.toUpperCase()}` : `${currency.toUpperCase()}-NGN`;

export interface FincraPrice {
    direction: RateDirection;
    currency: string;
    /** Sent to the recipient (send) or paid by the payer (receive), in `currency` */
    amount: number;
    providerRate: number;
    /** NGN per 1 unit after the admin's rate buffer */
    userRate: number;
    subtotalNgn: number;
    providerFee: number;
    platformFee: number;
    /** The whole fee in NGN */
    feeAmount: number;
    /** The fee in the currency it's set in (feeCurrency) */
    feeInFeeCurrency: number;
    feeCurrency: string;
    feePercent: number;
    /** send: what the user pays; receive: what the user gets */
    totalNgn: number;
    limits: TxLimits;
}

export class FincraLimitError extends Error {
    readonly code = "TX_LIMIT";
}

/**
 * Prices for what Fincra and OGateway move: the provider's rate with the
 * admin's buffer and fees for the pair (that provider's own price, e.g.
 * NGN-KES@f, first). GHS's Fincra prices come from here too.
 */
class ProviderRateService {
    private rules(direction: RateDirection, currency: string, country: string | null | undefined, provider: RatedProvider) {
        return platformSettingsService.pairPricing(direction, fincraPair(direction, currency), country ?? null, provider);
    }

    async limits(direction: RateDirection, currency: string, country?: string | null, provider: RatedProvider = "fincra"): Promise<TxLimits> {
        return (await this.rules(direction, currency, country, provider))?.limits ?? { ...NO_LIMITS };
    }

    async assertWithinLimits(direction: RateDirection, currency: string, amount: number, country?: string | null, provider: RatedProvider = "fincra"): Promise<void> {
        const problem = limitProblem(await this.limits(direction, currency, country, provider), amount, currency.toUpperCase());
        if (problem) throw new FincraLimitError(problem);
    }

    /** The provider's own NGN per unit, before our buffer */
    private async providerRate(provider: RatedProvider, direction: RateDirection, currency: string): Promise<number> {
        if (provider === "ogateway") return ogatewayService.ngnPerUnit(currency, direction);
        if (provider === "spotflow") throw new ManualRateMissingError("priced by hand");
        // Fincra: GHS keeps its own rate call (both ways); the rest are priced per unit
        return currency === "GHS" ? fincraService.ngnPerGhs(direction) : fincraService.ngnPerUnit(currency, direction);
    }

    /** Spotflow: the admin's own rate and fee (it doesn't exchange); limits still come from the pair's pricing */
    private async manualPrice(direction: RateDirection, cur: string, amount: number, country?: string | null): Promise<FincraPrice> {
        const set = (await platformSettingsService.getOperations()).spotflowRates?.[cur]?.[direction];
        if (!set || !(set.rate > 0)) throw new ManualRateMissingError(`Spotflow's ${cur} ${direction} rate isn't set`);
        const userRate = adjustUserRate(set.rate, direction, cur, country);
        const subtotalNgn = round2(amount * userRate);
        const fee = round2(Math.min(applyFeeRule(set.fee, subtotalNgn), subtotalNgn));
        return {
            direction, currency: cur, amount,
            providerRate: set.rate, userRate,
            subtotalNgn, providerFee: 0, platformFee: fee, feeAmount: fee,
            // Shown in the currency moved (KES), as the other routes show it; the naira charged is feeAmount
            feeInFeeCurrency: round2(fee / userRate), feeCurrency: cur,
            feePercent: subtotalNgn > 0 ? Math.round((fee / subtotalNgn) * 100 * 10_000) / 10_000 : 0,
            totalNgn: direction === "send" ? round2(subtotalNgn + fee) : round2(subtotalNgn - fee),
            limits: (await this.rules(direction, cur, country, "spotflow"))?.limits ?? { ...NO_LIMITS },
        };
    }

    async price(direction: RateDirection, currency: string, amount: number, country?: string | null, provider: RatedProvider = "fincra"): Promise<FincraPrice> {
        const cur = currency.toUpperCase();
        if (provider === "spotflow") return this.manualPrice(direction, cur, amount, country);
        const providerRate = await this.providerRate(provider, direction, cur);
        // The admin's band for this amount, if there is one (its fees, and its buffer when set)
        const rules = rulesForAmount(await this.rules(direction, cur, country, provider), amount);
        const userRate = adjustUserRate(applyRateRule(rules?.rate, providerRate, direction), direction, cur, country);
        const fees = pairFees(rules, amount, userRate);
        return {
            direction,
            currency: cur,
            amount,
            providerRate,
            userRate,
            subtotalNgn: fees.subtotalNgn,
            providerFee: fees.providerFee,
            platformFee: fees.platformFee,
            feeAmount: fees.total,
            feeInFeeCurrency: fees.inFeeCurrency,
            feeCurrency: fees.feeCurrency,
            feePercent: fees.subtotalNgn > 0 ? Math.round((fees.total / fees.subtotalNgn) * 100 * 10_000) / 10_000 : 0,
            totalNgn: direction === "send" ? round2(fees.subtotalNgn + fees.total) : round2(fees.subtotalNgn - fees.total),
            limits: rules?.limits ?? { ...NO_LIMITS },
        };
    }
}

export default new ProviderRateService();
