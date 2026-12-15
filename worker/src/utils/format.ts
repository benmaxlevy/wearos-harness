function format(text: string, limit: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= limit) return trimmed;
  let end = limit - 1;
  const last = trimmed.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return `${trimmed.slice(0, end).trimEnd()}…`;
}

export const formatDisplaySummary = (text: string): string => format(text, 48);
export const formatDisplaySubtitle = (text: string): string => format(text, 32);
