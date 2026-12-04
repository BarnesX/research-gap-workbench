// Per-request execution context (public multi-session mode).
// AsyncLocalStorage keeps session id and per-visitor LLM credentials scoped to
// the request and to background jobs started from that request.
import { AsyncLocalStorage } from 'node:async_hooks';

const storage = new AsyncLocalStorage();

export function isPublicMode() {
  return /^(1|true|yes)$/i.test(String(process.env.PUBLIC_MODE || '').trim());
}

export function runWithContext(ctx, fn) {
  return storage.run(ctx || {}, fn);
}

export function currentContext() {
  return storage.getStore() || null;
}

export function currentSessionId() {
  const ctx = currentContext();
  return ctx?.sessionId || null;
}

export function currentLlmConfig() {
  const ctx = currentContext();
  return ctx?.llm || null;
}
