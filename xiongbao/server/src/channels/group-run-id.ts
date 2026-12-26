import { createHash } from "node:crypto";

/** A run id the platform lock accepts, derived from the durable row so a retry reuses it. */
export function runIdFor(rowId: string): string {
  const hex = createHash("sha256").update(rowId).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
