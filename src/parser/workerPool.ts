import { Worker } from 'node:worker_threads';
import { join } from 'node:path';
import { cpus } from 'node:os';
import type {
  FileParseResult,
  ParseFileRequest,
  ParseRequest,
  ParseSymbolsRequest,
  ParseSymbolsResult,
  ResolveCallsRequest,
  ResolveCallsResult,
  WorkerOutbound,
} from './types';

export interface ParseFilesInput {
  workspaceRoot: string;
  files: Array<{ absolutePath: string; content?: string }>;
  tsconfigs: Array<{ configPath: string; baseDir: string }>;
  /** High priority jumps ahead of background prefetch */
  priority?: 'high' | 'low';
}

export interface ParseFileInput {
  workspaceRoot: string;
  file: { absolutePath: string; content?: string };
  tsconfigs: Array<{ configPath: string; baseDir: string }>;
}

export interface ParseSymbolsInput {
  file: { absolutePath: string; content?: string };
}

export interface ResolveCallsInput {
  workspaceRoot: string;
  filePath: string;
  functionName: string;
  tsconfigs: Array<{ configPath: string; baseDir: string }>;
  content?: string;
}

/** Thrown for tasks that were queued or in flight when the pool was disposed. */
export class WorkerPoolDisposedError extends Error {
  constructor(message = 'WorkerPool disposed') {
    super(message);
    this.name = 'WorkerPoolDisposedError';
  }
}

export interface WorkerPoolStats {
  workers: number;
  inFlight: number;
  queuedHigh: number;
  queuedLow: number;
  /** Workers replaced after an error or unexpected exit since construction. */
  workersReplaced: number;
  disposed: boolean;
}

/** Pool lifecycle, for the CodeMap output log. `worker` is a small per-pool number. */
export type WorkerPoolEvent =
  | { kind: 'spawn'; worker: number }
  | { kind: 'ready'; worker: number; ms: number }
  | { kind: 'grow'; workers: number }
  | { kind: 'task'; worker: number; id: string; type: string; priority: 'high' | 'low'; queuedHigh: number; queuedLow: number }
  | { kind: 'done'; worker: number; id: string; type: string; ms: number; ok: boolean; error?: string }
  | { kind: 'startTimeout'; worker: number; ms: number }
  | { kind: 'exit'; worker: number; code: number };

/** Default time a worker may take to load before it is declared stuck. */
export const DEFAULT_WORKER_START_TIMEOUT_MS = 20_000;

type Pending =
  | {
      kind: 'parse';
      resolve: (results: FileParseResult[]) => void;
      reject: (err: Error) => void;
      priority: 'high' | 'low';
      request: ParseRequest | ParseFileRequest;
    }
  | {
      kind: 'symbols';
      resolve: (result: ParseSymbolsResult) => void;
      reject: (err: Error) => void;
      priority: 'high' | 'low';
      request: ParseSymbolsRequest;
    }
  | {
      kind: 'resolve';
      resolve: (result: ResolveCallsResult) => void;
      reject: (err: Error) => void;
      priority: 'high' | 'low';
      request: ResolveCallsRequest;
    };

/**
 * Manages a pool of Node worker_threads for AST parsing.
 * Multiple workers with a priority queue (user expands jump ahead of prefetch).
 *
 * Failure semantics:
 * - A worker error or unexpected exit rejects only the tasks that were assigned
 *   to that worker; tasks on healthy workers are unaffected.
 * - The failed worker is replaced and queued work continues on the new worker.
 * - dispose() rejects every queued and in-flight task with
 *   WorkerPoolDisposedError, terminates all workers, and never spawns
 *   replacements. Tasks submitted after dispose() are rejected immediately.
 */
export class WorkerPool {
  private workers: Worker[] = [];
  private readonly pending = new Map<string, Pending>();
  /** Which worker each in-flight task was posted to. */
  private readonly taskWorker = new Map<string, Worker>();
  private readonly highPriorityQueue: Pending[] = [];
  private readonly lowPriorityQueue: Pending[] = [];
  private readonly workerTaskCount = new Map<Worker, number>();
  private readonly workerScript: string;
  private readonly maxOldSpaceSizeMb: number;
  private readonly numWorkers: number;
  private nextId = 1;
  /** Worker still loading its modules; no other worker starts meanwhile. */
  private booting: Worker | null = null;
  private readonly onEvent?: (e: WorkerPoolEvent) => void;
  private readonly startTimeoutMs: number;
  private nextWorkerNo = 1;
  private readonly workerNo = new Map<Worker, number>();
  private readonly startedAt = new Map<Worker, number>();
  private readonly startTimers = new Map<Worker, ReturnType<typeof setTimeout>>();
  private readonly ready = new Set<Worker>();
  private readonly taskStart = new Map<string, { at: number; type: string }>();
  private disposed = false;
  private workersReplaced = 0;

  constructor(options?: {
    workerScript?: string;
    maxOldSpaceSizeMb?: number;
    numWorkers?: number;
    /** Lifecycle events (spawn, ready, task, done, startTimeout, exit). Must not throw; errors are ignored. */
    onEvent?: (e: WorkerPoolEvent) => void;
    /** A worker that has not loaded after this long is reported, its tasks fail, and it is replaced. */
    startTimeoutMs?: number;
  }) {
    this.onEvent = options?.onEvent;
    this.startTimeoutMs = options?.startTimeoutMs ?? DEFAULT_WORKER_START_TIMEOUT_MS;
    this.workerScript =
      options?.workerScript ??
      join(__dirname, 'parser', 'workers', 'parseWorker.js');
    this.maxOldSpaceSizeMb = options?.maxOldSpaceSizeMb ?? 1536;
    // Default to number of CPU cores minus 1 (leave one for main thread), minimum 1
    this.numWorkers =
      options?.numWorkers ?? Math.max(1, Math.floor(cpus().length * 0.8));

    // Initialize workers
    this.initializeWorkers();
  }

  stats(): WorkerPoolStats {
    return {
      workers: this.workers.length,
      inFlight: this.pending.size,
      queuedHigh: this.highPriorityQueue.length,
      queuedLow: this.lowPriorityQueue.length,
      workersReplaced: this.workersReplaced,
      disposed: this.disposed,
    };
  }

  /**
   * Start one worker. More start only while tasks are waiting, one at a time,
   * each after the previous reported ready: N workers loading TypeScript at
   * once fight over CPU and disk, and the user's first parse waited ~11 s
   * (vs ~2 s for a single cold worker).
   */
  private initializeWorkers(): void {
    this.addWorker();
  }

  private addWorker(): void {
    const worker = this.createWorker();
    this.workers.push(worker);
    this.workerTaskCount.set(worker, 0);
    this.booting = worker;
    if (this.workers.length > 1) {
      this.emitEvent({ kind: 'grow', workers: this.workers.length });
    }
  }

  private emitEvent(e: WorkerPoolEvent): void {
    try {
      this.onEvent?.(e);
    } catch {
      // Diagnostics must never break parsing.
    }
  }

  private markReady(worker: Worker): void {
    if (!this.ready.has(worker)) {
      this.ready.add(worker);
      clearTimeout(this.startTimers.get(worker));
      this.startTimers.delete(worker);
      this.emitEvent({
        kind: 'ready',
        worker: this.workerNo.get(worker) ?? 0,
        ms: Date.now() - (this.startedAt.get(worker) ?? Date.now()),
      });
    }
    if (this.booting === worker) {
      this.booting = null;
    }
  }

  /**
   * Watchdog: a worker that never loads (stuck, or paused by an attached
   * debugger) would otherwise hold its tasks forever with no error at all.
   */
  private onStartTimeout(worker: Worker): void {
    this.startTimers.delete(worker);
    if (this.disposed || this.ready.has(worker) || !this.workers.includes(worker)) {
      return;
    }
    // This timer runs on the extension host thread. When that thread was busy
    // past the deadline (a synchronous scan or trace), the worker's 'ready'
    // may already be queued: Node runs due timers before it delivers worker
    // messages, so look again once the queued messages have been handled
    // (setImmediate runs after that phase).
    setImmediate(() => this.confirmStartTimeout(worker));
  }

  private confirmStartTimeout(worker: Worker): void {
    if (this.disposed || this.ready.has(worker) || !this.workers.includes(worker)) {
      return;
    }
    const secs = this.startTimeoutMs / 1000;
    this.emitEvent({ kind: 'startTimeout', worker: this.workerNo.get(worker) ?? 0, ms: this.startTimeoutMs });
    this.failWorkerTasks(
      worker,
      new Error(
        `Parser worker did not start within ${secs} s. If CodeMap runs under the debugger (F5), ` +
          'try "Run Without Debugging" (Ctrl+F5); see the CodeMap output log for details.',
      ),
    );
    this.replaceWorker(worker);
    void worker.terminate();
    this.processQueue();
  }

  /** Add a worker if work is waiting, none is booting and we are below the cap. */
  private maybeGrow(): void {
    if (
      this.disposed ||
      this.booting ||
      this.workers.length >= this.numWorkers ||
      this.highPriorityQueue.length + this.lowPriorityQueue.length === 0
    ) {
      return;
    }
    this.addWorker();
  }

  private createWorker(): Worker {
    const worker = new Worker(this.workerScript, {
      resourceLimits: {
        maxOldGenerationSizeMb: this.maxOldSpaceSizeMb,
      },
    });
    const no = this.nextWorkerNo++;
    this.workerNo.set(worker, no);
    this.startedAt.set(worker, Date.now());
    this.emitEvent({ kind: 'spawn', worker: no });
    const timer = setTimeout(() => this.onStartTimeout(worker), this.startTimeoutMs);
    timer.unref?.();
    this.startTimers.set(worker, timer);

    worker.on('message', (msg: WorkerOutbound) => {
      // Any message means the worker is up (workers without a 'ready' message included).
      this.markReady(worker);
      if (msg.type === 'ready') {
        this.processQueue();
        return;
      }
      const pending = this.pending.get(msg.id);
      if (!pending) {
        // Unknown/duplicate response: nothing to settle.
        return;
      }

      this.pending.delete(msg.id);
      this.taskWorker.delete(msg.id);
      this.decrementTaskCount(worker);
      const started = this.taskStart.get(msg.id);
      this.taskStart.delete(msg.id);
      this.emitEvent({
        kind: 'done',
        worker: this.workerNo.get(worker) ?? 0,
        id: msg.id,
        type: started?.type ?? msg.type,
        ms: started ? Date.now() - started.at : 0,
        ok: msg.type !== 'error',
        ...(msg.type === 'error' ? { error: msg.message } : {}),
      });

      if (msg.type === 'error') {
        pending.reject(new Error(msg.message));
      } else if (msg.type === 'parseResult' && pending.kind === 'parse') {
        pending.resolve(msg.results);
      } else if (msg.type === 'parseSymbolsResult' && pending.kind === 'symbols') {
        pending.resolve(msg.result);
      } else if (
        msg.type === 'resolveCallsResult' &&
        pending.kind === 'resolve'
      ) {
        pending.resolve(msg.result);
      } else {
        pending.reject(new Error('Unexpected worker response type'));
      }

      // Process next task in queue now that a worker is free
      this.processQueue();
    });

    worker.on('error', (err) => {
      this.failWorkerTasks(worker, err);
      this.replaceWorker(worker);
      this.processQueue();
    });

    worker.on('exit', (code) => {
      clearTimeout(this.startTimers.get(worker));
      this.startTimers.delete(worker);
      if (!this.disposed) {
        this.emitEvent({ kind: 'exit', worker: this.workerNo.get(worker) ?? 0, code });
      }
      // Any exit while tasks are outstanding means those tasks will never be
      // answered — including code 0 (e.g. process.exit(0) inside the worker).
      this.failWorkerTasks(
        worker,
        this.disposed
          ? new WorkerPoolDisposedError()
          : new Error(`Parser worker exited with code ${code}`),
      );
      this.replaceWorker(worker);
      this.processQueue();
    });

    return worker;
  }

  private decrementTaskCount(worker: Worker): void {
    const current = this.workerTaskCount.get(worker) ?? 0;
    if (current > 0) {
      this.workerTaskCount.set(worker, current - 1);
    }
  }

  private incrementTaskCount(worker: Worker): void {
    const current = this.workerTaskCount.get(worker) ?? 0;
    this.workerTaskCount.set(worker, current + 1);
  }

  /** Reject only the tasks that were posted to `worker`. */
  private failWorkerTasks(worker: Worker, err: Error): void {
    for (const [id, owner] of [...this.taskWorker.entries()]) {
      if (owner !== worker) {
        continue;
      }
      const pending = this.pending.get(id);
      this.pending.delete(id);
      this.taskWorker.delete(id);
      this.taskStart.delete(id);
      pending?.reject(err);
    }
    this.workerTaskCount.set(worker, 0);
  }

  private replaceWorker(failedWorker: Worker): void {
    const index = this.workers.indexOf(failedWorker);
    if (index === -1) {
      return;
    }
    this.workers.splice(index, 1);
    this.workerTaskCount.delete(failedWorker);
    this.markReady(failedWorker);

    if (this.disposed) {
      return;
    }

    const worker = this.createWorker();
    this.workers.splice(index, 0, worker);
    this.workerTaskCount.set(worker, 0);
    this.booting ??= worker;
    this.workersReplaced += 1;
  }

  private enqueue(task: Pending): void {
    if (this.disposed) {
      task.reject(new WorkerPoolDisposedError());
      return;
    }
    if (task.priority === 'high') {
      this.highPriorityQueue.push(task);
    } else {
      this.lowPriorityQueue.push(task);
    }
    this.processQueue();
  }

  private processQueue(): void {
    if (this.disposed) {
      return;
    }

    // Process high priority queue first
    while (this.highPriorityQueue.length > 0) {
      const worker = this.getLeastBusyWorker();
      if (!worker) {
        break; // All workers busy
      }

      const task = this.highPriorityQueue.shift()!;
      this.assignTaskToWorker(worker, task);
    }

    // Then process low priority queue
    while (this.lowPriorityQueue.length > 0) {
      const worker = this.getLeastBusyWorker();
      if (!worker) {
        break; // All workers busy
      }

      const task = this.lowPriorityQueue.shift()!;
      this.assignTaskToWorker(worker, task);
    }

    this.maybeGrow();
  }

  /**
   * An idle worker, or null when every worker is busy. Workers parse
   * synchronously, so posting a second task to a busy worker would queue it in
   * that worker's message port, where a later high-priority task can't pass it.
   * Waiting tasks therefore stay in the pool's own priority queues.
   */
  private getLeastBusyWorker(): Worker | null {
    for (const worker of this.workers) {
      if ((this.workerTaskCount.get(worker) ?? 0) === 0) {
        return worker;
      }
    }
    return null;
  }

  private assignTaskToWorker(worker: Worker, task: Pending): void {
    this.pending.set(task.request.id, task);
    this.taskWorker.set(task.request.id, worker);
    this.incrementTaskCount(worker);
    this.taskStart.set(task.request.id, { at: Date.now(), type: task.request.type });
    this.emitEvent({
      kind: 'task',
      worker: this.workerNo.get(worker) ?? 0,
      id: task.request.id,
      type: task.request.type,
      priority: task.priority,
      queuedHigh: this.highPriorityQueue.length,
      queuedLow: this.lowPriorityQueue.length,
    });
    worker.postMessage(task.request);
  }

  public async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const t of this.startTimers.values()) {
      clearTimeout(t);
    }
    this.startTimers.clear();

    // Settle queued tasks: they will never run.
    const queued = [...this.highPriorityQueue, ...this.lowPriorityQueue];
    this.highPriorityQueue.length = 0;
    this.lowPriorityQueue.length = 0;
    for (const task of queued) {
      task.reject(new WorkerPoolDisposedError());
    }

    // Settle in-flight tasks: the workers are about to be terminated.
    for (const [id, pending] of [...this.pending.entries()]) {
      this.pending.delete(id);
      this.taskWorker.delete(id);
      pending.reject(new WorkerPoolDisposedError());
    }

    // Terminate all workers (exit handlers see `disposed` and do not respawn).
    const workers = this.workers;
    this.workers = [];
    await Promise.all(workers.map((worker) => worker.terminate()));

    this.workerTaskCount.clear();
  }

  parseFiles(input: ParseFilesInput): Promise<FileParseResult[]> {
    const id = String(this.nextId++);
    const request: ParseRequest = {
      type: 'parseFiles',
      id,
      workspaceRoot: input.workspaceRoot,
      files: input.files,
      tsconfigs: input.tsconfigs,
    };

    return new Promise((resolve, reject) => {
      this.enqueue({
        kind: 'parse',
        resolve,
        reject,
        priority: input.priority ?? 'high',
        request,
      });
    });
  }

  parseFile(input: ParseFileInput): Promise<FileParseResult> {
    const id = String(this.nextId++);
    const request: ParseFileRequest = {
      type: 'parseFile',
      id,
      workspaceRoot: input.workspaceRoot,
      file: input.file,
      tsconfigs: input.tsconfigs,
    };

    return new Promise((resolve, reject) => {
      this.enqueue({
        kind: 'parse',
        resolve: (results) => {
          resolve(
            results[0] ?? {
              filePath: input.file.absolutePath,
              imports: [],
              exports: [],
              symbols: [],
              dependencyPaths: [],
              dynamicImportPaths: [],
              error: 'Empty parse result',
            },
          );
        },
        reject,
        priority: 'high',
        request,
      });
    });
  }

  /** Syntax-only symbol list for one file (no tsconfig, no module resolution). */
  parseSymbols(input: ParseSymbolsInput): Promise<ParseSymbolsResult> {
    const id = String(this.nextId++);
    const request: ParseSymbolsRequest = {
      type: 'parseSymbols',
      id,
      file: input.file,
    };

    return new Promise((resolve, reject) => {
      this.enqueue({
        kind: 'symbols',
        resolve,
        reject,
        priority: 'high',
        request,
      });
    });
  }

  resolveCalls(input: ResolveCallsInput): Promise<ResolveCallsResult> {
    const id = String(this.nextId++);
    const request: ResolveCallsRequest = {
      type: 'resolveCalls',
      id,
      workspaceRoot: input.workspaceRoot,
      filePath: input.filePath,
      functionName: input.functionName,
      content: input.content,
      tsconfigs: input.tsconfigs,
    };

    return new Promise((resolve, reject) => {
      this.enqueue({
        kind: 'resolve',
        resolve,
        reject,
        priority: 'high',
        request,
      });
    });
  }
}
