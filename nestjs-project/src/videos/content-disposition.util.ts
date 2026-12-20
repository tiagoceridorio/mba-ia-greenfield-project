/** Used in the ASCII `filename` when nothing printable is left of the original name. */
export const FALLBACK_DOWNLOAD_FILENAME = 'download';

// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/g;
const QUOTE_AND_BACKSLASH = /["\\]/g;
const NON_PRINTABLE_ASCII = /[^\u0020-\u007e]/g;

/** RFC 5987 `value-chars`: `encodeURIComponent` still leaves `'()*` unescaped. */
function encodeRfc5987(value: string): string {
  return encodeURIComponent(value).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * `Content-Disposition` value that makes the browser save the file with the
 * original name. The quoted `filename` is the ASCII fallback (quotes,
 * backslashes and line breaks removed, other non-ASCII characters replaced by
 * `_`); `filename*` carries the full UTF-8 name for clients that read it.
 */
export function attachmentDisposition(filename: string): string {
  const cleaned = filename.replace(CONTROL_CHARACTERS, '').trim();
  const ascii =
    cleaned
      .replace(QUOTE_AND_BACKSLASH, '')
      .replace(NON_PRINTABLE_ASCII, '_')
      .trim() || FALLBACK_DOWNLOAD_FILENAME;
  const utf8 = cleaned || FALLBACK_DOWNLOAD_FILENAME;
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeRfc5987(utf8)}`;
}
