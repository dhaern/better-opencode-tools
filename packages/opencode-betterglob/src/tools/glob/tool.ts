import { resolveOpenCodeEffect } from '@better-opencode/internal/host/effects';
import {
  containsPath,
  createPathExpander,
} from '@better-opencode/internal/host/paths';
import {
  type PluginInput,
  type ToolDefinition,
  tool,
} from '@opencode-ai/plugin';
import { raceSignal } from '../../utils/abort';
import { GLOB_DESCRIPTION, GLOB_TOOL_ID } from './constants';
import { formatGlobResult } from './format';
import { normalizeGlobInputAsync, resolveGlobScope } from './normalize';
import { type ResolvedGlobCli, resolveGlobCliAsync } from './resolver';
import { runRipgrep } from './runner';
import { globArgsSchema } from './schema';
import {
  askExternalDirectory,
  askRipgrepAutoInstall,
  baseMetadata,
  emit,
  failureMetadata,
  resultMetadata,
  title,
} from './tool-adapter';
import {
  AutoClock,
  abortReason,
  RUNNER_ABORT_GRACE_MS,
  raceAbort,
} from './tool-deadline';
import type { GlobRunner, GlobToolInput, NormalizedGlobInput } from './types';

interface CreateGlobToolOptions {
  run?: GlobRunner;
  resolveCli?: (
    signal?: AbortSignal,
  ) => ResolvedGlobCli | Promise<ResolvedGlobCli>;
}

export function createGlobTool(
  pluginCtx: PluginInput,
  options: CreateGlobToolOptions = {},
): ToolDefinition {
  const run = options.run ?? runRipgrep;
  const resolveCli =
    options.resolveCli ??
    ((signal?: AbortSignal) => resolveGlobCliAsync(undefined, signal));
  return tool({
    description: GLOB_DESCRIPTION,
    args: globArgsSchema,
    async execute(args, ctx) {
      // Keep the plugin schema boundary explicit; inferring it via satisfies
      // exposes non-portable plugin types (TS2742) in declaration output.
      const raw = args as unknown as GlobToolInput;
      let input: NormalizedGlobInput | undefined;
      let stage: 'normalize' | 'permission' | 'execution' = 'normalize';

      try {
        const scope = resolveGlobScope(raw, ctx, pluginCtx);
        stage = 'permission';

        await raceAbort(
          () =>
            resolveOpenCodeEffect(
              ctx.ask({
                permission: GLOB_TOOL_ID,
                patterns: [raw.pattern],
                always: ['*'],
                metadata: baseMetadata(raw),
              }),
            ),
          ctx.abort,
        );

        const clock = new AutoClock(scope.timeoutMs, ctx.abort);
        const { signal } = clock;

        try {
          // Only trusted roots may be expanded before external_directory.
          const expand = createPathExpander(ctx);
          const directory = expand(scope.cwd);
          const trusted = (root: string, expanded: string) =>
            root !== expanded && containsPath(root, scope.resolvedPath)
              ? root
              : expanded;
          const preflight = {
            directory: trusted(scope.cwd, directory),
            worktree: trusted(scope.worktreeRoot, expand(scope.worktreeRoot)),
            searchPath: scope.resolvedPath,
          };
          await clock.permission(() => askExternalDirectory(ctx, preflight));

          stage = 'normalize';
          const normalizedInput = await raceAbort(
            () => normalizeGlobInputAsync(raw, ctx, pluginCtx, scope),
            signal,
          );
          input = normalizedInput;

          if (
            normalizedInput.searchPath !== preflight.searchPath ||
            normalizedInput.worktree !== preflight.worktree
          ) {
            await clock.permission(() =>
              askExternalDirectory(ctx, {
                directory,
                worktree: normalizedInput.worktree,
                searchPath: normalizedInput.searchPath,
              }),
            );
          }

          const cli = await raceAbort(() => resolveCli(signal), signal);
          if (cli.source === 'missing-rg') {
            await clock.permission(() => askRipgrepAutoInstall(ctx));
            // Authorization travels with the execution: the resolver refuses
            // to auto-install unless this flag was set after the permission.
            normalizedInput.allowAutoInstall = true;
          }

          const timeoutMs = Math.max(1, Math.floor(clock.remainingMs()));
          stage = 'execution';
          const result = await raceSignal(
            () =>
              run({ ...normalizedInput, timeoutMs }, signal, { cli, clock }),
            signal,
            { graceMs: RUNNER_ABORT_GRACE_MS, reason: abortReason },
          );
          const output = formatGlobResult(input, result);
          const metadata = resultMetadata(raw, input, result);
          const name = title(raw, input);
          await emit(ctx, name, metadata);
          return { title: name, output, metadata };
        } finally {
          clock.dispose();
        }
      } catch (error) {
        await emit(
          ctx,
          title(raw, input),
          failureMetadata(raw, stage, error, input),
        );
        throw error;
      }
    },
  });
}
