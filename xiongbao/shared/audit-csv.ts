/**
 * The audit trail as RFC 4180 CSV, one row per event.
 *
 * Shared because two places write the same file: the server's export of a whole view
 * (`GET /api/admin/audit-events?format=csv`) and the Audit page's export of the rows a search
 * or a filter button narrowed the table to, which are already on the page. Both files open the
 * same way in a spreadsheet and carry the same columns.
 */

/** What a row needs to be written: the shape `GET /api/admin/audit-events` answers. */
export type AuditCsvEvent = {
  id: string;
  createdAt: string;
  eventType: string;
  actorUserId: string | null;
  initiatorKind?: string;
  initiatorId?: string | null;
  targetType: string;
  targetId: string | null;
  payload: Record<string, unknown> | null;
};

export const AUDIT_EXPORT_COLUMNS = [
  "id",
  "createdAt",
  "eventType",
  "actorUserId",
  "initiatorKind",
  "initiatorId",
  "targetType",
  "targetId",
  "decisionAllowed",
  "decisionRule",
  "bot",
  "payload",
] as const;

/**
 * One CSV cell.
 *
 * A spreadsheet runs a cell that starts with `=`, `+`, `-` or `@` (or a tab or carriage return
 * ahead of one) as a formula, and audit rows carry text people and Bots control: names, URLs,
 * target IDs. Such a cell is prefixed with `'` so it opens as the text it is (OWASP's CSV injection
 * guidance). JSON payloads start with `{` and timestamps and IDs with a digit or letter, so nothing
 * the trail itself writes is changed.
 */
function toCsvCell(value: string): string {
  const text = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  if (
    text.includes('"') ||
    text.includes(",") ||
    text.includes("\n") ||
    text.includes("\r")
  ) {
    return `"${text.replaceAll('"', '""')}"`;
  }
  return text;
}

function auditEventToCsvRow(event: AuditCsvEvent): string {
  const payload = event.payload ?? {};
  const decision = (payload.decision ?? {}) as {
    allowed?: unknown;
    rule?: unknown;
  };
  const cells = [
    event.id,
    event.createdAt,
    event.eventType,
    event.actorUserId ?? "",
    event.initiatorKind ?? "",
    event.initiatorId ?? "",
    event.targetType ?? "",
    event.targetId ?? "",
    typeof decision.allowed === "boolean" ? String(decision.allowed) : "",
    typeof decision.rule === "string" ? decision.rule : "",
    typeof payload.bot === "string" ? payload.bot : "",
    JSON.stringify(payload),
  ];
  return cells.map(toCsvCell).join(",");
}

export function auditEventsToCsv(events: readonly AuditCsvEvent[]): string {
  const header = AUDIT_EXPORT_COLUMNS.join(",");
  if (events.length === 0) return `${header}\n`;
  return `${header}\n${events.map(auditEventToCsvRow).join("\n")}\n`;
}
