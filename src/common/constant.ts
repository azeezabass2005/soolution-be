export const MODEL_NAME = {
    USER: "UserModel",
    POST: "PostModel",
    REFRESH_TOKEN: "RefreshTokenModel",
    TAG: "TagModel",
    EXCHANGE_RATE: "ExchangeRateModel",
    PARTNER: "PartnerModel",
    TRANSACTION: "TransactionModel",
    TRANSACTION_DETAIL: "Transaction DetailModel",
    BANK_ACCOUNT_DETAIL: "BankAccountDetailModel",
    VERIFICATION: "VerificationModel",
    IDEMPOTENCY_KEY: "IdempotencyKeyModel",
    AUDIT_LOG: "AuditLogModel",
    WALLET: "WalletModel",
    WALLET_TRANSACTION: "WalletTransactionModel",
    ACCOUNT: "AccountModel",
    JOURNAL_ENTRY: "JournalEntryModel",
    WEBHOOK_EVENT: "WebhookEventModel",
    RECONCILIATION_REPORT: "ReconciliationReportModel",
    LEDGER_ALERT: "LedgerAlertModel",
    PLATFORM_SETTINGS: "PlatformSettingsModel",
    KYC_APPLICATION: "KycApplicationModel",
    TRANSACTION_LIMIT_LOCK: "TransactionLimitLockModel",
    BENEFICIARY: "BeneficiaryModel",
    FX_QUOTE: "FxQuoteModel",
    PAYMENT_LINK: "PaymentLinkModel",
}

// ===================== LEDGER / CHART OF ACCOUNTS =====================
// Account types follow standard accounting convention.
// Direction semantics for the journal:
//   - asset/expense  → debit increases the balance
//   - liability/equity/revenue → credit increases the balance
export const ACCOUNT_TYPE = {
    ASSET: 'asset',
    LIABILITY: 'liability',
    EQUITY: 'equity',
    REVENUE: 'revenue',
    EXPENSE: 'expense',
} as const;

export const ACCOUNT_STATUS = {
    ACTIVE: 'active',
    FROZEN: 'frozen',
} as const;

export const JOURNAL_DIRECTION = {
    DEBIT: 'debit',
    CREDIT: 'credit',
} as const;

export const JOURNAL_SOURCE = {
    FUNDING: 'funding',
    WITHDRAWAL: 'withdrawal',
    YC_SEND: 'yc_send',
    YC_COLLECT: 'yc_collect',
    OG_SEND: 'og_send',
    OG_COLLECT: 'og_collect',
    FINCRA_SEND: 'fincra_send',
    FINCRA_COLLECT: 'fincra_collect',
    SPOTFLOW_COLLECT: 'spotflow_collect',
    SPOTFLOW_SEND: 'spotflow_send',
    FEE: 'fee',
    REVERSAL: 'reversal',
    MANUAL_ATTRIBUTION: 'manual_attribution',
    FX: 'fx',
    MANUAL_PAYOUT: 'manual_payout',
    FX_CONVERSION: 'fx_conversion',
} as const;

// Fixed system account codes. Per-user wallet accounts use the dynamic
// pattern USER_WALLET_NGN:{userId} and are created on demand.
//
// Currency policy for this slice: every journal posting is in NGN. Cross-
// currency destinations (YC sends to KES/GHS/etc.) are tracked at NGN-equivalent
// in YC_FLOAT_NGN; the destination-currency amount is preserved on the
// transaction record (with lockedRate) for reporting. Per-currency YC accounts
// (ycCashAccountCode, etc.) remain in the chart of accounts for a future FX
// refactor but are not posted to today.
export const SYSTEM_ACCOUNT_CODES = {
    CASH_PAYSTACK_NGN: 'CASH_PAYSTACK_NGN',
    USER_WALLETS_NGN_TOTAL: 'USER_WALLETS_NGN_TOTAL',
    SUSPENSE_NGN: 'SUSPENSE_NGN',
    FEES_NGN: 'FEES_NGN',
    /** Gain (credit) or loss (debit) when received GHS is converted to NGN at the provider */
    FX_CONVERSION_NGN: 'FX_CONVERSION_NGN',
    PAYSTACK_TRANSFER_INFLIGHT_NGN: 'PAYSTACK_TRANSFER_INFLIGHT_NGN',
    REVERSAL_CLEARING_NGN: 'REVERSAL_CLEARING_NGN',
    YC_FLOAT_NGN: 'YC_FLOAT_NGN',
} as const;

// Currencies supported on the YellowCard rail. Per-currency CASH and INFLIGHT
// accounts are derived from this list at bootstrap time.
export const YC_CURRENCIES = [
    'NGN', 'GHS', 'KES', 'ZAR', 'TZS', 'UGX',
    'XOF', 'XAF', 'RWF', 'BWP', 'ZMW', 'MWK', 'CDF',
] as const;

export const userWalletAccountCode = (userId: string, currency: string = 'NGN'): string =>
    `USER_WALLET_${currency}:${userId}`;
export const ycCashAccountCode = (currency: string): string => `CASH_YELLOWCARD_${currency}`;
export const ycPaymentInflightCode = (currency: string): string => `YC_PAYMENT_INFLIGHT_${currency}`;
export const ycCollectionInflightCode = (currency: string): string => `YC_COLLECTION_INFLIGHT_${currency}`;

// OGateway account codes (Ghana instant send + receive only, for now).
/** OGateway pays out and collects these from our prefunded wallets there */
export const OG_CURRENCIES = ['GHS', 'KES'] as const;
export const ogCashAccountCode = (currency: string): string => `CASH_OGATEWAY_${currency}`;
export const ogPaymentInflightCode = (currency: string): string => `OGATEWAY_PAYMENT_INFLIGHT_${currency}`;
export const ogCollectionInflightCode = (currency: string): string => `OGATEWAY_COLLECTION_INFLIGHT_${currency}`;

// Fincra accounts. CASH_FINCRA_NGN receives virtual-account deposits and pays
// NGN withdrawals and NGN→GHS payouts; CASH_FINCRA_GHS holds GHS paid in
// through payment links (booked at NGN value, like the other GHS rails).
// Payouts in flight wait for Fincra's webhook.
export const FINCRA_CURRENCIES = ['NGN', 'GHS'] as const;
/** Currencies Fincra pays out besides GHS (when an admin routes them there); in-flight accounts only */
export const FINCRA_EXTRA_PAYOUT_CURRENCIES = ['KES', 'UGX', 'TZS', 'XAF', 'XOF', 'ZAR', 'ZMW', 'RWF'] as const;
/**
 * Currencies Fincra collects besides GHS (its hosted checkout; the payer picks
 * their country there for XOF and XAF). The money lands in CASH_FINCRA_<cur>
 * (booked at NGN value) and is converted to naira, like GHS.
 */
export const FINCRA_EXTRA_COLLECT_CURRENCIES = ['KES', 'UGX', 'TZS', 'ZMW', 'XAF', 'XOF', 'ZAR'] as const;
export const fincraCashCode = (currency: string): string => `CASH_FINCRA_${currency}`;
export const fincraPayoutInflightCode = (currency: string): string => `FINCRA_PAYOUT_INFLIGHT_${currency}`;

// Spotflow: GHS paid into one-time bank accounts lands in its GHS main account
// (booked at NGN value, like the other GHS rails).
// GHS: one-time bank accounts; KES: its hosted checkout (mobile money)
export const SPOTFLOW_COLLECT_CURRENCIES = ['GHS', 'KES'] as const;
export const spotflowCashCode = (currency: string): string => `CASH_SPOTFLOW_${currency}`;
/** Spotflow payouts (KES sends) waiting for Spotflow to confirm them */
export const spotflowPayoutInflightCode = (currency: string): string => `SPOTFLOW_PAYOUT_INFLIGHT_${currency}`;
export const SPOTFLOW_PAYOUT_CURRENCIES = ['KES'] as const;

export const WEBHOOK_PROVIDER = {
    FINCRA: 'fincra',
    SPOTFLOW: 'spotflow',
    PAYSTACK: 'paystack',
    YELLOWCARD: 'yellowcard',
    OGATEWAY: 'ogateway',
    SMILE_ID: 'smile_id',
} as const;

export const WEBHOOK_STATUS = {
    RECEIVED: 'received',
    PROCESSED: 'processed',
    FAILED: 'failed',
    REPLAYED: 'replayed',
    IGNORED: 'ignored',
} as const;

export const ROLE_MAP = {
    USER: 6483,
    ADMIN: 7832,
    // COORDINATOR: 5730,
    // VOLUNTEER: 9293,
    // ORGANIZATION_ADMIN: 2085,
}

export const USER_STATUS = {
    ACTIVE: "active",
    INACTIVE: "inactive",
    PENDING: "pending"
}

export const PUBLICATION_STATUS = {
    DRAFT: "draft",
    PUBLISHED: "published",
    ARCHIVED: "archived",
    DELETED: "deleted"
}

export const CURRENCY_CODES = [
    "RMB", // China
    "GHS", // Ghana
    "NGN", // Nigeria
    "KES", // Kenya
    "ZAR", // South Africa
    "TZS", // Tanzania
    "UGX", // Uganda
    "XOF", // Benin, Mali, Ivory Coast, Burkina Faso, Senegal
    "XAF", // Cameroon, Chad, Congo, Gabon
    "RWF", // Rwanda
    "BWP", // Botswana
    "ETB", // Ethiopia
    "ZMW", // Zambia
    "CDF", // Congo (DRC)
    "SLL", // Sierra Leone
    "MWK", // Malawi
    "USDT" // Crypto
]

export const TRANSACTION_STATUS = {
    PENDING: "pending",
    SUCCESSFUL: "successful",
    FAILED: "failed",
    CANCELLED: "cancelled",
    // ALIPAY SPECIFIC STATUS
    PENDING_INPUT: "pending_input",
    AWAITING_CONFIRMATION: "awaiting_confirmation",
    AWAITING_KYC_VERIFICATION: "awaiting_kyc_verification",
    PROCESSING: "processing",
    COMPLETED: "completed",
    // Over the approval limit: paid for, waiting for an admin before the provider is asked
    AWAITING_APPROVAL: "awaiting_approval",
    WAITING_FOR_FUNDS: "waiting_for_funds",
};

export const PAYMENT_METHOD = {
    CARD: "card",
    BANK_TRANSFER: "bank_transfer",
    USSD: "ussd",
    MOBILE_MONEY: "mobile_money",
};

export const TRANSACTION_TYPE = {
    CREDIT: "credit",
    DEBIT: "debit",
}

export const DETAIL_TYPE = {
    ALIPAY: 'alipay',
    WECHAT: 'wechat',
    BANK_TRANSFER: 'bank_transfer',
    MOBILE_MONEY: 'mobile_money',
    YELLOWCARD: 'yellowcard',
    OGATEWAY: 'ogateway',
    FINCRA: 'fincra',
    /** GHS paid into a one-time Spotflow bank account */
    SPOTFLOW: 'spotflow',
}

export const YELLOWCARD_STATUS = {
    PENDING: 'pending',
    PROCESSING: 'processing',
    COMPLETED: 'completed',
    FAILED: 'failed',
    CANCELLED: 'cancelled',
    EXPIRED: 'expired',
    REFUNDED: 'refunded',
}

// OGateway transaction statuses normalised to lowercase.
// API returns INITIATED / PENDING / COMPLETED / FAILED.
export const OGATEWAY_STATUS = {
    INITIATED: 'initiated',
    PENDING: 'pending',
    PROCESSING: 'processing',
    COMPLETED: 'completed',
    FAILED: 'failed',
}

export const OGATEWAY_NETWORKS = ['MTN', 'VOD', 'ATM', 'ORANGE'] as const;
export const OGATEWAY_CHANNELS = {
    MOMO: 'MOMO',
    BANK: 'BANK',
} as const;

export const ALIPAY_PLATFORM = {
    NIGERIAN: 'nigerian',
    CHINESE: 'chinese',
}

export const INSTITUTION_TYPE = {
    BANK: 'bank',
    MOMO: 'momo', // For GHS and XAF
    MPESA: 'mpesa', // For KES
}

export const WALLET_TRANSACTION_TYPE = {
    FUNDING: 'funding',
    WITHDRAWAL: 'withdrawal',
    TRANSFER: 'transfer',
    REVERSAL: 'reversal',
    EXCHANGE: 'exchange',
}

export const WALLET_TRANSACTION_STATUS = {
    PENDING: 'pending',
    PROCESSING: 'processing',
    SUCCESSFUL: 'successful',
    FAILED: 'failed',
    REVERSED: 'reversed',
}

export const WALLET_STATUS = {
    ACTIVE: 'active',
    FROZEN: 'frozen',
    CLOSED: 'closed',
}
/**
 * A payment the main provider refused, quietly retried with the route's backup
 * provider: kept for the team (cancel_reason), left out of the user's lists.
 */
export const REROUTED_REASON = "Rerouted to the backup provider";
