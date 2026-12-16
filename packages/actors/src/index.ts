// Actors on Restate: the state of each key is a SQL database. This
// module is the Restate SDK (`import * as restate from '@restatedev/actors'`)
// plus `restate.actor` (example in actor.ts).
// See README.md.

// The SDK, plus additions. `Client`, `SendClient`, `Target`, `serve` and
// `connect` replace the SDK exports of the same name.
export * from '@restatedev/restate-sdk';
export type { Database, DatabaseReader, DatabaseWriter, Row, SqlParam, SqlValue, Transaction } from './session.ts';
export type { Step } from './schema.ts';
export {
  actor,
  ctx,
  type ActorContext,
  type Cancel,
  type Entry,
  type HandlerOptions,
  type Invocation,
  type InvocationTarget,
  type ViewContext,
  type ViewInvocation,
} from './actor.ts';
export type { CallOptions, Client, Rpc, Send, SendClient, SendOptions, Target } from './calls.ts';
export { remote } from './calls.ts';
// See serve.ts.
export { connect, serve, served } from './serve.ts';
