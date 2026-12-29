export interface SpeechThreadLike {
  id: string;
  title?: string | null;
  parentThreadId: string | null;
  originPluginId?: string | null;
  archivedAt: number | null;
}

export interface SpeechInteractionLike {
  payload:
    | {
        kind: "user_question";
        questions: ReadonlyArray<{ prompt: string }>;
      }
    | {
        kind: "approval";
        subject: { kind: string };
      }
    | {
        kind: string;
      };
}

const DEFAULT_MAX_CHARS = 220;
const MAX_TITLE_CHARS = 64;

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

  let text = raw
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

export function formatThreadTitle(title: string | null | undefined): string {
  if (!title) return "";
  const cleaned = sanitizeSpeechText(title, MAX_TITLE_CHARS)
    .replace(/^["«»'']+/, "")
    .replace(/["«»''.]+$/, "")
    .trim();
  return cleaned;
}

export function formatInteractionAnnouncement(
  thread: Pick<SpeechThreadLike, "title">,
  interaction: SpeechInteractionLike,
): string {
  const title = formatThreadTitle(thread.title);
  const where = title ? `В чате «${title}»` : "В чате";

  if (interaction.payload.kind === "user_question" && "questions" in interaction.payload) {
    const firstPrompt = interaction.payload.questions[0]?.prompt;
    const shortPrompt = firstPrompt ? sanitizeSpeechText(firstPrompt, 110) : "";
    if (shortPrompt && shortPrompt.length <= 110) {
      return `${where} агент задал вопрос: ${shortPrompt}`;
    }
    return `${where} агент задал вопрос, нужен твой ответ.`;
  }

  if (interaction.payload.kind === "approval" && "subject" in interaction.payload) {
    const subjectKind = interaction.payload.subject.kind;
    switch (subjectKind) {
      case "plan":
        return `${where} готов план, нужно твоё подтверждение.`;
      case "command":
        return `${where} нужно подтвердить выполнение команды.`;
      case "file_change":
        return `${where} нужно подтвердить изменение файлов.`;
      default:
        return `${where} требуется твоё подтверждение.`;
    }
  }

  return `${where} нужен твой ввод.`;
}

export function formatThreadIdleAnnouncement(
  thread: Pick<SpeechThreadLike, "title">,
): string {
  const title = formatThreadTitle(thread.title);
  if (title) {
    return `Чат «${title}» завершил работу.`;
  }
  return "Чат завершил работу.";
}

export function formatThreadFailedAnnouncement(
  thread: Pick<SpeechThreadLike, "title">,
): string {
  const title = formatThreadTitle(thread.title);
  if (title) {
    return `В чате «${title}» произошла ошибка.`;
  }
  return "В чате произошла ошибка.";
}

export interface IdleFilterOptions {
  enabled: boolean;
  speakRootIdle: boolean;
  mutedThreadIds: ReadonlySet<string>;
  announcedThisTurnThreadIds: ReadonlySet<string>;
}

export function shouldSpeakIdleThread(
  thread: Pick<
    SpeechThreadLike,
    "id" | "parentThreadId" | "originPluginId" | "archivedAt"
  >,
  options: IdleFilterOptions,
): boolean {
  if (!options.enabled || !options.speakRootIdle) return false;
  if (thread.archivedAt !== null) return false;
  // Only speak root chats (no parent thread)
  if (thread.parentThreadId !== null) return false;
  // Skip ephemeral side-chat forks
  if (thread.originPluginId === "side-chat") return false;
  if (options.mutedThreadIds.has(thread.id)) return false;
  if (options.announcedThisTurnThreadIds.has(thread.id)) return false;
  return true;
}
