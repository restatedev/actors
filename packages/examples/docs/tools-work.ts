/**
 * A tool that works itself: `read_page` fetches a web page of the hosts it
 * allows. In pi and LangGraph, slow work of the tool's own runs in
 * `ctx.working`; in OpenCode, the integration keeps each tool run alive.
 * docs/agents/tools.md.
 *
 *   OPENAI_API_KEY=… node docs/tools-work.ts
 */
import * as restate from '@restatedev/actors';
import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { defineTool } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';
import { tool } from '@langchain/core/tools';
import { createReactAgent } from '@langchain/langgraph/prebuilt';
import { ChatOpenAI } from '@langchain/openai';
import { z } from 'zod';
import { ask as piAsk } from '@restatedev/agents/pi';
import { ask as langGraphAsk, actorContext, SqlCheckpointSaver } from '@restatedev/agents/langgraph';
import { ask as openCodeAsk, type OpenCodeOptions } from '@restatedev/agents/opencode';
import type { Plugin } from '@opencode/plugin';

const LIMIT = 10_000;
// The model picks the URL: the tools fetch only from the hosts they name.
const HOSTS = new Set(['docs.restate.dev', 'en.wikipedia.org']);

// #region pi
const piReadPage = (ctx: restate.ActorContext) =>
  defineTool({
    name: 'read_page',
    description: 'Read a web page.',
    parameters: obj({ url: str() }),
    replay: 'safe',
    execute: async ({ url }, _api, context) => {
      const target = URL.parse(url);
      if (target?.protocol !== 'https:' || !HOSTS.has(target.hostname)) {
        return { isError: true, output: [{ type: 'text', text: `Only https pages of ${[...HOSTS].join(', ')}.` }] };
      }
      // Keep the attempt alive while the tool does slow work of its own.
      const text = await ctx.working(async () => {
        const page = await fetch(target, { signal: context.abortSignal, redirect: 'error' });
        return (await page.text()).slice(0, LIMIT);
      });
      return { output: [{ type: 'text', text }] };
    },
  });
// #endregion

// #region langgraph
const langGraphReadPage = tool(
  async ({ url }, config) => {
    const target = URL.parse(url);
    if (target?.protocol !== 'https:' || !HOSTS.has(target.hostname)) {
      return `Only https pages of ${[...HOSTS].join(', ')}.`;
    }
    // Keep the attempt alive while the tool does slow work of its own.
    return actorContext(config).working(async () => {
      const page = await fetch(target, { signal: config.signal, redirect: 'error' });
      return (await page.text()).slice(0, LIMIT);
    });
  },
  { name: 'read_page', description: 'Read a web page.', schema: z.object({ url: z.string() }) },
);
// #endregion

// #region opencode
const openCodeReadPage: Plugin.Plugin = {
  id: 'reader.tools',
  async setup(plugin) {
    const reg = await plugin.tool.transform((editor) => {
      for (const { id } of editor.list()) editor.remove(id);
      editor.add({
        name: 'read_page',
        description: 'Read a web page.',
        input: z.object({ url: z.string() }),
        options: { codemode: false },
        execute: async ({ url }, { signal }) => {
          const target = URL.parse(url);
          if (target?.protocol !== 'https:' || !HOSTS.has(target.hostname)) {
            return { content: `Only https pages of ${[...HOSTS].join(', ')}.` };
          }
          // OpenCode keeps each tool run alive itself.
          const page = await fetch(target, { signal, redirect: 'error' });
          return { content: (await page.text()).slice(0, LIMIT) };
        },
      });
    });
    return () => reg.dispose();
  },
};
// #endregion

const models = createModels();
models.setProvider(openaiProvider());
const piOptions = (ctx: restate.ActorContext) => ({
  models,
  agent: { model: { provider: 'openai', modelId: 'gpt-6-sol' } },
  tools: [piReadPage(ctx)],
});

const llm = new ChatOpenAI({ model: 'gpt-6-sol', useResponsesApi: true });
const langGraphApp = createReactAgent({ llm, tools: [langGraphReadPage], checkpointer: new SqlCheckpointSaver() });

const piReader = restate.actor({
  name: 'pi_reader',
  handlers: { chat: (ctx, message: string) => piAsk(ctx, piOptions(ctx), message) },
});
const langGraphReader = restate.actor({
  name: 'langgraph_reader',
  handlers: { chat: (ctx, message: string) => langGraphAsk(ctx, langGraphApp, message) },
});
const openCodeOptions: OpenCodeOptions = {
  config: {
    default_agent: 'build',
    provider: { openai: { options: { apiKey: '{env:OPENAI_API_KEY}' } } },
  },
  model: { providerID: 'openai', id: 'gpt-6-sol' },
  agent: 'build',
  plugins: [openCodeReadPage],
};
const openCodeReader = restate.actor({
  name: 'opencode_reader',
  handlers: { chat: (ctx, message: string) => openCodeAsk(ctx, openCodeOptions, message) },
});
await restate.serve(piReader, langGraphReader, openCodeReader);
