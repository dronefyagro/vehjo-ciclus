import type { VehjoData } from "./google-sheets";

export type StatementKind = "receive" | "payable";

export type StatementRecord = {
  id: string;
  date: string;
  accounting: string;
  year: string;
  month: string;
  company: string;
  exerciseYear: string;
  account: string;
  accountingType: string;
  category: string;
  costCenter: string;
  commitment: string;
  origin: string;
  payer: string;
  destination: string;
  value: number;
  status: string;
  costRelation: string;
  costBehavior: string;
  contractType: string;
  counterparty: string;
};

export const normalizeStatementText = (value: unknown) => String(value ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim().toLocaleLowerCase("pt-BR");
export const receiveStatementClientName = (value: string) => value.replace(/\s+-\s+(?=(?:arr\.?|faz\.?|fazenda)(?:\s|$)).*$/iu, "").trim() || value;

export const statementFinancialNumber = (value: unknown) => {
  const raw = String(value ?? "").replace(/\s|\u00a0/g, "").replace(/R\$/gi, "");
  if (!raw) return 0;
  const comma = raw.lastIndexOf(","), dot = raw.lastIndexOf(".");
  let normalized = raw;
  if (comma > dot) normalized = raw.replace(/\./g, "").replace(",", ".");
  else if (dot > comma && comma >= 0) normalized = raw.replace(/,/g, "");
  else if (comma >= 0) normalized = raw.replace(",", ".");
  const parsed = Number(normalized.replace(/[^\d.-]/g, ""));
  return Number.isFinite(parsed) ? Math.abs(parsed) : 0;
};

export const statementIsoDate = (value: unknown) => {
  const raw = String(value ?? "").trim();
  const iso = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/), brazilian = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (iso) return `${iso[1]}-${iso[2].padStart(2, "0")}-${iso[3].padStart(2, "0")}`;
  if (brazilian) return `${brazilian[3]}-${brazilian[2].padStart(2, "0")}-${brazilian[1].padStart(2, "0")}`;
  return "";
};

export const statementSettled = (status: string, kind: StatementKind) => kind === "receive" ? /recebido|liquidado|quitado/i.test(normalizeStatementText(status)) : /pago|liquidado|quitado/i.test(normalizeStatementText(status));

const indexOfHeader = (headers: string[], ...labels: string[]) => headers.findIndex((header) => labels.some((label) => normalizeStatementText(header) === normalizeStatementText(label)));

const valueAt = (row: string[], headers: string[], ...labels: string[]) => {
  const index = indexOfHeader(headers, ...labels);
  return index >= 0 ? String(row[index] ?? "").trim() : "";
};

export const buildFinancialStatementRecords = (data: VehjoData, kind: StatementKind): StatementRecord[] => {
  const source = data.sheets[kind === "receive" ? "Contas a Receber" : "Contas a Pagar"] ?? [];
  const headers = source[0] ?? [];
  return source.slice(1).filter((row) => row.some(Boolean)).map((row) => {
    const origin = valueAt(row, headers, "Origem"), payer = valueAt(row, headers, "CC Pagador"), destination = valueAt(row, headers, "Destino");
    const counterparty = kind === "receive" ? payer || origin || destination : destination || origin || payer;
    return {
      id: valueAt(row, headers, "Sequência", "Código"),
      date: statementIsoDate(valueAt(row, headers, "Data", "Emissão", "Vencimento")),
      accounting: valueAt(row, headers, "Contabilidade"),
      year: valueAt(row, headers, "Ano", "Ano de Exercício"),
      month: valueAt(row, headers, "Mês"),
      company: valueAt(row, headers, "Empresa"),
      exerciseYear: valueAt(row, headers, "Ano de Exercício", "Ano"),
      account: valueAt(row, headers, "Conta Corrente"),
      accountingType: valueAt(row, headers, "Tipo Contábil"),
      category: valueAt(row, headers, "Categoria Contábil"),
      costCenter: valueAt(row, headers, "Centro de Custo"),
      commitment: valueAt(row, headers, "Empenho"),
      origin,
      payer,
      destination,
      value: statementFinancialNumber(valueAt(row, headers, "Valor")),
      status: valueAt(row, headers, "Status"),
      costRelation: valueAt(row, headers, "Relação do Custo"),
      costBehavior: valueAt(row, headers, "Comportamento do Custo"),
      contractType: valueAt(row, headers, "Tipo de Contrato"),
      counterparty: counterparty || "Não identificado",
    };
  });
};
