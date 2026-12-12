import type { ZodType } from "zod";
import type { ApiClient, ApiError } from "./client";
import { parseWithFallback } from "./schema";

type ApiErrorConstructor = new (
  message: string,
  status: number,
  statusText: string,
  body?: unknown,
  retryAfterMs?: number,
) => ApiError;
let ApiErrorImpl: ApiErrorConstructor;

// Registered by client.ts after its upstream class exists. Keeping this module
// type-only prevents fork modules imported before the client from cycling back
// into the client installer.
export function installLabrastroApiError(constructor: ApiErrorConstructor): void {
  ApiErrorImpl = constructor;
}

// Reuse the upstream transport (auth, CSRF retry, workspace headers and HTTP
// errors). A rename or signature change of its TS-private fetch fails here.
export function clientFetch<T>(client: ApiClient, path: string, init?: RequestInit): Promise<T> {
  return (client as unknown as { fetch: ApiClient["fetch"] }).fetch<T>(path, init);
}

/** Raw transport for fork-owned multipart uploads and downloads. */
export function clientFetchRaw(
  client: ApiClient,
  path: string,
  init?: RequestInit & { extraHeaders?: Record<string, string>; readOnly?: boolean },
): Promise<Response> {
  // ApiClient.fetchRaw is TS-private; this fork module intentionally reuses its transport.
  const transport = client as unknown as {
    fetchRaw: (path: string, init?: RequestInit & { extraHeaders?: Record<string, string>; readOnly?: boolean }) => Promise<Response>;
  };
  return transport.fetchRaw(path, init);
}

/** Reject collisions before installing any method, including inherited names. */
export function installLabrastroApiMethods(
  target: { prototype: object },
  methods: Record<string, (...args: never[]) => unknown>,
): void {
  for (const name of Object.keys(methods)) {
    if (name in target.prototype) {
      throw new Error(`Labrastro API method conflicts with existing method: ${name}`);
    }
  }
  for (const [name, method] of Object.entries(methods)) {
    Object.defineProperty(target.prototype, name, {
      value: method,
      writable: true,
      configurable: true,
      enumerable: false,
    });
  }
}

/** Install the explicit upstream-method extensions owned by labrastro-api. */
export function installLabrastroApiOverrides(
  target: { prototype: object },
  methods: Record<string, (...args: never[]) => unknown>,
): void {
  for (const [name, method] of Object.entries(methods)) {
    Object.defineProperty(target.prototype, name, {
      value: method,
      writable: true,
      configurable: true,
      enumerable: false,
    });
  }
}

// Like upstream parseSearchIndexResponse, reject an unreadable response after
// logging through parseWithFallback. A stable code lets views localize it.
// As in parseWithFallback, T follows the caller's contract: upstream schemas
// can accept wider enum values than their handwritten public types.
export function parseRequiredResponse<T>(raw: unknown, schema: ZodType, endpoint: string): T {
  const parsed = parseWithFallback<T | null>(raw, schema, null, { endpoint });
  if (parsed === null) {
    throw new ApiErrorImpl(`Unreadable response from ${endpoint}`, 0, "", {
      code: "response_unreadable",
    });
  }
  return parsed;
}

// A successful HTTP status alone does not confirm a write. Preserve OL-118's
// shape validation and operation-specific evidence before resolving.
export function parseConfirmedWrite<T>(
  raw: unknown,
  schema: ZodType<T>,
  endpoint: string,
  confirmed: (value: T) => boolean,
): T {
  const parsed = parseWithFallback<T | null>(raw, schema, null, { endpoint });
  if (parsed === null || !confirmed(parsed)) {
    throw new ApiErrorImpl(`Unconfirmed response from ${endpoint}`, 0, "", {
      code: "response_unconfirmed",
    });
  }
  return parsed;
}
