import type { PastedTutorialInput } from "./types";

export const MAX_PASTED_TEXT_CHARS = 40_000;
export const MAX_SOURCE_LABEL_CHARS = 200;

export function parsePastedTutorialInput(value: unknown): PastedTutorialInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Request body must be a pasted_text extraction input.");
  }

  const record = value as Record<string, unknown>;
  if (record.kind !== "pasted_text") {
    throw new TypeError("Request body must be a pasted_text extraction input.");
  }

  if (typeof record.text !== "string" || record.text.trim().length === 0) {
    throw new TypeError("Pasted tutorial text is required and must not be empty.");
  }

  if (record.text.length > MAX_PASTED_TEXT_CHARS) {
    throw new RangeError(`Pasted tutorial text is too long (maximum ${MAX_PASTED_TEXT_CHARS} characters).`);
  }

  if (record.sourceLabel !== undefined) {
    if (typeof record.sourceLabel !== "string" || record.sourceLabel.length > MAX_SOURCE_LABEL_CHARS) {
      throw new TypeError(`sourceLabel must be a string of at most ${MAX_SOURCE_LABEL_CHARS} characters.`);
    }
  }

  return {
    kind: "pasted_text",
    text: record.text,
    ...(record.sourceLabel === undefined ? {} : { sourceLabel: record.sourceLabel }),
  };
}
