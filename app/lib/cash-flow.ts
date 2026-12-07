export type CashFlowSyncResult = { rows: string[][]; status: "updated" | "stale"; warning?: string };

const asTextRows = (rows: Array<Array<string | number>>) => rows.map((row) => row.map((value) => String(value ?? "")));

export function validateCashFlowProjection(rows: Array<Array<string | number>>) {
  if (!rows.length || !rows[0]?.length) throw new Error("A nova projeção do fluxo de caixa não possui cabeçalho.");
  if (rows.some((row) => row.length > 17)) throw new Error("A nova projeção excede a estrutura de 17 colunas do fluxo de caixa.");
  if (rows.slice(1).some((row) => !row[1] || !row[2] || !Number.isFinite(Number(row[14])))) throw new Error("A nova projeção contém lançamento sem data, tipo ou valor válido.");
  return rows;
}

export async function preserveCashFlowOnFailure(
  previous: Array<Array<string | number>>,
  next: Array<Array<string | number>>,
  writer: (rows: Array<Array<string | number>>) => Promise<void>,
): Promise<CashFlowSyncResult> {
  validateCashFlowProjection(next);
  try {
    await writer(next);
    return { rows: asTextRows(next), status: "updated" };
  } catch (error) {
    return {
      rows: asTextRows(previous),
      status: "stale",
      warning: `O lançamento foi salvo, mas o fluxo de caixa continua mostrando a última atualização válida. ${error instanceof Error ? error.message : "Falha na sincronização."}`,
    };
  }
}
