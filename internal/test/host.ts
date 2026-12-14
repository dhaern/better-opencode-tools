import { expect, mock } from 'bun:test';
import type { Plugin } from '@opencode/plugin';
import type {
  Info,
  ToolContext,
  ToolEditor,
} from '@opencode/plugin/promise/tool';
import type { ToolContext as V1Context } from '@opencode-ai/plugin';
import type { adaptTool } from '../src/host/adapter';
import { createTempTracker } from './workspace';

export function createRepoContext(directory: string, worktree = directory) {
  return { directory, worktree } as const;
}

export function createExecutionContext(
  directory: string,
  worktree = directory,
) {
  return {
    ...createRepoContext(directory, worktree),
    ask: mock<V1Context['ask']>(async () => undefined),
    metadata: mock<V1Context['metadata']>(() => undefined),
    abort: new AbortController().signal,
    sessionID: 'session-1',
    messageID: 'message-1',
    agent: 'explorer',
  } as const;
}

type Ask = Parameters<Plugin.Context['permission']['assert']>[0];
type HostOptions = {
  get?: ToolEditor['get'];
  options?: Plugin.Context['options'];
  reject?: Error;
  project?: string;
};

export function testHost(plugin: Plugin.Plugin) {
  const { createDir: temp } = createTempTracker();

  async function registered(
    directory: string,
    {
      options = {},
      reject,
      project = directory,
      get = () => undefined,
    }: HostOptions = {},
  ) {
    const asks: Ask[] = [];
    const progress: unknown[] = [];
    const tools: Info[] = [];
    let transforms = 0;
    await plugin.setup({
      location: { directory, project: { id: 'project', directory: project } },
      options,
      permission: {
        assert: async (input: Ask) => {
          asks.push(input);
          if (reject) throw reject;
        },
      },
      tool: {
        transform: async (
          fn: (editor: Pick<ToolEditor, 'add' | 'get'>) => void,
        ) => {
          transforms++;
          fn({ get, add: (tool) => tools.push(tool) });
        },
      },
    } as unknown as Plugin.Context);
    expect(transforms).toBe(1);
    expect(tools).toHaveLength(1);
    const [tool] = tools;
    expect(tool.options).toEqual({ codemode: false });
    const { validate, jsonSchema } = (
      tool.input as ReturnType<typeof adaptTool>['input']
    )['~standard'];
    async function parse(input: unknown) {
      const result = await validate(input);
      if (result.issues) throw new Error(JSON.stringify(result.issues));
      return result.value;
    }
    const toolCtx = {
      sessionID: 'session',
      agent: 'agent',
      messageID: 'message',
      id: 'call',
      signal: new AbortController().signal,
      progress: async (value: unknown) => {
        progress.push(value);
      },
    } as ToolContext;
    return { tool, jsonSchema, parse, asks, progress, toolCtx };
  }

  return { temp, registered };
}
