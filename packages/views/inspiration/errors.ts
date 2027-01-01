import { ApiError } from "@multica/core/api";

const proxyFallbackCodes: Record<string, true> = {
  inspiration_not_configured: true,
  not_management_agent: true,
};

export function inspirationUnavailable(error: unknown) {
  return error instanceof ApiError && [401, 403, 404].includes(error.status);
}

export function inspirationErrorMessage(
  error: unknown,
  fallback: string,
  adminRequired: string,
): string {
  if (!(error instanceof ApiError) || error.status < 400 || error.status >= 500) return fallback;
  if (!error.body || typeof error.body !== "object") return fallback;
  const body = error.body as Record<string, unknown>;
  if (body.code === "admin_required") return adminRequired;
  if (
    typeof body.code !== "string" || body.code.length === 0
    || typeof body.message !== "string" || body.message.trim().length === 0
    || "error" in body || proxyFallbackCodes[body.code]
  ) return fallback;
  return body.message;
}
