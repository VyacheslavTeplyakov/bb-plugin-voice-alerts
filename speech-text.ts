const DEFAULT_MAX_CHARS = 220;

/**
 * Normalizes arbitrary markdown / agent output into clean, short text suitable
 * for Russian speech synthesis (strips code blocks, URLs, markdown syntax, and
 * trims cleanly at a sentence or word boundary).
 */
export function sanitizeSpeechText(
  raw: string,
  maxChars: number = DEFAULT_MAX_CHARS,
): string {
  const limit = Math.max(40, Math.min(500, Math.floor(maxChars)));

  const text = raw
    // Remove fenced code blocks completely
    .replace(/```[\s\S]*?```/g, " ")
    // Replace markdown links [label](url) with just label
    .replace(/\[([^\]]+)\]\((?:https?:\/\/|file:\/\/)[^)]+\)/g, "$1")
    // Strip raw URLs
    .replace(/\b(?:https?|file):\/\/\S+/g, " ")
    // Strip inline code backticks while keeping short identifier words
    .replace(/`([^`]+)`/g, "$1")
    // Strip thread mentions like @thread:thr_abc123#msg=4
    .replace(/@thread:[a-zA-Z0-9_#=-]+/g, " ")
    // Strip long Unix paths (/home/foo/bar/baz)
    .replace(/(?:^|\s)\/(?:[\w.@+-]+\/){2,}[\w.@+-]*/g, " ")
    // Strip markdown headings, bold/italic markers, bullets, blockquotes
    .replace(/^\s{0,3}(?:#{1,6}\s+|[-*+]\s+|>\s+)/gm, "")
    .replace(/[*_~]+/g, "")
    // Collapse newlines to pauses without overwriting existing punctuation
    .replace(/([.!?])\s*\r?\n+/g, "$1 ")
    .replace(/\r?\n+/g, ". ")
    .replace(/\s+/g, " ")
    .replace(/\s+([.!?,;:])/g, "$1")
    .replace(/([.!?])(?:\s*[.!?])+/g, "$1")
    .trim();

  if (!text) return "";
  if (text.length <= limit) return text;

  const slice = text.slice(0, limit);
  // Prefer ending at a sentence boundary in the second half of the slice
  const sentenceEnd = Math.max(
    slice.lastIndexOf(". "),
    slice.lastIndexOf("! "),
    slice.lastIndexOf("? "),
  );
  if (sentenceEnd >= Math.floor(limit * 0.45)) {
    return slice.slice(0, sentenceEnd + 1).trim();
  }

  const wordEnd = slice.lastIndexOf(" ");
  if (wordEnd >= Math.floor(limit * 0.5)) {
    return `${slice.slice(0, wordEnd).replace(/[,:;—-]+$/, "").trim()}.`;
  }

  return `${slice.trim()}.`;
}
