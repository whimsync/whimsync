/** Root of all export files. Outside `uploads/`, which has its own sweep. */
export const EXPORTS_ROOT = "exports/";

/** Object storage key of an export's file. */
export function exportKey(row: {
  id: string;
  orgId: string;
  workspaceId: string;
}): string {
  return `${EXPORTS_ROOT}${row.orgId}/${row.workspaceId}/${row.id}.jsonl`;
}
