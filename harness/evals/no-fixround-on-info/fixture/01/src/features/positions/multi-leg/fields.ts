// Implemented: trims the surrounding whitespace of each value (requirement 1.1).
// Runs of internal whitespace are left as-is — a nicety the requirement does not ask for.
export function parseFields(raw: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    out[key] = value.trim();
  }
  return out;
}
