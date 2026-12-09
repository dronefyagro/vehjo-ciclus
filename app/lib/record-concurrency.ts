export const normalizeRecordId = (value: unknown) => String(value ?? "").trim();

const validDate = (year: string, month: string, day: string) => {
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  return date.getUTCFullYear() === Number(year) && date.getUTCMonth() === Number(month) - 1 && date.getUTCDate() === Number(day);
};

const canonicalRecordCell = (value: unknown) => {
  const normalized = String(value ?? "").replace(/\r\n/g, "\n").replace(/[ \t\u00a0]+/g, " ").trim();
  const iso = normalized.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ].*)?$/);
  if (iso && validDate(iso[1], iso[2], iso[3])) return `date:${iso[1]}-${iso[2]}-${iso[3]}`;
  const brazilian = normalized.match(/^(\d{2})\/(\d{2})\/(\d{4})(?:[ T].*)?$/);
  if (brazilian && validDate(brazilian[3], brazilian[2], brazilian[1])) return `date:${brazilian[3]}-${brazilian[2]}-${brazilian[1]}`;
  if (/R\$/i.test(normalized) || /^-?\d+[.,]\d+$/.test(normalized) || /^-?\d{1,3}(?:\.\d{3})+,\d+$/.test(normalized)) {
    const compact = normalized.replace(/\s|\u00a0|R\$/gi, "");
    const comma = compact.lastIndexOf(","), dot = compact.lastIndexOf(".");
    let numeric = compact;
    if (comma > dot) numeric = compact.replace(/\./g, "").replace(",", ".");
    else if (dot > comma && comma >= 0) numeric = compact.replace(/,/g, "");
    else if (comma >= 0) numeric = compact.replace(",", ".");
    const parsed = Number(numeric);
    if (Number.isFinite(parsed)) return `number:${parsed}`;
  }
  return `text:${normalized}`;
};

function hashRecord(input: string) {
  let hash = 2166136261;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function legacyRecordVersion(values: readonly unknown[]) {
  return hashRecord(values.map((value) => String(value ?? "").replace(/\r\n/g, "\n")).join("\u001f"));
}

export function recordVersion(values: readonly unknown[]) {
  const canonical = values.map(canonicalRecordCell);
  while (canonical.at(-1) === "text:") canonical.pop();
  return hashRecord(canonical.join("\u001f"));
}

export function recordVersionMatches(values: readonly unknown[], expectedVersion: string) {
  return expectedVersion === recordVersion(values) || expectedVersion === legacyRecordVersion(values);
}

export function locateRecordById(rows: readonly (readonly unknown[])[], recordId: string) {
  const target = normalizeRecordId(recordId);
  if (!target) return { status: "missing" as const };
  const matches = rows.map((row, index) => ({ row, rowIndex: index + 2 })).filter(({ row }) => normalizeRecordId(row[0]) === target);
  if (matches.length === 0) return { status: "missing" as const };
  if (matches.length > 1) return { status: "duplicate" as const };
  return { status: "found" as const, ...matches[0], version: recordVersion(matches[0].row) };
}
