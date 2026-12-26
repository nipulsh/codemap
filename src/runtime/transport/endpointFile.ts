import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import {
  ENV_TRACE_ENDPOINT,
  ENV_TRACE_ENDPOINT_FILE,
  ENV_TRACE_TOKEN,
  MIN_TOKEN_LENGTH,
} from './protocol';

/**
 * Discovery file the extension writes while its trace server runs, so an
 * instrumented app can connect without manual configuration. Contains a
 * secret token: written owner-only (0600) on POSIX.
 */
export function defaultEndpointFilePath(): string {
  return join(homedir(), '.codemap', 'runtime', 'endpoint.json');
}

const EndpointFileSchema = z.object({
  version: z.literal(1),
  url: z.string(),
  token: z.string().min(MIN_TOKEN_LENGTH),
  pid: z.number(),
  createdAt: z.number(),
});

export type EndpointFile = z.infer<typeof EndpointFileSchema>;

export interface ResolvedTraceEndpoint {
  url: string;
  token: string;
  source: 'env' | 'file';
}

/** Only plain-http loopback targets are allowed: traces must never leave the machine. */
export function isLoopbackHttpUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:') {
    return false;
  }
  return url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]';
}

export function writeEndpointFile(path: string, info: { url: string; token: string }): void {
  const content: EndpointFile = {
    version: 1,
    url: info.url,
    token: info.token,
    pid: process.pid,
    createdAt: Date.now(),
  };
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // Write-then-rename so readers never see a half-written file.
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(content, null, 2), { mode: 0o600 });
  renameSync(tmp, path);
}

export function readEndpointFile(path: string): EndpointFile | undefined {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const parsed = EndpointFileSchema.safeParse(json);
  if (!parsed.success || !isLoopbackHttpUrl(parsed.data.url)) {
    return undefined;
  }
  return parsed.data;
}

/** Remove the file only if it still belongs to the server holding `token`. */
export function removeEndpointFile(path: string, token: string): boolean {
  const current = readEndpointFile(path);
  if (!current || current.token !== token) {
    return false;
  }
  try {
    unlinkSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Find the extension's ingest endpoint: explicit env vars win, then the
 * endpoint file (path overridable via CODEMAP_TRACE_ENDPOINT_FILE).
 */
export function resolveTraceEndpoint(
  options: {
    env?: Record<string, string | undefined>;
    endpointFilePath?: string;
  } = {},
): ResolvedTraceEndpoint | undefined {
  const env = options.env ?? process.env;
  const envUrl = env[ENV_TRACE_ENDPOINT];
  const envToken = env[ENV_TRACE_TOKEN];
  if (envUrl && envToken) {
    if (!isLoopbackHttpUrl(envUrl) || envToken.length < MIN_TOKEN_LENGTH) {
      return undefined;
    }
    return { url: envUrl, token: envToken, source: 'env' };
  }

  const filePath =
    options.endpointFilePath ?? env[ENV_TRACE_ENDPOINT_FILE] ?? defaultEndpointFilePath();
  const file = readEndpointFile(filePath);
  return file ? { url: file.url, token: file.token, source: 'file' } : undefined;
}
