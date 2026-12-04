export interface ParsedSelectionResult {
  valid: boolean;
  numbers: number[];
  error?: string;
  offendingToken?: string;
}

/**
 * Parses an advanced selection expression such as "1-35,46-57,88,101-503".
 * Rules:
 * - Splits by comma, trims whitespace.
 * - Rejects empty tokens (e.g. "1,,2" or trailing comma if non-empty), malformed tokens,
 *   non-positive integers, and reversed ranges (start > end), returning the offending token.
 * - Expands inclusive ranges and deduplicates overlapping/repeated entries in ascending order.
 */
export function parseSelectionExpression(input: string): ParsedSelectionResult {
  const trimmed = input.trim();
  if (!trimmed) {
    return { valid: false, numbers: [], error: 'Enter selection numbers or ranges (for example, 1-35,46-57,88).' };
  }

  const rawTokens = trimmed.split(',');
  const resultSet = new Set<number>();
  const MAX_RANGE_SPAN = 10000;

  for (const raw of rawTokens) {
    const token = raw.trim();
    if (!token) {
      return {
        valid: false,
        numbers: [],
        error: 'Empty token found near comma. Remove extra commas.',
        offendingToken: raw,
      };
    }

    if (token.includes('-')) {
      const parts = token.split('-');
      if (parts.length !== 2) {
        return {
          valid: false,
          numbers: [],
          error: `Malformed range "${token}". Use start-end format (for example, 10-25).`,
          offendingToken: token,
        };
      }
      const startStr = parts[0].trim();
      const endStr = parts[1].trim();
      if (!/^\d+$/.test(startStr) || !/^\d+$/.test(endStr)) {
        return {
          valid: false,
          numbers: [],
          error: `Invalid range "${token}". Both bounds must be positive integers.`,
          offendingToken: token,
        };
      }
      const start = Number(startStr);
      const end = Number(endStr);
      if (start < 1 || end < 1) {
        return {
          valid: false,
          numbers: [],
          error: `Invalid range "${token}". Selection numbers start at 1.`,
          offendingToken: token,
        };
      }
      if (start > end) {
        return {
          valid: false,
          numbers: [],
          error: `Reversed range "${token}": start (${start}) cannot exceed end (${end}).`,
          offendingToken: token,
        };
      }
      if (end - start + 1 > MAX_RANGE_SPAN) {
        return {
          valid: false,
          numbers: [],
          error: `Range "${token}" exceeds maximum span of ${MAX_RANGE_SPAN} items.`,
          offendingToken: token,
        };
      }
      for (let n = start; n <= end; n++) {
        resultSet.add(n);
      }
    } else {
      if (!/^\d+$/.test(token)) {
        return {
          valid: false,
          numbers: [],
          error: `Invalid selection token "${token}". Expected a positive integer or range.`,
          offendingToken: token,
        };
      }
      const num = Number(token);
      if (num < 1) {
        return {
          valid: false,
          numbers: [],
          error: `Invalid selection number "${token}". Numbers start at 1.`,
          offendingToken: token,
        };
      }
      resultSet.add(num);
    }
  }

  return {
    valid: true,
    numbers: Array.from(resultSet).sort((a, b) => a - b),
  };
}

