export type CashFlowSyncResult = { rows: string[][]; status: "updated" | "stale"; warning?: string };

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

export function validateCashFlowProjection(rows: Array<Array<string | number>>) {
  if (!rows.length || !rows[0]?.length) throw new Error("A nova projeção do fluxo de caixa não possui cabeçalho.");
  if (rows.some((row) => row.length > 17)) throw new Error("A nova projeção excede a estrutura de 17 colunas do fluxo de caixa.");
  const normalized = rows.map((row) => [...row]);
  for (let index = 1; index < normalized.length; index += 1) {
    const row = normalized[index];
    const amount = cashFlowNumber(row[14]);
    if (!String(row[1] ?? "").trim() || !String(row[2] ?? "").trim() || amount === null) {
      throw new Error(`A nova projeção contém lançamento sem data, tipo ou valor válido na linha ${index + 1}.`);
    }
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
