/**
 * The provider's reason in words a customer can read ("Customer's full name is
 * required"), or null when it's codes, JSON or internals. Provider names,
 * references and our request details are taken out.
 */
export const customerReason = (providerMessage?: string | null): string | null => {
    let text = String(providerMessage || "")
        // Our own wrapping: "(reference sp-…, bank moniepoint)", "status 400 —"
        .replace(/\((?:reference|ref)[^)]*\)/gi, "")
        .replace(/\bstatus\s+\w+\s*(?:—|-|:)?/gi, "")
        .replace(/request failed with status code \d+/gi, "")
        // No provider names for customers
        .replace(/\b(yellow\s*card|yc|fincra|spotflow|ogateway|o-gateway|hyperrails)\b('s)?/gi, "")
        .replace(/\b[A-Z]{2,}_[A-Z_]+\b/g, "") // ERROR_CODES
        .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27,}\b/gi, "") // ids
        .replace(/\s*(—|-|:)\s*(?=(—|-|:|$))/g, "")
        .replace(/\s+/g, " ")
        .replace(/^[\s—:,.-]+|[\s—:,-]+$/g, "")
        .trim();
    // Several parts ("code — message"): the longest sentence-like one
    const parts = text.split(/\s+—\s+/).map((p) => p.trim()).filter(Boolean);
    if (parts.length > 1) text = parts.sort((a, b) => b.length - a.length)[0];
    if (!text || text.length < 8 || text.length > 220) return null;
    if (/[{}[\]<>]|https?:|\bundefined\b|\bnull\b|stack|exception|internal server|timeout|ECONN|socket/i.test(text)) return null;
    // Field names and lookups from the provider's code ("channelType: momo (queried types: …)")
    if (/\b[a-z]+[A-Z][A-Za-z]*\b|\bqueried\b|\w+:\s*\w+\s*\(/.test(text)) return null;
    if (!/[a-z]{3,}\s+[a-z]{2,}/i.test(text)) return null; // a few real words
    const sentence = text.charAt(0).toUpperCase() + text.slice(1);
    return /[.!?]$/.test(sentence) ? sentence : `${sentence}.`;
};
