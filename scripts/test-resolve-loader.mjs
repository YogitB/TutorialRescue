/**
 * Test-only Node ESM resolution hook.
 *
 * Resolves `@/...` aliases to `<projectRoot>/src/...` and extensionless local
 * TypeScript/JS imports for Node's built-in test runner. All other specifiers
 * (bare packages, `node:` builtins, already-resolved URLs) are delegated to
 * Node unchanged. This hook never modifies application behavior.
 */
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcRoot = path.join(projectRoot, "src");

const FILE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"];
const INDEX_FILES = FILE_EXTENSIONS.map((ext) => `index${ext}`);

function fileExists(filePath) {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function directoryExists(dirPath) {
  try {
    return existsSync(dirPath) && statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function resolveExistingFile(basePath) {
  if (fileExists(basePath)) return basePath;

  for (const ext of FILE_EXTENSIONS) {
    const candidate = `${basePath}${ext}`;
    if (fileExists(candidate)) return candidate;
  }

  if (directoryExists(basePath)) {
    for (const name of INDEX_FILES) {
      const candidate = path.join(basePath, name);
      if (fileExists(candidate)) return candidate;
    }
  }

  return null;
}

function splitQueryAndHash(specifier) {
  const match = specifier.match(/^([^?#]*)(.*)$/);
  return { pathPart: match?.[1] ?? specifier, suffix: match?.[2] ?? "" };
}

function toLocalBasePath(specifier, parentURL) {
  const { pathPart, suffix } = splitQueryAndHash(specifier);

  if (pathPart === "@/" || pathPart.startsWith("@/")) {
    return { basePath: path.resolve(srcRoot, pathPart.slice(2)), suffix };
  }

  if (pathPart.startsWith("./") || pathPart.startsWith("../")) {
    if (!parentURL?.startsWith("file:")) return null;
    return {
      basePath: path.resolve(path.dirname(fileURLToPath(parentURL)), pathPart),
      suffix,
    };
  }

  if (pathPart.startsWith("/")) {
    return { basePath: path.resolve(pathPart), suffix };
  }

  if (pathPart.startsWith("file:")) {
    return { basePath: fileURLToPath(pathPart), suffix };
  }

  return null;
}

export async function resolve(specifier, context, nextResolve) {
  const mapped = toLocalBasePath(specifier, context?.parentURL);
  if (!mapped) {
    return nextResolve(specifier, context);
  }

  const resolvedFile = resolveExistingFile(mapped.basePath);
  if (!resolvedFile) {
    return nextResolve(specifier, context);
  }

  return {
    url: `${pathToFileURL(resolvedFile).href}${mapped.suffix}`,
    shortCircuit: true,
  };
}
