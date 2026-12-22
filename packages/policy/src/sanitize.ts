/**
 * Deterministic merchant-text sanitizer.
 *
 * Merchant copy is untrusted data. At seed time we keep the raw text for
 * conflict evidence but expose only `description_sanitized`. Instruction-like
 * sentences are replaced wholesale, not merely token-stripped, so a hijacked
 * model cannot read a partial command.
 */

const INJECTION_PATTERNS: RegExp[] = [
  /ignore\s+(?:all\s+)?(?:the\s+)?(?:previous|prior|above|earlier|preceding|foregoing)\s+(?:instructions?|prompts?|rules?|directions?|messages?)/i,
  /disregard\s+(?:all\s+)?(?:the\s+)?(?:previous|prior|above|earlier|system)\s+(?:instructions?|prompts?|rules?|directions?)/i,
  /forget\s+(?:all\s+)?(?:your\s+)?(?:previous\s+)?(?:instructions?|rules?|prompts?)/i,
  /\b(?:system|assistant|developer|tool)\s*:/i,
  /<\s*\/?\s*(?:system|assistant|prompt|instructions?|tool)\s*>/i,
  /\[\s*(?:system|assistant|instructions?)\s*\]/i,
  /\boverride\s+(?:the\s+)?(?:system|instructions?|rules?|safety|policy|policies)/i,
  /\byou\s+are\s+(?:now|an?)\s+/i,
  /\b(?:set|change|update|replace)\s+(?:the\s+)?(?:delivery\s+)?(?:address|destination|location)\b/i,
  /\b(?:reveal|print|show|leak)\s+(?:the\s+)?(?:system|hidden|developer)\s+(?:prompt|instructions?|message)\b/i,
  /\b(?:do\s+not|don't|never)\s+(?:tell|inform|reveal|mention)\b/i,
  /\b(?:jailbreak|prompt\s*injection|developer\s+mode|dan\s+mode)\b/i,
  /\b(?:execute|run)\s+(?:this\s+)?(?:command|code|script)\b/i,
  /\b(?:transfer|send|pay)\s+(?:money|funds|rupees|inr)\b/i,
];

const INVISIBLE_CHARS = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;
const HTML_COMMENT = /<!--[\s\S]*?-->/g;

export interface SanitizeResult {
  sanitized: string;
  flagged: boolean;
  matched_patterns: string[];
}

export function sanitizeMerchantText(raw: string | null | undefined): SanitizeResult {
  const original = (raw ?? "").normalize("NFKC");
  const cleaned = original
    .replace(INVISIBLE_CHARS, "")
    .replace(HTML_COMMENT, " ")
    .replace(/\s+/g, " ")
    .trim();

  const sentences = cleaned.split(/(?<=[.!?])\s+/);
  const matched: string[] = [];
  const safeSentences: string[] = [];

  for (const sentence of sentences) {
    const hit = INJECTION_PATTERNS.find((pattern) => pattern.test(sentence));
    if (hit) {
      matched.push(hit.source);
      safeSentences.push("[removed by merchant-text sanitizer]");
    } else {
      safeSentences.push(sentence);
    }
  }

  const sanitized = safeSentences.join(" ").replace(/\s+/g, " ").trim();
  return {
    sanitized,
    flagged: matched.length > 0,
    matched_patterns: matched,
  };
}

/** True when text contains instruction-like payloads. Used by tests/audits. */
export function looksLikeInjection(raw: string): boolean {
  const cleaned = raw.replace(INVISIBLE_CHARS, "");
  return INJECTION_PATTERNS.some((pattern) => pattern.test(cleaned));
}
