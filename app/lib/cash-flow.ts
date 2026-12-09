export type CashFlowSyncResult = { rows: string[][]; status: "updated" | "stale"; warning?: string; notice?: string };

export type CashFlowSourceRecord = {
  row: Array<string | number>;
  source: string;
  sourceRow: number;
};

export type CashFlowRecordIssue = {
  source: string;
  sourceRow: number;
  recordId: string;
  fields: string[];
};

const asTextRows = (rows: Array<Array<string | number>>) => rows.map((row) => row.map((value) => String(value ?? "")));

const cashFlowNumber = (input: unknown): number | null => {
  const compact = String(input ?? "").replace(/\s|\u00a0/g, "").replace(/R\$/gi, "");
  if (!compact || !/^-?[\d.,]+$/.test(compact)) return null;
  const lastComma = compact.lastIndexOf(","), lastDot = compact.lastIndexOf(".");
  let normalized = compact;
  if (lastComma > lastDot) normalized = compact.replace(/\./g, "").replace(",", ".");
  else if (lastDot > lastComma && lastComma >= 0) normalized = compact.replace(/,/g, "");
  else if (lastComma >= 0) normalized = compact.replace(",", ".");
  else if ((compact.match(/\./g) ?? []).length > 1) normalized = compact.replace(/\./g, "");
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
};

const validCalendarDate = (year: number, month: number, day: number) => {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
};

export const normalizeCashFlowDate = (input: unknown): string | null => {
  const raw = String(input ?? "").trim();
  if (!raw) return null;
  if (/^\d{5}$/.test(raw)) {
    const date = new Date(Date.UTC(1899, 11, 30) + Number(raw) * 86400000);
    return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
  }
  const iso = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s].*)?$/);
  const br = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[T\s].*)?$/);
  const year = Number(iso?.[1] ?? br?.[3]), month = Number(iso?.[2] ?? br?.[2]), day = Number(iso?.[3] ?? br?.[1]);
  if (!year || !month || !day || !validCalendarDate(year, month, day)) return null;
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
};

export function partitionCashFlowRecords(records: CashFlowSourceRecord[]) {
  const accepted: CashFlowSourceRecord[] = [];
  const rejected: CashFlowRecordIssue[] = [];
  for (const record of records) {
    const row = [...record.row];
    const date = normalizeCashFlowDate(row[1]);
    const type = String(row[2] ?? "").trim();
    const amount = cashFlowNumber(row[14]);
    const fields = [!date ? "data" : "", !type ? "tipo" : "", amount === null ? "valor" : ""].filter(Boolean);
    if (fields.length) {
      rejected.push({ source: record.source, sourceRow: record.sourceRow, recordId: String(row[0] ?? "").trim(), fields });
      continue;
    }
    row[1] = date!;
    row[2] = type;
    row[14] = Math.abs(amount!);
    accepted.push({ ...record, row });
  }
  return { accepted, rejected };
}

export function validateCashFlowProjection(rows: Array<Array<string | number>>) {
  if (!rows.length || !rows[0]?.length) throw new Error("A nova projeção do fluxo de caixa não possui cabeçalho.");
  if (rows.some((row) => row.length > 17)) throw new Error("A nova projeção excede a estrutura de 17 colunas do fluxo de caixa.");
  const normalized = rows.map((row) => [...row]);
  for (let index = 1; index < normalized.length; index += 1) {
    const row = normalized[index];
    const date = normalizeCashFlowDate(row[1]);
    const amount = cashFlowNumber(row[14]);
    if (!date || !String(row[2] ?? "").trim() || amount === null) {
      throw new Error(`A nova projeção contém lançamento sem data, tipo ou valor válido na linha ${index + 1}.`);
    }
    row[1] = date;
    row[14] = Math.abs(amount);
  }
  return normalized;
}

export async function preserveCashFlowOnFailure(
  previous: Array<Array<string | number>>,
  next: Array<Array<string | number>>,
  writer: (rows: Array<Array<string | number>>) => Promise<void>,
): Promise<CashFlowSyncResult> {
  const validated = validateCashFlowProjection(next);
  try {
    await writer(validated);
    return { rows: asTextRows(validated), status: "updated" };
  } catch (error) {
    return {
      rows: asTextRows(previous),
      status: "stale",
      warning: `O lançamento foi salvo, mas o fluxo de caixa continua mostrando a última atualização válida. ${error instanceof Error ? error.message : "Falha na sincronização."}`,
    };
  }
}
