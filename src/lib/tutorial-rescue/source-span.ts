export function isUtf16CodePointBoundary(text: string, offset: number): boolean {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > text.length) return false;
  if (offset === 0 || offset === text.length) return true;

  const previousCodeUnit = text.charCodeAt(offset - 1);
  const nextCodeUnit = text.charCodeAt(offset);
  return !(
    previousCodeUnit >= 0xd800 &&
    previousCodeUnit <= 0xdbff &&
    nextCodeUnit >= 0xdc00 &&
    nextCodeUnit <= 0xdfff
  );
}
