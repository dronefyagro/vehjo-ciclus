import type { BankMovement, BankRawTransaction } from "./bank-migration";

export type BankCsvRejection = { line: number; reason: string; raw: string };
export type BankCsvResult = {
  transactions: BankRawTransaction[];
  rejected: BankCsvRejection[];
  summary: { total: number; accepted: number; rejected: number };
};

const normalize = (value = "") => value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-zA-Z0-9]+/g, " ").trim().toLowerCase();

export const parseCsvLine = (line: string, delimiter: string) => {
  const cells: string[] = []; let current = ""; let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === '"' && line[index + 1] === '"') { current += '"'; index += 1; }
    else if (char === '"') quoted = !quoted;
    else if (char === delimiter && !quoted) { cells.push(current.trim()); current = ""; }
    else current += char;
  }
  cells.push(current.trim());
  return cells;
};

const parseMoney = (value = "") => {
  const trimmed = value.replace(/R\$|\s/g, "").trim();
  if (!trimmed) return null;
  const normalized = trimmed.includes(",") ? trimmed.replace(/\.(?=\d{3}(?:\D|$))/g, "").replace(",", ".") : trimmed;
  const parsed = Number(normalized.replace(/[^\d+.-]/g, ""));
  return Number.isFinite(parsed) ? parsed : null;
};

export const strictIsoDate = (value: string) => {
  const raw = value.trim();
  const match = raw.match(/^(?:(\d{2})\/(\d{2})\/(\d{4})|(\d{4})-(\d{2})-(\d{2}))$/);
  if (!match) return "";
  const year = Number(match[3] ?? match[4]);
  const month = Number(match[2] ?? match[5]);
  const day = Number(match[1] ?? match[6]);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return "";
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
};

const explicitMovement = (value: string): BankMovement | null => {
  const type = normalize(value);
  if (/\b(debito|debito em conta|saida|pagamento|d)\b/.test(type)) return "debit";
  if (/\b(credito|entrada|recebimento|recebido|c)\b/.test(type)) return "credit";
  return null;
};

export function parseBankCsv(text: string): BankCsvResult {
  const numbered = text.replace(/^\uFEFF/, "").split(/\r?\n/).map((raw, index) => ({ raw, line: index + 1 })).filter(({ raw }) => raw.trim());
  if (numbered.length < 2) return { transactions: [], rejected: [], summary: { total: 0, accepted: 0, rejected: 0 } };
  const delimiter = [";", "\t", ","].sort((left, right) => parseCsvLine(numbered[0].raw, right).length - parseCsvLine(numbered[0].raw, left).length)[0];
  const headers = parseCsvLine(numbered[0].raw, delimiter).map(normalize);
  const find = (...names: RegExp[]) => headers.findIndex((header) => names.some((pattern) => pattern.test(header)));
  const dateIndex = find(/^data/, /date/);
  const descriptionIndex = find(/descricao|historico|lancamento|estabelecimento|favorecido|memo|name/);
  const documentIndex = find(/cpf|cnpj|documento/);
  const idIndex = find(/^id$|identificador|fitid|id transacao/);
  const valueIndex = find(/^valor$|amount|valor lancamento/);
  const creditIndex = find(/^credito$|^entrada$|recebimento/);
  const debitIndex = find(/^debito$|^saida$|pagamento/);
  const typeIndex = find(/^tipo$|natureza|movimento/);
  const rejected: BankCsvRejection[] = [];
  const transactions: BankRawTransaction[] = [];
  const reject = (entry: { line: number; raw: string }, reason: string) => rejected.push({ line: entry.line, raw: entry.raw.slice(0, 500), reason });

  if (dateIndex < 0 || (valueIndex < 0 && creditIndex < 0 && debitIndex < 0)) {
    const reason = dateIndex < 0 ? "Cabeçalho sem coluna de data reconhecida." : "Cabeçalho sem coluna de valor, débito ou crédito reconhecida.";
    for (const entry of numbered.slice(1)) reject(entry, reason);
    return { transactions, rejected, summary: { total: numbered.length - 1, accepted: 0, rejected: rejected.length } };
  }

  for (const entry of numbered.slice(1)) {
    const cells = parseCsvLine(entry.raw, delimiter);
    const date = strictIsoDate(cells[dateIndex] ?? "");
    if (!date) { reject(entry, `Data inválida: “${cells[dateIndex] ?? ""}”. Use DD/MM/AAAA ou AAAA-MM-DD.`); continue; }
    const credit = creditIndex >= 0 ? parseMoney(cells[creditIndex]) : null;
    const debit = debitIndex >= 0 ? parseMoney(cells[debitIndex]) : null;
    const value = valueIndex >= 0 ? parseMoney(cells[valueIndex]) : null;
    const typed = typeIndex >= 0 ? explicitMovement(cells[typeIndex] ?? "") : null;
    const hasCredit = credit !== null && Math.abs(credit) > 0;
    const hasDebit = debit !== null && Math.abs(debit) > 0;
    if (hasCredit && hasDebit) { reject(entry, "A mesma linha possui valores de débito e crédito; é necessária conferência."); continue; }

    let movement: BankMovement | null = null;
    let amount = 0;
    if (hasCredit || hasDebit) {
      const columnMovement: BankMovement = hasCredit ? "credit" : "debit";
      if (typed && typed !== columnMovement) { reject(entry, "A natureza informada contradiz a coluna de débito/crédito preenchida."); continue; }
      movement = columnMovement;
      amount = Math.abs((hasCredit ? credit : debit) ?? 0);
    } else if (value !== null && value !== 0) {
      if (typed === "credit" && value < 0) { reject(entry, "O valor negativo contradiz a natureza Crédito; é necessária conferência."); continue; }
      movement = typed ?? (value < 0 ? "debit" : "credit");
      amount = Math.abs(value);
    }
    if (!movement || !amount) { reject(entry, "Valor financeiro ausente ou igual a zero."); continue; }
    const description = cells[descriptionIndex] || "Não identificado";
    transactions.push({ date, amount, movement, description, counterparty: description, document: cells[documentIndex] || undefined, externalId: cells[idIndex] || undefined, sourceLine: entry.line });
  }
  return { transactions, rejected, summary: { total: numbered.length - 1, accepted: transactions.length, rejected: rejected.length } };
}
