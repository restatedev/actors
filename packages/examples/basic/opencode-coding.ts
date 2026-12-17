/**
 * OpenCode as a coding agent on a Restate actor, with OpenCode's own tools
 * (read, write, edit, grep, glob, shell) and no tool of ours.
 * Each user key works in its own directory, coder/<key> in the system's
 * temporary directory, and keeps its OpenCode session in its own `opencode`
 * database.
 *
 *   OPENAI_API_KEY=... node basic/opencode-coding.ts
 *   # Start Restate in another terminal: see docs/start/first-actor.md ("Run it")
 *   npx @restatedev/restate -y deployments register http://host.docker.internal:9080
 *   curl localhost:8080/coder/alice/chat --json '"Write fizzbuzz.py for 1 to 15, run it, and show me the output"'
 *     # => the assistant's answer, in the model's words
 *   curl localhost:8080/coder/alice/files
 *     # => ["fizzbuzz.py"]
 *   cat "$(node -p 'os.tmpdir()')/coder/alice/fizzbuzz.py"
 *   curl localhost:8080/coder/alice/history
 *     # => [{"role":"user","text":"..."},{"role":"tool call","text":"write"},{"role":"tool call","text":"shell"},...]
 *
 * The shell tool runs commands as this process's user, with this process's
 * environment (OPENAI_API_KEY included), and can reach every file this process
 * can: run it in a container or a sandbox. grep and glob need ripgrep (`rg`).
 */
import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import * as restate from '@restatedev/actors';
import { opencode } from '@restatedev/agents/opencode';

// Outside any git repository: inside one, OpenCode takes the repository for the agent's project, and its AGENTS.md.
const WORKSPACES = join(tmpdir(), 'coder');

// The key comes from the caller's URL: keep it a plain name, so a directory never lands outside WORKSPACES.
function workspace(key: string): string {
  if (!/^[\w-]+$/.test(key)) throw new restate.TerminalError(`not a workspace name: ${key}`);
  return join(WORKSPACES, key);
}

// #region agent
const agent = opencode({
  config: {
    default_agent: 'build',
    provider: { openai: { options: { apiKey: '{env:OPENAI_API_KEY}' } } },
    // OpenCode waits for a person in two places. Nobody is here to answer, so the turn would wait until cancelled:
    permissions: [
      // Its question tool, which asks the user to choose: removed, so the model decides by itself.
      { action: 'question', resource: '*', effect: 'deny' },
      // Its approval before it reads a .env file: refused, so the model is told it may not.
      { action: 'read', resource: '*.env', effect: 'deny' },
      { action: 'read', resource: '*.env.*', effect: 'deny' },
    ],
  },
  model: { providerID: 'openai', id: 'gpt-6-sol' },
  agent: 'build',
  directory: (ctx) => workspace(ctx.key),
});
// #endregion

const coder = restate.actor({
  name: 'coder',
  handlers: {
    chat: (ctx, message: string) => agent.ask(ctx, message),
  },
  views: {
    history: (ctx) => agent.transcript(ctx),
    // The files on disk, as they are now, even while a turn runs.
    files: async (ctx) => {
      const dir = workspace(ctx.key);
      if (!existsSync(dir)) return [];
      const entries = await readdir(dir, { recursive: true, withFileTypes: true });
      return entries
        .filter((entry) => entry.isFile())
        .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
        .toSorted();
    },
  },
});

await restate.serve(coder);
