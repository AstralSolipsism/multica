import { clientErrorMessage, errorCode } from "@multica/core/api";

export function inspirationErrorMessage(
  error: unknown,
  fallback: string,
  adminRequired: string,
): string {
  const code = errorCode(error);
  if (code === "admin_required") return adminRequired;
  if (!code) return fallback;
  return clientErrorMessage(error) ?? fallback;
}
