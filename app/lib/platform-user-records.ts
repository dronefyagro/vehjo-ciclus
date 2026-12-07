export function latestUserRows(rows: string[][], recordKind: string) {
  const latest = new Map<string, string[]>();
  for (const row of rows) {
    if (row[0] !== recordKind || !row[1]) continue;
    // A configuração é um histórico append-only: a última linha é a revisão vigente.
    latest.set(row[1].trim().toLocaleLowerCase("pt-BR"), row);
  }
  return [...latest.values()];
}
