/**
 * docs/start/first-agent.md: an assistant on pi, one conversation per key.
 *
 *   OPENAI_API_KEY=… node docs/first-agent.ts       # pi's OpenAI provider reads its key from this process's environment
 */
// #region program
import * as restate from '@restatedev/actors';
import { pi } from '@restatedev/agents/pi';

const agent = pi({ model: 'openai/gpt-6-sol' });

const assistant = restate.actor({
  name: 'assistant',
  handlers: {
    chat: (ctx, message: string) => agent.ask(ctx, message),
  },
  views: {
    history: (ctx) => agent.transcript(ctx),
  },
});

await restate.serve(assistant);
// #endregion
