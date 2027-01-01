export const GREP_TOOL_ID = 'grep';
export const RG_BINARY = 'rg';
export const GREP_BINARY = 'grep';

export const GREP_DESCRIPTION = `Local content search (bgrep or ripgrep, GNU grep fallback).

Base args: pattern, path?, include?. Use for content/code search, not file name matching.`;

export const DEFAULT_GREP_TIMEOUT_MS = 80_000;
export const MAX_GREP_TIMEOUT_MS = 140_000;

export const DEFAULT_GREP_LIMIT = 300;
export const MAX_GREP_LIMIT = 5_000;
export const MAX_MTIME_DISCOVERY_FILES = 5_000;

export const DEFAULT_GREP_CONTEXT = 0;
export const MAX_GREP_CONTEXT = 50;

export const DEFAULT_GREP_MAX_CONCURRENCY = 2;
export const DEFAULT_GREP_RETRY_COUNT = 1;
export const DEFAULT_GREP_RETRY_DELAY_MS = 150;

export const CONTEXT_BUFFER_MULTIPLIER = 2;
export const MAX_LINE_LENGTH = 2_000;
export const MAX_STDERR_CHARS = 20_000_000;
