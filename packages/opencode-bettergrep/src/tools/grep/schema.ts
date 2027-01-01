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
  pattern: z.string().min(1).describe('Regex to match.'),
  path: z.string().optional().describe('Default: project dir.'),
  paths: z.array(z.string().min(1)).optional().describe('Overrides path.'),
  include: z.string().optional(),
  globs: z.array(z.string()).optional().describe('rg globs; ! negates.'),
  exclude_globs: z.array(z.string()).optional(),
  output_mode: z
    .enum(['content', 'files_with_matches', 'count'])
    .default('content'),
  case_sensitive: z.boolean().default(true),
  smart_case: z.boolean().default(false).describe('Lowercase ignores case.'),
  word_regexp: z.boolean().default(false),
  context: z
    .number()
    .int()
    .min(0)
    .default(DEFAULT_GREP_CONTEXT)
    .describe(`Max ${MAX_GREP_CONTEXT}.`),
  before_context: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(`Max ${MAX_GREP_CONTEXT}.`),
  after_context: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(`Max ${MAX_GREP_CONTEXT}.`),
  max_results: z
    .number()
    .int()
    .positive()
    .max(MAX_GREP_LIMIT)
    .default(DEFAULT_GREP_LIMIT)
    .describe('Matches or files.'),
  max_count_per_file: z.number().int().positive().optional(),
  timeout_ms: z
    .number()
    .int()
    .positive()
    .max(MAX_GREP_TIMEOUT_MS)
    .default(DEFAULT_GREP_TIMEOUT_MS),
  hidden: z.boolean().default(true),
  follow_symlinks: z.boolean().default(false),
  fixed_strings: z.boolean().default(false).describe('Literal match.'),
  invert_match: z.boolean().default(false),
  multiline: z.boolean().default(false),
  multiline_dotall: z.boolean().default(false),
  pcre2: z.boolean().default(false).describe('PCRE2 engine.'),
  file_type: z.string().optional().describe('e.g. ts.'),
  file_types: z.array(z.string()).optional(),
  exclude_file_types: z.array(z.string()).optional(),
  max_filesize: z.string().optional().describe('e.g. 1M.'),
  sort_by: z.enum(['none', 'path', 'mtime']).default('none'),
  sort_order: z.enum(['asc', 'desc']).optional(),
};
