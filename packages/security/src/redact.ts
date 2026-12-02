export const REDACTED = "[REDACTED]";

const SENSITIVE_KEY =
  /^(authorization|cookie|set-cookie)$|pass(word|wd|phrase)?$|secret|token|api[-_]?key|private[-_]?key|credential|database[-_]?url|connection[-_]?string|master[-_]?key/i;

const STRING_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  // Authorization headers and bare bearer/basic values.
  [/\b(authorization\s*[:=]\s*)(?:(?:bearer|basic|token)\s+)?[^\s,;"']+/gi, `$1${REDACTED}`],
  [/\b(bearer|basic)\s+[a-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`],
  // Cookies.
  [/\b((?:set-)?cookie\s*[:=]\s*)[^\r\n]+/gi, `$1${REDACTED}`],
  // Database and other URLs with embedded credentials.
  [/\b((?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp|https?):\/\/)[^\s/:@'"]*:[^\s/@'"]*@/gi, `$1${REDACTED}@`],
  // ENV-style assignments of sensitive names, including quoted values.
  [
    /\b([A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|MASTER_?KEY|DATABASE_URL)[A-Z0-9_]*\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi,
    `$1${REDACTED}`,
  ],
];

export type Redactor = {
  string(value: string): string;
  value(value: unknown): unknown;
};

/**
 * `knownSecrets` catches exact values no pattern could recognize, such as a
 * generated key echoed by a provider in an error message.
 */
export function createRedactor(knownSecrets: readonly string[] = []): Redactor {
  // Longest first, so a secret containing another is replaced whole.
  const exact = knownSecrets.filter(Boolean).sort((a, b) => b.length - a.length);

  function redactString(value: string): string {
    let out = value;
    for (const secret of exact) out = out.split(secret).join(REDACTED);
    for (const [pattern, replacement] of STRING_PATTERNS) out = out.replace(pattern, replacement);
    return out;
  }

  function redactValue(value: unknown, seen: WeakSet<object>): unknown {
    if (typeof value === "string") return redactString(value);
    if (value === null || typeof value !== "object") return value;
    if (seen.has(value)) return "[Circular]";
    seen.add(value);

    if (value instanceof Error) {
      return {
        name: value.name,
        message: redactString(value.message),
        stack: value.stack ? redactString(value.stack) : undefined,
      };
    }
    if (value instanceof Date) return value;
    if (Array.isArray(value)) return value.map((item) => redactValue(item, seen));

    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        SENSITIVE_KEY.test(key) ? REDACTED : redactValue(item, seen),
      ]),
    );
  }

  return {
    string: redactString,
    value: (value) => redactValue(value, new WeakSet()),
  };
}

export const redact = createRedactor();
