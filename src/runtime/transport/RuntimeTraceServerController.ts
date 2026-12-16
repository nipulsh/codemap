import type { RuntimeEventSink } from '../instrumentation/types';
import { TraceIngestServer } from './TraceIngestServer';
import { removeEndpointFile, writeEndpointFile } from './endpointFile';
import {
  ENV_TRACE_ENDPOINT,
  ENV_TRACE_TOKEN,
  type IngestResponse,
  type TraceEndpointInfo,
} from './protocol';

export interface RuntimeTraceServerControllerOptions {
  sink: RuntimeEventSink;
  endpointFilePath: string;
  port?: number;
  onBatch?: (result: IngestResponse) => void;
}

/**
 * VS Code–free lifecycle wrapper: owns the ingest server and the discovery
 * file. The extension layer only maps commands/settings onto this.
 */
export class RuntimeTraceServerController {
  private server: TraceIngestServer | undefined;
  private starting: Promise<TraceEndpointInfo> | undefined;
  private info: TraceEndpointInfo | undefined;

  constructor(private readonly options: RuntimeTraceServerControllerOptions) {}

  isRunning(): boolean {
    return this.info !== undefined;
  }

  getConnectionInfo(): TraceEndpointInfo | undefined {
    return this.info;
  }

  getEnvSnippet(): string | undefined {
    if (!this.info) {
      return undefined;
    }
    return `${ENV_TRACE_ENDPOINT}=${this.info.url}\n${ENV_TRACE_TOKEN}=${this.info.token}`;
  }

  start(): Promise<TraceEndpointInfo> {
    if (this.info) {
      return Promise.resolve(this.info);
    }
    if (!this.starting) {
      this.starting = this.doStart().finally(() => {
        this.starting = undefined;
      });
    }
    return this.starting;
  }

  private async doStart(): Promise<TraceEndpointInfo> {
    const server = new TraceIngestServer({
      sink: this.options.sink,
      port: this.options.port,
      onBatch: this.options.onBatch,
    });
    const info = await server.start();
    try {
      writeEndpointFile(this.options.endpointFilePath, info);
    } catch (err) {
      await server.stop();
      throw err;
    }
    this.server = server;
    this.info = info;
    return info;
  }

  async stop(): Promise<void> {
    if (this.starting) {
      await this.starting.catch(() => undefined);
    }
    const server = this.server;
    const info = this.info;
    this.server = undefined;
    this.info = undefined;
    if (info) {
      removeEndpointFile(this.options.endpointFilePath, info.token);
    }
    await server?.stop();
  }
}
