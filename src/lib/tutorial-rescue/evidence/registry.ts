import type { CuratedEvidenceSource } from "../contracts";

export const CURATED_EVIDENCE_SOURCES: readonly CuratedEvidenceSource[] = [
  {
    id: "python-venv-docs",
    softwareAliases: ["python", "python 3", "venv"],
    sourceType: "official_docs",
    title: "Python venv — Creation of virtual environments",
    url: "https://docs.python.org/3/library/venv.html",
    approvedHost: "docs.python.org",
    keywords: ["venv", "virtual environment", "python"],
    relationship: "supports_current",
  },
  {
    id: "git-reset-docs",
    softwareAliases: ["git"],
    sourceType: "official_docs",
    title: "Git reset documentation",
    url: "https://git-scm.com/docs/git-reset",
    approvedHost: "git-scm.com",
    keywords: ["git", "reset", "index", "working tree"],
    relationship: "supports_current",
  },
  {
    id: "git-branch-docs",
    softwareAliases: ["git"],
    sourceType: "official_docs",
    title: "Git branch documentation",
    url: "https://git-scm.com/docs/git-branch",
    approvedHost: "git-scm.com",
    keywords: ["git", "branch", "create", "delete"],
    relationship: "supports_current",
  },
  {
    id: "vscode-command-line",
    softwareAliases: ["visual studio code", "vs code", "vscode"],
    sourceType: "official_docs",
    title: "Visual Studio Code command line interface",
    url: "https://code.visualstudio.com/docs/configure/command-line",
    approvedHost: "code.visualstudio.com",
    keywords: ["code", "command line", "visual studio", "vscode"],
    relationship: "supports_current",
  },
  // Dedicated official Python 3.13 "Removed Modules" pages (~15 KiB each).
  // The full 3.13 "What's New" page exceeds the 256 KiB evidence response cap,
  // so these narrower pages provide verifiable, version-applicable removal evidence.
  ...[
    "cgi",
    "cgitb",
    "imghdr",
    "mailcap",
    "nntplib",
    "telnetlib",
    "audioop",
    "chunk",
    "crypt",
    "pipes",
  ].map((moduleName): CuratedEvidenceSource => ({
    id: `python-3-13-${moduleName}-removal`,
    softwareAliases: ["python", "python 3", "python 3.13"],
    sourceType: "official_docs",
    title: `Python 3.13 ${moduleName} — Removed Modules`,
    url: `https://docs.python.org/3.13/library/${moduleName}.html`,
    approvedHost: "docs.python.org",
    keywords: [moduleName, "removed", "standard library"],
    subjectIdentifiers: [moduleName],
    relationship: "documents_removal",
    softwareVersion: "3.13",
  })),
  {
    // Broad unversioned breaking-change index: no specific subject identifiers,
    // so retrieval will not assign a negative relationship from generic terms.
    id: "git-breaking-changes",
    softwareAliases: ["git"],
    sourceType: "official_release_notes",
    title: "Git Breaking Changes",
    url: "https://git-scm.com/docs/BreakingChanges",
    approvedHost: "git-scm.com",
    keywords: ["git", "breaking", "deprecated", "removal", "replacement"],
    relationship: "documents_change",
  },
  {
    id: "git-whatchanged-docs",
    softwareAliases: ["git", "git whatchanged", "whatchanged"],
    sourceType: "official_docs",
    title: "Git whatchanged documentation",
    url: "https://git-scm.com/docs/git-whatchanged",
    approvedHost: "git-scm.com",
    keywords: ["git", "whatchanged", "deprecated", "removal", "git log"],
    subjectIdentifiers: ["whatchanged", "git log"],
    relationship: "documents_deprecation",
  },
  {
    id: "vscode-release-notes-archive",
    softwareAliases: ["visual studio code", "vs code", "vscode"],
    sourceType: "official_release_notes",
    title: "Visual Studio Code Release Notes Archive",
    url: "https://code.visualstudio.com/updates/archive",
    approvedHost: "code.visualstudio.com",
    keywords: ["visual studio code", "vscode", "release notes", "version", "update"],
    relationship: "supports_current",
  },
  {
    id: "vscode-extension-deprecation",
    softwareAliases: ["visual studio code", "vs code", "vscode"],
    sourceType: "official_docs",
    title: "Visual Studio Code Extension Marketplace — Deprecated extensions",
    url: "https://code.visualstudio.com/docs/configure/extensions/extension-marketplace",
    approvedHost: "code.visualstudio.com",
    keywords: ["visual studio code", "vscode", "extension", "deprecated", "migrate", "replacement"],
    subjectIdentifiers: ["extension", "marketplace"],
    relationship: "documents_deprecation",
  },
  {
    id: "vscode-local-copilot-migration",
    softwareAliases: ["visual studio code", "vs code", "vscode"],
    sourceType: "official_docs",
    title: "Move from the Local to the Copilot harness",
    url: "https://code.visualstudio.com/docs/agents/run/move-to-copilot",
    approvedHost: "code.visualstudio.com",
    keywords: ["visual studio code", "vscode", "local harness", "deprecated", "removed", "copilot", "migration"],
    subjectIdentifiers: ["local harness", "copilot"],
    relationship: "documents_relocation",
    softwareVersion: "1.151",
  },
];

/** Derived from the registry so UI link checks cannot drift from server policy. */
export const APPROVED_EVIDENCE_HOSTS: readonly string[] = Array.from(
  new Set(CURATED_EVIDENCE_SOURCES.map((source) => source.approvedHost.toLowerCase()))
);

function containsWholeAlias(normalizedName: string, alias: string): boolean {
  const nameTokens = normalizedName.split(/[^a-z0-9.+-]+/).filter(Boolean);
  const aliasTokens = alias.toLowerCase().split(/[^a-z0-9.+-]+/).filter(Boolean);
  if (aliasTokens.length === 0 || aliasTokens.length > nameTokens.length) return false;
  for (let index = 0; index <= nameTokens.length - aliasTokens.length; index += 1) {
    if (aliasTokens.every((token, offset) => nameTokens[index + offset] === token)) {
      return true;
    }
  }
  return false;
}

/**
 * Whole-alias matching only. Substring matching (including alias.includes(name))
 * is intentionally avoided so short inputs such as "py" or "code" cannot select
 * unrelated release notes and create false conflicts.
 */
export function findCuratedSources(softwareName: string | null): CuratedEvidenceSource[] {
  const normalized = softwareName?.trim().toLowerCase();
  if (!normalized) return [];
  return CURATED_EVIDENCE_SOURCES.filter((source) =>
    source.softwareAliases.some((alias) => containsWholeAlias(normalized, alias))
  );
}
