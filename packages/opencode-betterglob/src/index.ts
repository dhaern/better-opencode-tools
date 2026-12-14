import type { Plugin, PluginModule } from '@opencode-ai/plugin';
import { createGlobRenderMetadataHook } from './hooks/glob-render-metadata';
import { createGlobTool } from './tools/glob/tool';
import { initLogger } from './utils/logger';
import { setup } from './v2/plugin';

const server: Plugin = async (ctx) => {
  initLogger(ctx.project.id);
  return {
    tool: { glob: createGlobTool(ctx) },
    'tool.execute.after': createGlobRenderMetadataHook()['tool.execute.after'],
  };
};

export default {
  id: 'opencode-betterglob',
  server,
  setup,
} satisfies PluginModule & { setup: typeof setup };
