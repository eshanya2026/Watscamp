export interface ClientSelectionParseResult {
  valid: boolean;
  error?: string;
}

export function validateSelectionSyntax(input: string): ClientSelectionParseResult {
  const trimmed = input.trim();
  if (!trimmed) {
    return { valid: false, error: 'Enter selection numbers or ranges.' };
  }

  const rawTokens = trimmed.split(',');
  for (const raw of rawTokens) {
    const token = raw.trim();
    if (!token) {
      return { valid: false, error: 'Empty token found near comma. Remove extra commas.' };
    }
    if (token.includes('-')) {
      const parts = token.split('-');
      if (parts.length !== 2) {
        return {
          valid: false,
          error: `Malformed range "${token}". Use start-end format (for example, 10-25).`,
        };
      }
      const startStr = parts[0].trim();
      const endStr = parts[1].trim();
      if (!/^\d+$/.test(startStr) || !/^\d+$/.test(endStr)) {
        return {
          valid: false,
          error: `Invalid range "${token}". Both bounds must be positive integers.`,
        };
      }
      const start = Number(startStr);
      const end = Number(endStr);
      if (start < 1 || end < 1) {
        return { valid: false, error: `Invalid range "${token}". Selection numbers start at 1.` };
      }
      if (start > end) {
        return {
          valid: false,
          error: `Reversed range "${token}": start (${start}) cannot exceed end (${end}).`,
        };
      }
    } else if (!/^\d+$/.test(token) || Number(token) < 1) {
      return {
        valid: false,
        error: `Invalid selection token "${token}". Expected a positive integer or range.`,
      };
    }
  }
  return { valid: true };
}

