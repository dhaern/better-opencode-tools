import path from 'node:path';
import { MAX_LINE_LENGTH } from './constants';

// Allow for CRLF collapsing two raw units into one visible unit.
const RAW_LIMIT = (MAX_LINE_LENGTH + 2) * 2;

export function capRawLine(value: string, at = 0, length = 0): string {
  // Control bytes can expand to four visible characters (e.g. \x01).
  if (at <= 0 || value.length * 4 <= MAX_LINE_LENGTH)
    return value.slice(0, RAW_LIMIT);

  const width = (text: string) =>
    escapeControlCharsPreservingNewlines(normalizeDisplayText(text)).length;
  const tail = value.slice(at, at + RAW_LIMIT);
  const available = MAX_LINE_LENGTH - width(tail.slice(0, length));
  if (at <= available && width(value.slice(0, at)) <= available)
    return value.slice(0, RAW_LIMIT);

  // Center the first hit, using spare space on the left near the line end.
  const marker = available >= 3 ? '...' : '';
  let budget =
    Math.min(
      available,
      Math.max(MAX_LINE_LENGTH / 2, MAX_LINE_LENGTH - width(tail)),
    ) - marker.length;
  let start = at;
  while (start > 0 && budget > 0) {
    budget -= escapeControlCharsPreservingNewlines(value[start - 1]).length;
    if (budget < 0) break;
    start--;
  }
  if (/[\uDC00-\uDFFF]/.test(value[start])) start++;
  return marker + value.slice(start, start + RAW_LIMIT - marker.length);
}

const CONTROL_ESCAPES: Record<number, string> = {
  9: '\\t',
  10: '\\n',
  13: '\\r',
};

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

export function tryDecodeUtf8(bytes: Uint8Array): string | undefined {
  try {
    return UTF8_DECODER.decode(bytes);
  } catch {
    return undefined;
  }
}

export function encodeBytesIdentity(bytes: Uint8Array): string {
  return `bytes:base64:${Buffer.from(bytes).toString('base64')}`;
}

export function getDisplayPath(absolutePath: string, cwd: string): string {
  const relative = path.relative(cwd, absolutePath);
  if (
    relative.length > 0 &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !relative.startsWith('~/') &&
    !path.isAbsolute(relative)
  ) {
    return relative;
  }

  return absolutePath;
}

export function resolveAbsolutePath(filePath: string, cwd: string): string {
  return path.resolve(cwd, filePath);
}

export function stripSingleLineEnding(value: string): string {
  return value.replace(/\r$/, '');
}

export function normalizeDisplayText(value: string): string {
  return value.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export function sanitizeTitle(value: string, maxLength = 160): string {
  const singleLine = escapeControlChars(
    normalizeDisplayText(value).replace(/\s+/g, ' ').trim(),
  );
  if (singleLine.length <= maxLength) {
    return singleLine;
  }

  return `${singleLine.slice(0, Math.max(1, maxLength - 3))}...`;
}

function escapeText(value: string, preserveNewlines: boolean): string {
  let output = '';
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code === 0x0a && preserveNewlines) {
      output += char;
    } else if (code === 0x0a || code === 0x0d || code === 0x09) {
      output += CONTROL_ESCAPES[code];
    } else if (code < 0x20 || code === 0x7f) {
      output += `\\x${code.toString(16).padStart(2, '0')}`;
    } else {
      output += char;
    }
  }
  return output;
}

export function escapeControlChars(value: string): string {
  return escapeText(value, false);
}

export function escapeControlCharsPreservingNewlines(value: string): string {
  return escapeText(value, true);
}

function escapeBytes(bytes: Uint8Array, escapeControls: boolean): string {
  let output = '';
  for (const byte of bytes) {
    if (byte === 0x0a || byte === 0x0d || byte === 0x09) {
      output += escapeControls
        ? CONTROL_ESCAPES[byte]
        : String.fromCharCode(byte);
    } else if (byte >= 0x20 && byte <= 0x7e) {
      output += String.fromCharCode(byte);
    } else {
      output += `\\x${byte.toString(16).padStart(2, '0')}`;
    }
  }
  return output;
}

export function escapePathBytes(bytes: Uint8Array): string {
  return escapeBytes(bytes, true);
}

export function escapeBinaryText(bytes: Uint8Array): string {
  return escapeBytes(bytes, false);
}

export function formatNonUtf8TextDisplay(bytes: Uint8Array): string {
  return `${escapeBinaryText(bytes)} [${encodeBytesIdentity(bytes)}]`;
}

export function formatNonUtf8PathDisplay(
  displayBytes: Uint8Array,
  identityBytes = displayBytes,
): string {
  return `${escapePathBytes(displayBytes)} [${encodeBytesIdentity(identityBytes)}]`;
}

function startsWithBytes(bytes: Uint8Array, prefix: Uint8Array): boolean {
  if (prefix.length > bytes.length) {
    return false;
  }
  for (let index = 0; index < prefix.length; index += 1) {
    if (bytes[index] !== prefix[index]) {
      return false;
    }
  }
  return true;
}

type BytePathStyle = 'posix' | 'windows';

function looksWindowsText(value: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(value) || value.startsWith('\\\\');
}

function getBytePathStyle(rawBytes: Uint8Array, cwd: string): BytePathStyle {
  if (looksWindowsText(cwd)) {
    return 'windows';
  }

  if (
    isAlphaByte(rawBytes[0]) &&
    rawBytes[1] === 0x3a &&
    (rawBytes[2] === 0x2f || rawBytes[2] === 0x5c)
  ) {
    return 'windows';
  }

  if (rawBytes[0] === 0x5c && rawBytes[1] === 0x5c) {
    return 'windows';
  }

  return 'posix';
}

function isSepByte(byte: number | undefined, style: BytePathStyle): boolean {
  if (style === 'windows') {
    return byte === 0x2f || byte === 0x5c;
  }

  return byte === 0x2f;
}

function isAlphaByte(byte: number | undefined): boolean {
  return (
    byte !== undefined &&
    ((byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a))
  );
}

function isAbsoluteBytes(bytes: Uint8Array, style: BytePathStyle): boolean {
  if (bytes.length === 0) {
    return false;
  }

  if (style === 'posix') {
    return bytes[0] === 0x2f;
  }

  if (isSepByte(bytes[0], style)) {
    return true;
  }

  return (
    isAlphaByte(bytes[0]) && bytes[1] === 0x3a && isSepByte(bytes[2], style)
  );
}

function pickSeparatorByte(
  base: Uint8Array,
  value: Uint8Array,
  style: BytePathStyle,
): number {
  if (style === 'windows' && (base.includes(0x5c) || value.includes(0x5c))) {
    return 0x5c;
  }

  return 0x2f;
}

function isRootPathText(value: string, style: BytePathStyle): boolean {
  if (style === 'windows') {
    return (
      /^[a-zA-Z]:[\\/]$/.test(value) ||
      /^\\\\[^\\/]+[\\/][^\\/]+[\\/]?$/.test(value)
    );
  }

  return value === '/';
}

function trimTrailingSeparators(value: string, style: BytePathStyle): string {
  if (value.length === 0 || isRootPathText(value, style)) {
    return value;
  }

  let end = value.length;
  while (end > 0) {
    const char = value[end - 1];
    const isSep =
      style === 'windows' ? char === '/' || char === '\\' : char === '/';
    if (!isSep) {
      break;
    }

    const candidate = value.slice(0, end);
    if (isRootPathText(candidate, style)) {
      break;
    }

    end -= 1;
  }

  return value.slice(0, end);
}

function hasPathPrefixBytes(
  bytes: Uint8Array,
  prefix: Uint8Array,
  style: BytePathStyle,
): boolean {
  if (!startsWithBytes(bytes, prefix)) {
    return false;
  }

  if (bytes.length === prefix.length) {
    return true;
  }

  if (isSepByte(prefix[prefix.length - 1], style)) {
    return true;
  }

  return isSepByte(bytes[prefix.length], style);
}

function joinPathBytes(
  base: Uint8Array,
  value: Uint8Array,
  style: BytePathStyle,
): Uint8Array {
  if (base.length === 0) {
    return Buffer.from(value);
  }

  if (isSepByte(base[base.length - 1], style)) {
    return Buffer.concat([Buffer.from(base), Buffer.from(value)]);
  }

  return Buffer.concat([
    Buffer.from(base),
    Buffer.from([pickSeparatorByte(base, value, style)]),
    Buffer.from(value),
  ]);
}

export function buildPathFromBytes(
  rawBytes: Uint8Array,
  cwd: string,
): {
  absolutePath: string;
  displayPath: string;
  replayPath?: string;
  nonUtf8Path: boolean;
  pathKey: string;
} {
  const decoded = tryDecodeUtf8(rawBytes);
  if (decoded !== undefined) {
    const absolutePath = resolveAbsolutePath(decoded, cwd);
    return {
      absolutePath,
      displayPath: getDisplayPath(absolutePath, cwd),
      replayPath: absolutePath,
      nonUtf8Path: false,
      pathKey: `utf8:${absolutePath}`,
    };
  }

  const style = getBytePathStyle(rawBytes, cwd);
  const normalizedCwd = trimTrailingSeparators(cwd, style);
  const cwdBytes = Buffer.from(normalizedCwd);
  const absoluteBytes = isAbsoluteBytes(rawBytes, style)
    ? Buffer.from(rawBytes)
    : joinPathBytes(cwdBytes, rawBytes, style);
  const absoluteIdentity = encodeBytesIdentity(absoluteBytes);
  const displayBytes =
    !isRootPathText(normalizedCwd, style) &&
    hasPathPrefixBytes(absoluteBytes, cwdBytes, style)
      ? absoluteBytes.subarray(cwdBytes.length + 1)
      : absoluteBytes;

  return {
    absolutePath: absoluteIdentity,
    displayPath: formatNonUtf8PathDisplay(displayBytes, absoluteBytes),
    nonUtf8Path: true,
    pathKey: absoluteIdentity,
  };
}
