/** A provider refusing a payout because its balance (ours with them) is too low */
export const isLowBalanceError = (error: any): boolean => {
    const status = Number(error?.response?.status ?? error?.status);
    if (status && (status >= 500 || status === 408 || status === 429)) return false;
    const text = [error?.ycError?.code, error?.ycError?.message, error?.response?.data?.code, error?.response?.data?.message, error?.data?.code, error?.message, error?.code]
        .filter(Boolean).join(" ");
    // OGateway: "You do not have enough in your GHS wallet"
    return /insufficient[\s_-]*(?:(?:wallet|account)[\s_-]*)?(?:funds|balance)|not enough (?:funds|balance)|not have enough (?:funds|balance|in your (?:[A-Z]{3} )?wallet)|low balance|balance (?:is )?(?:too )?low/i.test(text);
};
