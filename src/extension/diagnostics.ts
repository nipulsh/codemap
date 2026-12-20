import type { WorkerPoolEvent } from '../parser/workerPool';

/** VS Code–free formatting for the "CodeMap" output log. */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogLine {
  level: LogLevel;
  text: string;
}

const SLOW_TASK_MS = 2000;

export function describePoolEvent(e: WorkerPoolEvent): LogLine {
  switch (e.kind) {
    case 'spawn':
      return { level: 'info', text: `worker #${e.worker} starting` };
    case 'ready':
      return { level: 'info', text: `worker #${e.worker} ready in ${e.ms} ms` };
    case 'grow':
      return { level: 'info', text: `pool grew to ${e.workers} workers` };
    case 'task':
      return {
        level: e.priority === 'high' ? 'info' : 'debug',
        text: `task ${e.id} ${e.type} (${e.priority}) → worker #${e.worker}; waiting: ${e.queuedHigh} high, ${e.queuedLow} low`,
      };
    case 'done':
      if (!e.ok) {
        return { level: 'warn', text: `task ${e.id} ${e.type} failed after ${e.ms} ms: ${e.error ?? 'unknown error'}` };
      }
      return { level: e.ms > SLOW_TASK_MS ? 'info' : 'debug', text: `task ${e.id} ${e.type} done in ${e.ms} ms` };
    case 'startTimeout':
      return {
        level: 'error',
        text: `worker #${e.worker} did not start within ${e.ms / 1000} s; its tasks failed and it was replaced (debugger attached? try Run Without Debugging)`,
      };
    case 'exit':
      return { level: 'warn', text: `worker #${e.worker} exited with code ${e.code}` };
  }
}

const MAX_MESSAGE_TEXT = 140;

/** "file:expand /ws/a.ts" — the message type and its target, truncated. */
export function describeMessage(msg: { type: string; payload?: unknown }): string {
  const p = (msg.payload ?? {}) as Record<string, unknown>;
  const target = p.path ?? p.nodeId ?? p.filePath ?? p.query;
  const text = typeof target === 'string' ? `${msg.type} ${target}` : msg.type;
  return text.length > MAX_MESSAGE_TEXT ? `${text.slice(0, MAX_MESSAGE_TEXT - 1)}…` : text;
}
