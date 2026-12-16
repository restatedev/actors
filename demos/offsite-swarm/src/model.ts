/**
 * Which model the agents use. Without `MODEL`, the scripted model of `scripted.ts`: no key, no network.
 *
 *   MODEL=anthropic/claude-sonnet-5-5 ANTHROPIC_API_KEY=… node src/main.ts
 *   MODEL=openai/gpt-6-sol OPENAI_API_KEY=… COORDINATOR_MODEL=openai/gpt-6-sol node src/main.ts
 *
 * pi-ai's built-in providers read their key from the environment.
 */
import type { ModelSpec } from '@restatedev/agents/pi';
import { scriptedModels } from './scripted.ts';

const real = process.env.MODEL as ModelSpec | undefined;

/** The models option of `pi(...)`: the scripted provider, or pi-ai's built-in providers when `MODEL` is set. */
export const models = real === undefined ? { models: scriptedModels() } : {};

export const attendeeModel: ModelSpec = real ?? 'scripted/attendee';
export const coordinatorModel: ModelSpec =
  (process.env.COORDINATOR_MODEL as ModelSpec | undefined) ?? real ?? 'scripted/coordinator';
