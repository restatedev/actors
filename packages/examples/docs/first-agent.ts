/**
 * docs/start/first-agent.md: an assistant on pi, one conversation per key.
 *
 *   OPENAI_API_KEY=… node docs/first-agent.ts       # pi's OpenAI provider reads its key from this process's environment
 */
// #region program
import * as restate from '@restatedev/actors';
import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { pi } from '@restatedev/agents/pi';

const models = createModels();
models.setProvider(openaiProvider());
const agent = pi({ models, agent: { model: { provider: 'openai', modelId: 'gpt-6-sol' } } });

const assistant = restate.actor({
  name: 'assistant',
  handlers: {
    chat: (ctx, message: string) => agent.ask(ctx, message),
    history: (ctx) => agent.messages(ctx),
  },
});

await restate.serve(assistant);
// #endregion
