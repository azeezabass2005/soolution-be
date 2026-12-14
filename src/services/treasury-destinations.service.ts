import platformSettingsService from "./platform-settings.service";
import type { SavedTarget } from "./treasury-moves.service";

/**
 * Where Treasury money can be sent: our bank (profit), the whitelisted
 * wallets (YellowCard withdrawals) and the top-up addresses. A super admin
 * changes them straight away; anyone else's change waits for one
 * (treasury_change_requests), and this applies it once approved.
 */
export async function applySavedDestination(target: SavedTarget, value: any, by: string) {
    const treasury =
        target === "payout_bank" ? { payoutBank: value ?? null }
        : target === "yc_withdraw_addresses" ? { withdrawAddresses: value?.addresses, ...(value?.registrationNumber !== undefined ? { registrationNumber: value.registrationNumber } : {}) }
        : { topUpAddresses: value?.addresses };
    await platformSettingsService.updateSettings({ operations: { treasury } } as any, by);
    const t = (await platformSettingsService.getOperations()).treasury;
    return {
        payoutBank: t.payoutBank ?? null,
        withdrawAddresses: t.withdrawAddresses ?? [],
        registrationNumber: t.registrationNumber ?? "",
        addresses: t.topUpAddresses,
    };
}

export const SAVED_TARGET_LABEL: Record<SavedTarget, string> = {
    payout_bank: "Our bank account",
    yc_withdraw_addresses: "Whitelisted withdrawal wallets",
    yc_topup_addresses: "Top-up addresses",
};
