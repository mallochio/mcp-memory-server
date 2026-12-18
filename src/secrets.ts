/**
 * Patterns for secrets that must not be stored in memory. remember rejects a note that matches, and
 * cleanup_report flags existing notes that match. Results name the kind of secret, never the value.
 * These catch common shapes; they are an accident guard, not complete data-loss prevention.
 */

// A value after "password:" or similar (also DB_PASSWORD=) counts when it is quoted, or when it is 8+ characters with a
// digit or symbol. Placeholders such as ${API_KEY} or <token> and plain dates do not count.
const CREDENTIAL_ASSIGNMENT =
    /(?<![A-Za-z0-9])(?:password|passwd|passphrase|pwd|secret|client[_-]?secret|secret[_-]?key|api[_-]?key|access[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|private[_-]?key)\b["']?\s*(?:[:=]|\s+is\s+)\s*(?:"[^"\s]{4,}"|'[^'\s]{4,}'|(?![$<{%])(?!\d{4}-\d{2}-\d{2}\b)(?=[^\s"',;]*[\d!@#$%^&*])[^\s"',;]{8,})/i;

const PATTERNS: [string, RegExp][] = [
    ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
    ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/],
    [
        'API key',
        /\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}|[sr]k_live_[A-Za-z0-9]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35}|npm_[A-Za-z0-9]{36}|hf_[A-Za-z0-9]{30,}|glpat-[A-Za-z0-9_-]{20,})/
    ],
    ['AWS access key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
    ['JSON web token', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
    ['bearer token', /\b[Bb]earer\s+[A-Za-z0-9._~+/=-]{20,}/],
    ['password or credential', CREDENTIAL_ASSIGNMENT],
    ['PIN', /\bPIN(?:\s+code)?\s*(?:[:=]|\s+is\s+)\s*\d{4,8}\b/i],
    ['credentials in a URL', /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/?#@]+:[^\s/?#@]+@/i],
    [
        'signed URL',
        /[?&](?:X-Amz-Signature|X-Amz-Credential|X-Goog-Signature|sig|signature|access_token|token)=[A-Za-z0-9%._~+/-]{16,}/i
    ]
];

/** Digits grouped like a card: contiguous, in fours, or Amex 4-6-5. */
const CARD_CANDIDATE = /\b(?:\d{13,19}|\d{4}(?:[ -]\d{4}){2,3}(?:[ -]\d{1,3})?|\d{4}[ -]\d{6}[ -]\d{5})\b/g;
/** Visa, Mastercard, Amex, Discover. */
const CARD_PREFIX = /^(?:4|5[1-5]|2[2-7]|3[47]|6(?:011|5))/;
const IBAN_CANDIDATE = /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]){11,30}\b/g;

function luhn(digits: string): boolean {
    let sum = 0;
    for (let i = 0; i < digits.length; i++) {
        let digit = Number(digits[digits.length - 1 - i]);
        if (i % 2 === 1) {
            digit *= 2;
            if (digit > 9) digit -= 9;
        }
        sum += digit;
    }
    return sum % 10 === 0;
}

function hasCardNumber(text: string): boolean {
    for (const match of text.matchAll(CARD_CANDIDATE)) {
        const digits = match[0].replace(/\D/g, '');
        if (digits.length >= 13 && digits.length <= 19 && CARD_PREFIX.test(digits) && luhn(digits)) return true;
    }
    return false;
}

/** ISO 13616 check: move the first four characters to the end, read letters as 10-35, mod 97 must be 1. */
function validIban(iban: string): boolean {
    let remainder = 0;
    for (const char of iban.slice(4) + iban.slice(0, 4)) {
        const value = char >= 'A' ? String(char.charCodeAt(0) - 55) : char;
        for (const digit of value) remainder = (remainder * 10 + Number(digit)) % 97;
    }
    return remainder === 1;
}

function hasIban(text: string): boolean {
    for (const match of text.matchAll(IBAN_CANDIDATE)) {
        // The match can run into a following word, so try each length IBANs come in (15 to 34).
        const compact = match[0].replace(/ /g, '');
        for (let length = Math.min(compact.length, 34); length >= 15; length--) {
            if (validIban(compact.slice(0, length))) return true;
        }
    }
    return false;
}

/** The kinds of secret found in the text, such as ["payment card number"]; empty when none. */
export function findSecrets(text: string): string[] {
    const found = PATTERNS.filter(([, pattern]) => pattern.test(text)).map(([name]) => name);
    if (hasCardNumber(text)) found.push('payment card number');
    if (hasIban(text)) found.push('IBAN');
    return found;
}
