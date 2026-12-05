import { RemarkableError } from "../../lib/remarkable";

export function toolError(err: unknown) {
  if (!(err instanceof RemarkableError)) {
    return {
      content: [{ type: "text" as const, text: JSON.stringify({ error: "unavailable" }) }],
      isError: true,
    };
  }
  const body =
    err.message === err.code
      ? { error: err.code }
      : { error: err.code, message: err.message };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(body) }],
    isError: true,
  };
}

export function toolResult(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
  };
}
