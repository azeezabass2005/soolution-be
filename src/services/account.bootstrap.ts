import accountRepository from '../repositories/account.repository';
import type { AccountType } from '../types/enums';
import {
    ACCOUNT_TYPE,
    SYSTEM_ACCOUNT_CODES,
    YC_CURRENCIES,
    ycCashAccountCode,
    ycPaymentInflightCode,
    ycCollectionInflightCode,
    OG_CURRENCIES,
    FINCRA_CURRENCIES,
    FINCRA_EXTRA_PAYOUT_CURRENCIES,
    FINCRA_EXTRA_COLLECT_CURRENCIES,
    fincraCashCode,
    spotflowCashCode,
    spotflowPayoutInflightCode,
    SPOTFLOW_PAYOUT_CURRENCIES,
    SPOTFLOW_COLLECT_CURRENCIES,
    fincraPayoutInflightCode,
    ogCashAccountCode,
    ogPaymentInflightCode,
    ogCollectionInflightCode,
} from '../common/constant';
import logger from '../utils/logger.utils';
import {
    WALLET_CURRENCIES,
    MANUAL_HOLD_CURRENCIES,
    fxPositionCode,
    manualPayoutPendingCode,
} from '../common/wallet.constants';

interface SystemAccountSpec {
    code: string;
    type: AccountType;
    currency: string;
    name: string;
    description: string;
}

/**
 * Build the deterministic list of system accounts the ledger requires. Per-user
 * wallet accounts (USER_WALLET_NGN:{userId}) are NOT bootstrapped here — they
 * are created on demand by WalletService.getOrCreateWallet.
 */
function buildSystemAccountList(): SystemAccountSpec[] {
    const accounts: SystemAccountSpec[] = [
        {
            code: SYSTEM_ACCOUNT_CODES.CASH_PAYSTACK_NGN,
            type: ACCOUNT_TYPE.ASSET,
            currency: 'NGN',
            name: 'Cash at Paystack (NGN)',
            description: 'Money sitting at Paystack (DVA balances and transfer reserves).',
        },
        {
            code: SYSTEM_ACCOUNT_CODES.USER_WALLETS_NGN_TOTAL,
            type: ACCOUNT_TYPE.LIABILITY,
            currency: 'NGN',
            name: 'User wallets — total NGN owed',
            description: 'Aggregate liability we owe end-users in NGN. Equal to sum of USER_WALLET_NGN:* balances.',
        },
        {
            code: SYSTEM_ACCOUNT_CODES.SUSPENSE_NGN,
            type: ACCOUNT_TYPE.LIABILITY,
            currency: 'NGN',
            name: 'Suspense — unmatched NGN',
            description: 'Incoming funds that could not be matched to a user. Cleared by manual attribution.',
        },
        {
            code: SYSTEM_ACCOUNT_CODES.FX_CONVERSION_NGN,
            type: ACCOUNT_TYPE.REVENUE,
            currency: 'NGN',
            name: 'FX conversion gain/loss (NGN)',
            description: 'Difference between what received GHS was booked at and the NGN the provider gave when it was converted. Credit: gain; debit: loss.',
        },
        {
            code: SYSTEM_ACCOUNT_CODES.FEES_NGN,
            type: ACCOUNT_TYPE.REVENUE,
            currency: 'NGN',
            name: 'Fees collected (NGN)',
            description: 'Platform fees collected on NGN transactions.',
        },
        {
            code: SYSTEM_ACCOUNT_CODES.PAYSTACK_TRANSFER_INFLIGHT_NGN,
            type: ACCOUNT_TYPE.ASSET,
            currency: 'NGN',
            name: 'Paystack transfers in flight (NGN)',
            description: 'Withdrawals initiated with Paystack but not yet settled to recipient.',
        },
        {
            code: SYSTEM_ACCOUNT_CODES.REVERSAL_CLEARING_NGN,
            type: ACCOUNT_TYPE.LIABILITY,
            currency: 'NGN',
            name: 'Reversal clearing (NGN)',
            description: 'Short-lived account used during reversal flows.',
        },
        {
            code: SYSTEM_ACCOUNT_CODES.YC_FLOAT_NGN,
            type: ACCOUNT_TYPE.ASSET,
            currency: 'NGN',
            name: 'YellowCard float (NGN equivalent)',
            description: 'Aggregate NGN value sitting at YellowCard for outbound payments and pending collections.',
        },
    ];

    // Per-currency YellowCard accounts: cash + payment-in-flight + collection-in-flight.
    for (const currency of YC_CURRENCIES) {
        accounts.push({
            code: ycCashAccountCode(currency),
            type: ACCOUNT_TYPE.ASSET,
            currency,
            name: `Cash at YellowCard (${currency})`,
            description: `${currency} balance held at YellowCard for the corresponding rail.`,
        });
        accounts.push({
            code: ycPaymentInflightCode(currency),
            type: ACCOUNT_TYPE.ASSET,
            currency,
            name: `YellowCard payments in flight (${currency})`,
            description: `Outbound ${currency} payments awaiting webhook confirmation.`,
        });
        accounts.push({
            code: ycCollectionInflightCode(currency),
            type: ACCOUNT_TYPE.ASSET,
            currency,
            name: `YellowCard collections in flight (${currency})`,
            description: `Inbound ${currency} collections awaiting deposit settlement.`,
        });
    }

    // Fincra: cash per currency (NGN deposits, GHS payment links) and payouts in flight
    for (const currency of FINCRA_CURRENCIES) {
        accounts.push({
            code: fincraCashCode(currency),
            type: ACCOUNT_TYPE.ASSET,
            currency,
            name: `Cash at Fincra (${currency})`,
            description: currency === 'NGN'
                ? 'NGN held at Fincra: virtual-account deposits in, withdrawals and GHS payouts out.'
                : `${currency} held at Fincra from payment links, booked at its NGN value.`,
        });
        accounts.push({
            code: fincraPayoutInflightCode(currency),
            type: ACCOUNT_TYPE.ASSET,
            currency,
            name: `Fincra payouts in flight (${currency})`,
            description: `${currency} payouts sent to Fincra and awaiting its webhook (booked in NGN).`,
        });
    }

    // Fincra payouts in other currencies (when an admin routes them to Fincra): paid from the
    // NGN balance, so only an in-flight account each (booked in NGN, like GHS)
    for (const currency of FINCRA_EXTRA_PAYOUT_CURRENCIES) {
        accounts.push({
            code: fincraPayoutInflightCode(currency),
            type: ACCOUNT_TYPE.ASSET,
            currency,
            name: `Fincra payouts in flight (${currency})`,
            description: `${currency} payouts sent to Fincra and awaiting its webhook (booked in NGN).`,
        });
    }

    // Fincra collections in other currencies (its checkout), held until converted to naira
    for (const currency of FINCRA_EXTRA_COLLECT_CURRENCIES) {
        accounts.push({
            code: fincraCashCode(currency),
            type: ACCOUNT_TYPE.ASSET,
            currency,
            name: `Fincra ${currency} balance`,
            description: `${currency} paid in through Fincra's checkout, waiting to be converted to naira (booked at NGN value).`,
        });
    }

    // Spotflow: GHS paid into one-time bank accounts
    for (const currency of SPOTFLOW_COLLECT_CURRENCIES) {
        accounts.push({
            code: spotflowCashCode(currency),
            type: ACCOUNT_TYPE.ASSET,
            currency,
            name: `Cash at Spotflow (${currency})`,
            description: `${currency} paid into one-time bank accounts, booked at its NGN value.`,
        });
    }

    // Spotflow payouts (KES sends) sent but not yet confirmed
    for (const currency of SPOTFLOW_PAYOUT_CURRENCIES) {
        accounts.push({
            code: spotflowPayoutInflightCode(currency),
            type: ACCOUNT_TYPE.ASSET,
            currency,
            name: `Spotflow payouts in flight (${currency})`,
            description: `Outbound ${currency} payouts sent to Spotflow, awaiting confirmation (booked at NGN value).`,
        });
    }

    // OGateway accounts (Ghana only, for now): cash + payment-in-flight + collection-in-flight.
    for (const currency of OG_CURRENCIES) {
        accounts.push({
            code: ogCashAccountCode(currency),
            type: ACCOUNT_TYPE.ASSET,
            currency,
            name: `Cash at OGateway (${currency})`,
            description: `${currency} balance held at OGateway for the corresponding rail.`,
        });
        accounts.push({
            code: ogPaymentInflightCode(currency),
            type: ACCOUNT_TYPE.ASSET,
            currency,
            name: `OGateway payments in flight (${currency})`,
            description: `Outbound ${currency} payments awaiting OGateway webhook confirmation.`,
        });
        accounts.push({
            code: ogCollectionInflightCode(currency),
            type: ACCOUNT_TYPE.ASSET,
            currency,
            name: `OGateway collections in flight (${currency})`,
            description: `Inbound ${currency} collections awaiting OGateway settlement.`,
        });
    }

    // Multi-currency wallets: the platform's net position per currency, and
    // wallet money waiting for ops to make a manual payout.
    for (const currency of WALLET_CURRENCIES) {
        accounts.push({
            code: fxPositionCode(currency),
            type: ACCOUNT_TYPE.LIABILITY,
            currency,
            name: `FX position (${currency})`,
            description: `Net ${currency} from wallet exchanges. Credit: ${currency} taken in; debit: ${currency} owed to users that treasury must source. Sends from ${currency} wallets close it.`,
        });
    }
    for (const currency of MANUAL_HOLD_CURRENCIES) {
        accounts.push({
            code: manualPayoutPendingCode(currency),
            type: ACCOUNT_TYPE.LIABILITY,
            currency,
            name: `Manual payouts pending (${currency})`,
            description: `${currency} taken from user wallets for manual payouts that ops hasn't completed. Cleared on completion, returned to the wallet on rejection.`,
        });
    }

    return accounts;
}

/**
 * Idempotent: creates any missing system accounts but never overwrites the
 * balance of an existing account. Safe to call on every boot.
 */
export async function bootstrapSystemAccounts(): Promise<{ created: number; existing: number }> {
    const specs = buildSystemAccountList();
    let created = 0;
    let existing = 0;

    for (const spec of specs) {
        const wasCreated = await accountRepository.createIfMissing({ ...spec, isSystem: true, balance: 0 });
        if (wasCreated) created += 1;
        else existing += 1;
    }

    logger.info('System ledger accounts bootstrapped', {
        created,
        existing,
        total: specs.length,
    });

    return { created, existing };
}
