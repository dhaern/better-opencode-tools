import { adaptTool, json } from '@better-opencode/internal/host/adapter';
import type { Plugin } from '@opencode/plugin';
import type { PluginInput } from '@opencode-ai/plugin';
import { READ_DESCRIPTION } from '../tools/read/constants';
import { hostOutputLimits } from '../tools/read/limits';
import { createReadTool } from '../tools/read/tool';

function virtual(input: unknown) {
  return (
    !!input &&
    typeof input === 'object' &&
    'path' in input &&
    typeof input.path === 'string' &&
    input.path.startsWith('skill://')
  );
}

export const setup: Plugin.Plugin['setup'] = async (ctx) => {
  const legacy = createReadTool({
    directory: ctx.location.directory,
    worktree: ctx.location.project.directory,
    readLimits: () => hostOutputLimits(ctx.options),
  } as unknown as PluginInput & {
    readLimits: () => ReturnType<typeof hostOutputLimits>;
  });
  const { filePath, ...args } = legacy.args;
  const adapted = adaptTool(ctx, 'read', legacy, {
    args: { path: filePath, ...args },
    description: READ_DESCRIPTION.replaceAll('filePath', 'path'),
    input: ({ path, ...rest }) => ({ ...rest, filePath: path }),
    metadata(metadata) {
      metadata.truncated = Boolean(
        metadata.has_more ||
          metadata.truncated_by_bytes ||
          metadata.truncated_by_line_length,
      );
    },
  });
  const local = adapted.input['~standard'];
  await ctx.tool.transform((editor) => {
    const previous = editor.get?.('read');
    // Before 2.2.6 the builtin treated skill URIs as local paths.
    if (!previous || /^2\.2\.[0-5]\b/.test(ctx.app?.version))
      return editor.add(adapted);

    editor.add({
      ...adapted,
      description: `${adapted.description}\n- Virtual skills accept skill://<id>/ paths`,
      input: {
        '~standard': {
          ...local,
          async validate(value: unknown) {
            if (!virtual(value)) return local.validate(value);
            // Keep omitted arguments absent: the native reader has its own page defaults.
            const schema = previous.input;
            if ('~standard' in schema) {
              const standard = schema['~standard'];
              if (
                standard &&
                typeof standard === 'object' &&
                'validate' in standard &&
                typeof standard.validate === 'function'
              )
                return standard.validate(value);
            }
            if (typeof schema === 'function') {
              const { Schema } = await import('effect');
              if (Schema.isSchema(schema))
                return Schema.toStandardSchemaV1(schema)['~standard'].validate(
                  value,
                );
            }
            return local.validate(value);
          },
        },
      },
      async execute(input, toolCtx) {
        if (!virtual(input)) return adapted.execute(input, toolCtx);
        const { content, metadata } = await previous.execute(input, toolCtx);
        return metadata ? { content, metadata: json(metadata) } : { content };
      },
    });
  });
};
