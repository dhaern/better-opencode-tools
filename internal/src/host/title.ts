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
