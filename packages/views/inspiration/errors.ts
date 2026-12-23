import { clientErrorMessage, errorCode } from "@multica/core/api";

export function inspirationErrorMessage(
  error: unknown,
  fallback: string,
  adminRequired: string,
): string {
  if (errorCode(error) === "admin_required") return adminRequired;
  return clientErrorMessage(error) ?? fallback;
}
