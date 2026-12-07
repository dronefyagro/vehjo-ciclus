export const normalizeRecordId = (value: unknown) => String(value ?? "").trim();

export function recordVersion(values: readonly unknown[]) {
  let hash = 2166136261;
  const input = values.map((value) => String(value ?? "").replace(/\r\n/g, "\n")).join("\u001f");
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function locateRecordById(rows: readonly (readonly unknown[])[], recordId: string) {
  const target = normalizeRecordId(recordId);
  if (!target) return { status: "missing" as const };
  const matches = rows.map((row, index) => ({ row, rowIndex: index + 2 })).filter(({ row }) => normalizeRecordId(row[0]) === target);
  if (matches.length === 0) return { status: "missing" as const };
  if (matches.length > 1) return { status: "duplicate" as const };
  return { status: "found" as const, ...matches[0], version: recordVersion(matches[0].row) };
}
