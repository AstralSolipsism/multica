import { clientErrorMessage, errorCode } from "@multica/core/api";

export function inspirationErrorMessage(
  error: unknown,
  fallback: string,
  adminRequired: string,
): string {
  if (errorCode(error) === "admin_required") return adminRequired;
  const message = clientErrorMessage(error);
  return message && Array.from(message).some((char) => char >= "\u3400" && char <= "\u9fff")
    ? message
    : fallback;
}
