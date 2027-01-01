import { tool } from '@opencode-ai/plugin';
import {
  DEFAULT_GREP_CONTEXT,
  DEFAULT_GREP_LIMIT,
  DEFAULT_GREP_TIMEOUT_MS,
  MAX_GREP_CONTEXT,
  MAX_GREP_LIMIT,
  MAX_GREP_TIMEOUT_MS,
} from './constants';

const z = tool.schema;

export const grepArgsSchema: Record<string, unknown> = {
  pattern: z
    .string()
    .min(1)
    .describe('Regex pattern to search for in file contents.'),
  path: z.string().optional().describe('File/dir (default: project).'),
  paths: z
    .array(z.string().min(1))
    .optional()
    .describe('Files/dirs; overrides path.'),
  include: z.string().optional().describe("Glob, e.g. '*.ts'."),
  globs: z
    .array(z.string())
    .optional()
    .describe('Extra rg globs; !negations allowed.'),
  exclude_globs: z
    .array(z.string())
    .optional()
    .describe('Exclude globs (negated rg).'),
  output_mode: z
    .enum(['content', 'files_with_matches', 'count'])
    .default('content')
    .describe('content: lines; files_with_matches: paths; count: counts.'),
  case_sensitive: z.boolean().default(true),
  smart_case: z
    .boolean()
    .default(false)
    .describe('Smart-case (lowercase ignores case).'),
  word_regexp: z.boolean().default(false),
  context: z
    .number()
    .int()
    .min(0)
    .default(DEFAULT_GREP_CONTEXT)
    .describe(
      `Context lines (max ${MAX_GREP_CONTEXT}); fallback for before/after.`,
    ),
  before_context: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      `Lines before match (overrides context; max ${MAX_GREP_CONTEXT}).`,
    ),
  after_context: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      `Lines after match (overrides context; max ${MAX_GREP_CONTEXT}).`,
    ),
  max_results: z
    .number()
    .int()
    .positive()
    .max(MAX_GREP_LIMIT)
    .default(DEFAULT_GREP_LIMIT)
    .describe(
      `Limit (default ${DEFAULT_GREP_LIMIT}, max ${MAX_GREP_LIMIT}); matches or files.`,
    ),
  max_count_per_file: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Per-file cap (rg --max-count).'),
  timeout_ms: z
    .number()
    .int()
    .positive()
    .max(MAX_GREP_TIMEOUT_MS)
    .default(DEFAULT_GREP_TIMEOUT_MS),
  hidden: z
    .boolean()
    .default(true)
    .describe('Include hidden files (respects ignore).'),
  follow_symlinks: z.boolean().default(false),
  fixed_strings: z.boolean().default(false).describe('Literal match.'),
  invert_match: z.boolean().default(false),
  multiline: z.boolean().default(false).describe('Matches may span lines.'),
  multiline_dotall: z
    .boolean()
    .default(false)
    .describe('. matches newline (with multiline).'),
  pcre2: z.boolean().default(false).describe('Use PCRE2 regex engine.'),
  file_type: z.string().optional().describe('rg type, e.g. ts.'),
  file_types: z.array(z.string()).optional().describe('rg types to include.'),
  exclude_file_types: z
    .array(z.string())
    .optional()
    .describe('rg types to exclude.'),
  max_filesize: z.string().optional().describe('rg max file size, e.g. 1M.'),
  sort_by: z
    .enum(['none', 'path', 'mtime'])
    .default('none')
    .describe('Order: path | mtime.'),
  sort_order: z.enum(['asc', 'desc']).optional().describe('asc | desc.'),
};
