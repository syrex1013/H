const SECRET_RES: RegExp[] = [
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\b(?:sk|pk|rk)-(?:live|test)?-?[A-Za-z0-9]{16,}\b/g,
  /\bghp_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9._-]{10,}\.[A-Za-z0-9._-]{10,}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];

const ENV_NAME = /(^|\/)\.env(\..+)?$/i;

export function isSecretPath(path: string): boolean {
  const base = path.split("/").pop() ?? path;
  return ENV_NAME.test(path) || base === ".env" || base.startsWith(".env.");
}

export function redactSecrets(text: string, extraPatterns: string[] = []): string {
  let out = text;
  for (const re of SECRET_RES) out = out.replace(re, "[REDACTED]");
  for (const src of extraPatterns) {
    try {
      out = out.replace(new RegExp(src, "g"), "[REDACTED]");
    } catch {
      // ignore invalid user regex
    }
  }
  return out;
}

export function isLocalUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1";
  } catch {
    return false;
  }
}

export function assertAirplaneAllowed(airplane: boolean, baseURL: string | undefined, kind: string): void {
  if (!airplane) return;
  if (kind === "fake") return;
  if (baseURL && isLocalUrl(baseURL)) return;
  throw new Error(`airplane mode: blocked non-local provider (${kind}${baseURL ? ` ${baseURL}` : ""})`);
}
