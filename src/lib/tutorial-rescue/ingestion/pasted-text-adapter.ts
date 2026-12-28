import { createHash } from "node:crypto";

import type { PastedTutorialInput } from "../types";
import type { PastedSourceAdapterInput, SourceDocument } from "../contracts";
import { parsePastedTutorialInput } from "../input";

const PARSER_VERSION = "pasted-text-v1";

export function createPastedTextSourceDocument(input: PastedTutorialInput): SourceDocument {
  const parsed = parsePastedTutorialInput(input) as PastedSourceAdapterInput;
  const contentHash = createHash("sha256").update(parsed.text, "utf8").digest("hex");
  const id = `src_${contentHash.slice(0, 24)}`;

  return {
    id,
    kind: "pasted_text",
    ...(parsed.sourceLabel === undefined ? {} : { sourceLabel: parsed.sourceLabel }),
    submittedAt: new Date().toISOString(),
    content: { kind: "text", text: parsed.text },
    metadata: {},
    integrity: {
      contentHash,
      byteLength: Buffer.byteLength(parsed.text, "utf8"),
      parserVersion: PARSER_VERSION,
    },
    warnings: [],
  };
}
