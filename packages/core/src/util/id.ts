import { randomBytes } from "node:crypto";

export function shortId(prefix: string, bytes = 8): string {
  return `${prefix}_${randomBytes(bytes).toString("base64url")}`;
}

export function sessionId(): string {
  return shortId("s", 12);
}

export function runId(): string {
  return shortId("r", 8);
}

export function toolCallId(): string {
  return shortId("call", 8);
}
