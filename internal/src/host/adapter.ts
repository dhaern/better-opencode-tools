import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Plugin } from '@opencode/plugin';
import type { Info } from '@opencode/plugin/promise/tool';
import { type ToolDefinition, tool } from '@opencode-ai/plugin';
import {
  containsPath,
  createPathExpander,
  type PermissionContext,
  slash,
} from './paths';

type Options = {
  args?: ToolDefinition['args'];
  description?: string;
  input?: (input: Record<string, unknown>) => Record<string, unknown>;
  metadata?: (metadata: Record<string, unknown>, output: string) => void;
};

export const json = (value: Record<string, unknown>): Record<string, unknown> =>
  JSON.parse(JSON.stringify(value));

async function projectRoot(directory: string): Promise<string> {
  for (let current = directory; ; current = path.dirname(current)) {
    for (const marker of ['.git', '.hg']) {
      try {
        await stat(path.join(current, marker));
        return current;
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException).code !== 'ENOENT' &&
          (error as NodeJS.ErrnoException).code !== 'ENOTDIR'
        )
          return directory;
      }
    }
    if (path.dirname(current) === current) return directory;
  }
}

export function adaptTool(
  ctx: Plugin.Context,
  name: 'grep' | 'glob' | 'read',
  legacy: ToolDefinition,
  options: Options = {},
) {
  const object = tool.schema.object(options.args ?? legacy.args);
  const standard = object['~standard'];
  const inputSchema = tool.schema.toJSONSchema(object, {
    target: 'draft-2020-12',
    io: 'input',
  });
  const outputSchema = tool.schema.toJSONSchema(object, {
    target: 'draft-2020-12',
    io: 'output',
  });
  const { directory } = ctx.location;
  const worktree = ctx.location.project.directory;

  return {
    name,
    description: options.description ?? legacy.description,
    input: {
      '~standard': {
        version: 1,
        vendor: standard.vendor,
        validate: (value: unknown) => standard.validate(value),
        jsonSchema: { input: () => inputSchema, output: () => outputSchema },
      },
    },
    options: { codemode: false },
    async execute(input, toolCtx) {
      const expand = createPathExpander();
      const execution = {
        expandPermissionPath: expand,
        sessionID: toolCtx.sessionID,
        messageID: toolCtx.messageID,
        agent: toolCtx.agent,
        directory,
        worktree,
        abort: toolCtx.signal,
        async metadata(update) {
          try {
            await toolCtx.progress(json(update.metadata ?? {}));
          } catch {
            // Progress is best-effort.
          }
        },
        async ask(ask) {
          let resources = ask.patterns;
          let save = ask.always;
          if (ask.permission === 'external_directory') {
            save = await Promise.all(
              ask.patterns.map(async (pattern) =>
                slash(path.join(await projectRoot(path.dirname(pattern)), '*')),
              ),
            );
          } else if (name === 'read' && ask.permission === 'read') {
            const session = expand(directory);
            const project = expand(worktree);
            const resource = (base: string, absolute: string) => {
              const internal =
                containsPath(base, absolute) ||
                (project !== path.parse(project).root &&
                  containsPath(project, absolute));
              return slash(
                internal ? path.relative(base, absolute) || '.' : absolute,
              );
            };
            const lexical = resource(
              session,
              expand(String(ask.metadata.resolved_path)),
            );
            const access = String(ask.metadata.access_path);
            // A session opened through a junction can have a physical worktree.
            const physical =
              process.platform === 'win32' &&
              !containsPath(session, access) &&
              containsPath(project, access)
                ? await realpath(session).catch(() => session)
                : session;
            const real = resource(physical, access);
            resources = lexical === real ? [lexical] : [lexical, real];
            save = ['*'];
          }
          await ctx.permission.assert({
            sessionID: toolCtx.sessionID,
            agent: toolCtx.agent,
            action: ask.permission,
            resources,
            save,
            metadata: json(ask.metadata),
            source: {
              type: 'tool',
              messageID: toolCtx.messageID,
              id: toolCtx.id,
            },
          });
        },
      } satisfies PermissionContext;
      const result = await legacy.execute(
        options.input?.(input) ?? input,
        execution,
      );
      const output = typeof result === 'string' ? result : result.output;
      const metadata = typeof result === 'string' ? {} : { ...result.metadata };
      delete metadata.truncated;
      options.metadata?.(metadata, output);
      const attachments =
        typeof result === 'string' ? undefined : result.attachments;
      return {
        content: attachments?.length
          ? [
              { type: 'text' as const, text: output },
              ...attachments.map((attachment) => ({
                type: 'file' as const,
                uri: attachment.url,
                mime: attachment.mime,
                ...(attachment.filename === undefined
                  ? {}
                  : { name: attachment.filename }),
              })),
            ]
          : output,
        metadata: json(metadata),
      };
    },
  } satisfies Info;
}
