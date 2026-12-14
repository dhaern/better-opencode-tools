export function sanitizeTitle(
  value: string,
  maxLength = 160,
  escapeControls?: (text: string) => string,
): string {
  const line = value.replace(/\s+/g, ' ').trim();
  const text = escapeControls ? escapeControls(line) : line;
  return text.length <= maxLength
    ? text
    : `${text.slice(0, Math.max(1, maxLength - 3))}...`;
}

export function fillPatternTitle(
  output: { title?: unknown },
  pattern: unknown,
  format = sanitizeTitle,
) {
  if (typeof output.title === 'string' && output.title) return;
  if (typeof pattern === 'string' && pattern) output.title = format(pattern);
}
