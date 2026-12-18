import { NextResponse } from "next/server";
import { ensureFinancialClassificationsSheet, ensureFinancialContractTypeColumns, getAccessToken, SHEET_NAMES } from "../../lib/google-sheets";
import { readSheetRowsPaginated } from "../../lib/sheet-pagination";
import { FINANCIAL_CLASSIFICATIONS_SHEET } from "../../lib/financial-classifications";
import { INVOICE_ANALYSIS_HEADERS, INVOICE_ANALYSIS_SHEET } from "../../lib/invoice-analysis";
import { normalizeCells, normalizeRows, rejectUnsafeMutation } from "../../lib/api-guard";
import { getRequestSession } from "../../lib/auth";
import { canAccessSheet } from "../../lib/access-control";
import { BANK_IMPORT_LEDGER_SHEET, ensureBankImportLedgerSheet, type BankImportEntry } from "../../lib/bank-import-ledger";
import { bankImportKey } from "../../lib/bank-migration";
import { partitionCashFlowRecords, preserveCashFlowOnFailure, type CashFlowSourceRecord } from "../../lib/cash-flow";
import { locateRecordById, recordVersion, recordVersionMatches } from "../../lib/record-concurrency";
import { acquireLocalImportLock } from "../../lib/import-lock";
import { fiscalIdentityFromRow } from "../../lib/fiscal-identity";
import { localizedNumbersEqual, normalizeFinancialAmount } from "../../lib/financial-form";

const ACTIONS = ["create", "update", "delete", "bulk-create", "learn-bank-rules"] as const;
type RecordAction = typeof ACTIONS[number];

const column = (size: number) => {
  let result = "";
  for (let value = size; value > 0; value = Math.floor((value - 1) / 26)) result = String.fromCharCode(65 + ((value - 1) % 26)) + result;
  return result;
};

const completeFinancialPeriod = (sheet: string, values: string[]) => {
  if (sheet !== "Contas a Receber" && sheet !== "Contas a Pagar") return;
  const value = String(values[1] ?? "");
  const iso = value.match(/^(\d{4})-(\d{2})-(\d{2})$/), br = value.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (!iso && !br) return;
  const year = iso?.[1] ?? br?.[3] ?? "", month = Number(iso?.[2] ?? br?.[2]);
  values[3] = year;
  values[4] = ["JAN", "FEV", "MAR", "ABR", "MAI", "JUN", "JUL", "AGO", "SET", "OUT", "NOV", "DEZ"][month - 1] ?? "";
  values[16] = year;
};

const financialNumber = (input: unknown) => {
  const raw = String(input ?? "0").replace(/[^\d,.-]/g, "");
  const normalized = raw.includes(",") ? raw.replace(/\./g, "").replace(",", ".") : raw;
  return Math.abs(Number(normalized) || 0);
};

const financialDate = (input: unknown) => {
  const raw = String(input ?? "").trim();
  const iso = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const br = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (br) return `${br[3]}-${br[2].padStart(2, "0")}-${br[1].padStart(2, "0")}`;
  if (/^\d{5}$/.test(raw)) return new Date(Date.UTC(1899, 11, 30) + Number(raw) * 86400000).toISOString().slice(0, 10);
  return raw;
};

const sameStoredValue = (expected: unknown, actual: unknown) => {
  const normalize = (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim();
  const left = normalize(expected), right = normalize(actual);
  if (left === right) return true;
  const leftDate = financialDate(left), rightDate = financialDate(right);
  if (/^\d{4}-\d{2}-\d{2}$/.test(leftDate) && leftDate === rightDate) return true;
  return localizedNumbersEqual(left, right);
};

const confirmStoredRow = async (spreadsheetId: string, headers: Record<string, string>, sheet: string, rowIndex: number, expected: string[]) => {
  const range = encodeURIComponent(`'${sheet}'!A${rowIndex}:${column(expected.length)}${rowIndex}`);
  const response = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${range}?valueRenderOption=FORMULA&dateTimeRenderOption=FORMATTED_STRING`, { headers });
  if (!response.ok) throw new Error("Não salvo: não foi possível confirmar a gravação na base de dados.");
  const result = await response.json() as { values?: Array<Array<string | number>> };
  const stored = (result.values?.[0] ?? []).map((value) => String(value ?? ""));
  const mismatch = expected.some((value, index) => value !== "" && !sameStoredValue(value, stored[index]));
  if (mismatch) throw new Error("Não salvo: a base de dados não confirmou todos os campos do cadastro. Tente novamente.");
  const formattedResponse = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${range}?valueRenderOption=FORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`, { headers });
  if (!formattedResponse.ok) throw new Error("Não salvo: o cadastro foi gravado, mas a versão atualizada não pôde ser confirmada.");
  const formattedResult = await formattedResponse.json() as { values?: Array<Array<string | number>> };
  const formatted = (formattedResult.values?.[0] ?? []).map((value) => String(value ?? ""));
  return Array.from({ length: expected.length }, (_, index) => formatted[index] ?? "");
};

const normalizedFinancialKey = (row: string[]) => {
  const date = financialDate(row[1]);
  const value = financialNumber(row[14]).toFixed(2);
  const normalize = (item: unknown) => String(item ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase("pt-BR").replace(/\s+/g, " ").trim();
  const destination = normalize(row[13]);
  const counterparty = destination && destination !== "dronefy" ? destination : normalize(row[12]) || normalize(row[11]) || normalize(row[10]);
  return `${date}|${value}|${counterparty}`;
};

const normalizedTransferKey = (row: string[]) => {
  const normalize = (item: unknown) => String(item ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase("pt-BR").replace(/\s+/g, " ").trim();
  return `${financialDate(row[1])}|${financialNumber(row[4]).toFixed(2)}|${normalize(row[2])}|${normalize(row[3])}`;
};

const normalizeBankImports = (input: unknown, expectedLength: number): BankImportEntry[] | null => {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length !== expectedLength || input.length > 500) return null;
  const entries: BankImportEntry[] = [];
  for (const value of input) {
    if (!value || typeof value !== "object") return null;
    const item = value as Record<string, unknown>;
    const strings = ["transactionId", "bank", "account", "date", "movement", "target", "fileName", "description"] as const;
    if (strings.some((field) => typeof item[field] !== "string" || String(item[field]).length > 2_000)) return null;
    if (item.movement !== "credit" && item.movement !== "debit") return null;
    const amount = Number(item.value);
    if (!Number.isFinite(amount) || amount <= 0) return null;
    entries.push({ transactionId: String(item.transactionId), bank: String(item.bank), account: String(item.account), date: String(item.date), movement: item.movement, value: amount, target: String(item.target), fileName: String(item.fileName), description: String(item.description) });
  }
  return entries;
};

const ensureInvoiceAnalysisSheet = async (spreadsheetId: string, headers: Record<string, string>) => {
  const metadata = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=sheets.properties`, { headers });
  if (!metadata.ok) throw new Error("Não foi possível conferir a área de análise de faturas.");
  const info = await metadata.json() as { sheets?: Array<{ properties: { title: string } }> };
  if (info.sheets?.some((item) => item.properties.title === INVOICE_ANALYSIS_SHEET)) return;
  const create = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}:batchUpdate`, {
    method: "POST",
    headers,
    body: JSON.stringify({ requests: [{ addSheet: { properties: { title: INVOICE_ANALYSIS_SHEET, gridProperties: { rowCount: 5000, columnCount: INVOICE_ANALYSIS_HEADERS.length } } } }] }),
  });
  if (!create.ok) throw new Error("Não foi possível criar a área de análise de faturas.");
  const range = encodeURIComponent(`'${INVOICE_ANALYSIS_SHEET}'!A1:M1`);
  const write = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${range}?valueInputOption=RAW`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ values: [[...INVOICE_ANALYSIS_HEADERS]] }),
  });
  if (!write.ok) throw new Error("A área foi criada, mas os campos analíticos não puderam ser preparados.");
};

const syncCashFlow = async (spreadsheetId: string, headers: Record<string, string>) => {
  const [receivePage, payablePage, transferPage, previousPage] = await Promise.all([
    readSheetRowsPaginated(spreadsheetId, headers, "Contas a Receber", "A", "Q"),
    readSheetRowsPaginated(spreadsheetId, headers, "Contas a Pagar", "A", "Q"),
    readSheetRowsPaginated(spreadsheetId, headers, "Transferências", "A", "H"),
    readSheetRowsPaginated(spreadsheetId, headers, "Fluxo de Caixa", "A", "Q"),
  ]);
  if (receivePage.partial || payablePage.partial || transferPage.partial) throw new Error("A origem excedeu o limite defensivo de leitura; o caixa anterior foi preservado.");
  const receive = receivePage.rows;
  const payable = payablePage.rows;
  const transfers = transferPage.rows;
  const header = (receive[0] ?? payable[0] ?? []).map(String);
  const months = ["JAN", "FEV", "MAR", "ABR", "MAI", "JUN", "JUL", "AGO", "SET", "OUT", "NOV", "DEZ"];
  const transferRecords: CashFlowSourceRecord[] = transfers.slice(1).map((row, index) => ({ row, sourceRow: index + 2 })).filter(({ row }) => row.some((value) => value !== "" && value !== null)).map(({ row, sourceRow }) => {
    const date = financialDate(row[1]);
    const year = String(row[7] ?? date.slice(0, 4));
    const month = months[Number(date.slice(5, 7)) - 1] ?? "";
    const description = String(row[5] ?? "Transferência bancária");
    const incoming = /^\[entrada\]/i.test(description);
    const category = description.replace(/^\[(?:entrada|saída)\]\s*/i, "").split(" · ")[0] || "Transferências";
    return { row: ["", date, "Transferência", year, month, "Dronefy", "Empresa", incoming ? "Entrada por transferência" : "Saída por transferência", category, "Consolidado", description, String(row[6] ?? "Importação bancária"), String(row[2] ?? ""), String(row[3] ?? ""), row[4] ?? 0, "Concluída", year], source: "Transferências", sourceRow };
  });
  const sourceRecords: CashFlowSourceRecord[] = [
    ...receive.slice(1).map((row, index) => ({ row, source: "Contas a Receber", sourceRow: index + 2 })),
    ...payable.slice(1).map((row, index) => ({ row, source: "Contas a Pagar", sourceRow: index + 2 })),
    ...transferRecords,
  ].filter(({ row }) => row.some((value) => value !== "" && value !== null));
  const partition = partitionCashFlowRecords(sourceRecords);
  const records = partition.accepted.map(({ row }) => row);
  records.sort((a, b) => { const left = typeof a[1] === "number" ? a[1] : Date.parse(String(a[1] ?? "")) || 0; const right = typeof b[1] === "number" ? b[1] : Date.parse(String(b[1] ?? "")) || 0; return left - right || String(a[2] ?? "").localeCompare(String(b[2] ?? ""), "pt-BR"); });
  records.forEach((row, index) => { row[0] = String(index + 1); });
  const cashFlow = [header, ...records];
  const synchronization = await preserveCashFlowOnFailure(previousPage.rows, cashFlow, async (next) => {
    const rowCount = Math.max(previousPage.rows.length, next.length, 1);
    const values = Array.from({ length: rowCount }, (_, rowIndex) => Array.from({ length: 17 }, (_, columnIndex) => next[rowIndex]?.[columnIndex] ?? ""));
    const write = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values:batchUpdate`, {
      method: "POST",
      headers,
      body: JSON.stringify({ valueInputOption: "RAW", data: [{ range: `'Fluxo de Caixa'!A1:Q${rowCount}`, majorDimension: "ROWS", values }] }),
    });
    if (!write.ok) throw new Error("A nova projeção não pôde substituir a anterior.");
  });
  if (synchronization.status === "updated" && partition.rejected.length) {
    const examples = partition.rejected.slice(0, 3).map((issue) => `${issue.source}, linha ${issue.sourceRow}: ${issue.fields.join(", ")}`).join("; ");
    synchronization.notice = `Fluxo de Caixa atualizado com os lançamentos válidos. ${partition.rejected.length} registro(s) antigo(s) incompleto(s) permaneceu(ram) na origem para conferência (${examples}).`;
  }
  return synchronization;
};

export async function POST(request: Request) {
  const rejected = rejectUnsafeMutation(request);
  if (rejected) return rejected;
  try {
    const payload = await request.json() as { action?: unknown; sheet?: unknown; rowIndex?: unknown; recordId?: unknown; expectedVersion?: unknown; values?: unknown; rows?: unknown; rules?: unknown; bankImports?: unknown };
    const action = typeof payload.action === "string" && ACTIONS.includes(payload.action as RecordAction) ? payload.action as RecordAction : null;
    const sheet = typeof payload.sheet === "string" ? payload.sheet : "";
    const recordId = typeof payload.recordId === "string" ? payload.recordId.trim() : "";
    const expectedVersion = typeof payload.expectedVersion === "string" ? payload.expectedVersion : "";
    const values = normalizeCells(payload.values);
    const rows = normalizeRows(payload.rows);
    const bankImports = rows ? normalizeBankImports(payload.bankImports, rows.length) : [];
    const rules = Array.isArray(payload.rules) ? payload.rules : [];
    if (!action) return NextResponse.json({ error: "Operação inválida." }, { status: 400 });
    if (rows && bankImports === null) return NextResponse.json({ error: "Os identificadores bancários da importação são inválidos." }, { status: 400 });
    if (!SHEET_NAMES.includes(sheet as typeof SHEET_NAMES[number])) return NextResponse.json({ error: "Módulo inválido." }, { status: 400 });
    const session = await getRequestSession(request);
    if (!session) return NextResponse.json({ error: "Sessão expirada." }, { status: 401 });
    const canLearnInternalRule = action === "learn-bank-rules" && session.role === "supervisor" && sheet === "Configurações";
    if (!canAccessSheet(session.role, sheet) && !canLearnInternalRule) return NextResponse.json({ error: "Seu perfil não possui permissão para alterar este módulo." }, { status: 403 });
    const spreadsheetId = process.env.GOOGLE_SHEETS_ID;
    if (!spreadsheetId) throw new Error("A fonte de dados não está configurada.");
    const token = await getAccessToken();
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    if (sheet === FINANCIAL_CLASSIFICATIONS_SHEET) await ensureFinancialClassificationsSheet(spreadsheetId, headers);
    if (sheet === INVOICE_ANALYSIS_SHEET) await ensureInvoiceAnalysisSheet(spreadsheetId, headers);
    if (sheet === "Contas a Receber" || sheet === "Contas a Pagar") await ensureFinancialContractTypeColumns(spreadsheetId, headers);
    const releaseImportLock = action === "bulk-create" && bankImports?.length ? await acquireLocalImportLock(`${spreadsheetId}:${sheet}`) : undefined;
    try {

    if (action === "learn-bank-rules") {
      const validRules = rules.filter((value): value is { key: string; target: string; category: string; costRelation?: string; costBehavior?: string; origin?: string; destination?: string; bank?: string } => {
        if (!value || typeof value !== "object") return false;
        const rule = value as Record<string, unknown>;
        return [rule.key, rule.target, rule.category].every((item) => typeof item === "string" && item.length > 0 && item.length <= 500);
      }).slice(0, 500);
      if (!validRules.length) return NextResponse.json({ ok: true, learned: 0 });
      const learnedAt = new Date().toISOString();
      const learnedRows = validRules.map((rule) => ["Regra Bancária", rule.key, rule.target, rule.category, rule.costRelation ?? "", rule.costBehavior ?? "", rule.origin ?? "", rule.destination ?? "", rule.bank ?? "", learnedAt]);
      const range = encodeURIComponent("'Configurações'!A:J");
      const response = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${range}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, { method: "POST", headers, body: JSON.stringify({ values: learnedRows }) });
      if (!response.ok) throw new Error("Os lançamentos foram conferidos, mas não foi possível salvar as novas regras de classificação.");
      return NextResponse.json({ ok: true, learned: learnedRows.length });
    }

    let generatedCode: string | undefined, imported: number | undefined, skipped = 0, importedRows: string[][] | undefined, savedRow: string[] | undefined, savedRowIndex: number | undefined;
    if (action === "bulk-create") {
      if (!rows) return NextResponse.json({ error: "A importação deve conter entre 1 e 500 lançamentos válidos." }, { status: 400 });
      const financialSheet = sheet === "Contas a Receber" || sheet === "Contas a Pagar";
      const bankLedgerTarget = financialSheet || sheet === "Transferências";
      const invoiceSheet = sheet === "Notas Fiscais";
      const codeRange = encodeURIComponent(`'${sheet}'!A2:${financialSheet ? "T" : sheet === "Transferências" ? "H" : invoiceSheet ? "Z" : "A"}`);
      const codeResponse = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${codeRange}`, { headers });
      if (!codeResponse.ok) throw new Error("Não foi possível conferir os códigos e duplicidades existentes.");
      const codeData = await codeResponse.json() as { values?: string[][] };
      const highestCode = (codeData.values ?? []).reduce((highest, row) => { const digits = String(row[0] ?? "").match(/\d+/g)?.join(""); return Math.max(highest, digits ? Number(digits) : 0); }, 0);
      const legacyKey = (row: string[]) => financialSheet ? normalizedFinancialKey(row) : normalizedTransferKey(row);
      const existingKeys = bankLedgerTarget ? new Set((codeData.values ?? []).map((row) => legacyKey(row.map(String)))) : new Set<string>();
      const trackedKeys = new Set<string>();
      if (bankImports?.length) {
        await ensureBankImportLedgerSheet(spreadsheetId, headers);
        const ledgerRange = encodeURIComponent(`'${BANK_IMPORT_LEDGER_SHEET}'!A2:A`);
        const ledgerResponse = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${ledgerRange}?valueRenderOption=UNFORMATTED_VALUE`, { headers });
        if (!ledgerResponse.ok) throw new Error("Não foi possível validar o histórico das importações bancárias.");
        const ledgerData = await ledgerResponse.json() as { values?: Array<Array<string | number>> };
        for (const row of ledgerData.values ?? []) if (row[0]) trackedKeys.add(String(row[0]));
      }
      const invoiceKey = (row: string[]) => {
        const identity = fiscalIdentityFromRow(row);
        return identity.ambiguous ? "" : identity.key;
      };
      const existingInvoiceKeys = invoiceSheet ? new Set((codeData.values ?? []).map((row) => invoiceKey(row.map(String))).filter(Boolean)) : new Set<string>();
      const accepted = rows.map((source, index) => ({ source, bankImport: bankImports?.[index] })).filter(({ source, bankImport }) => {
        if (bankLedgerTarget) {
          const key = legacyKey(source);
          if (bankImport) {
            const tracked = bankImportKey(bankImport.bank, bankImport.account, bankImport.transactionId);
            if (trackedKeys.has(tracked)) { skipped += 1; return false; }
            trackedKeys.add(tracked);
            // Não adiciona a chave simplificada: dois lançamentos legítimos podem ter mesma data, valor e favorecido.
          } else {
            if (existingKeys.has(key)) { skipped += 1; return false; }
            existingKeys.add(key);
          }
        }
        if (invoiceSheet) {
          const key = invoiceKey(source);
          if (key && existingInvoiceKeys.has(key)) { skipped += 1; return false; }
          if (key) existingInvoiceKeys.add(key);
        }
        return true;
      });
      const submittedRows = accepted.map(({ source }, index) => {
        const submitted = [...source];
        submitted[0] = String(highestCode + index + 1);
        if (financialSheet) submitted[14] = normalizeFinancialAmount(submitted[14]);
        completeFinancialPeriod(sheet, submitted);
        return submitted;
      });
      imported = submittedRows.length;
      importedRows = submittedRows;
      const acceptedBankImports = accepted.map((item) => item.bankImport).filter((item): item is BankImportEntry => !!item);
      if (submittedRows.length && acceptedBankImports.length) {
        const importedAt = new Date().toISOString();
        const ledgerRows = acceptedBankImports.map((entry) => [bankImportKey(entry.bank, entry.account, entry.transactionId), entry.bank, entry.account, entry.transactionId, entry.date, entry.movement, entry.value, entry.target, entry.fileName, entry.description, importedAt]);
        const metadata = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=sheets.properties`, { headers });
        if (!metadata.ok) throw new Error("Não foi possível preparar a gravação atômica da importação.");
        const info = await metadata.json() as { sheets?: Array<{ properties: { sheetId: number; title: string } }> };
        const targetId = info.sheets?.find((item) => item.properties.title === sheet)?.properties.sheetId;
        const ledgerId = info.sheets?.find((item) => item.properties.title === BANK_IMPORT_LEDGER_SHEET)?.properties.sheetId;
        if (targetId === undefined || ledgerId === undefined) throw new Error("Não foi possível localizar as abas da importação protegida.");
        const cells = (source: Array<Array<string | number>>) => source.map((row) => ({ values: row.map((value) => ({ userEnteredValue: typeof value === "number" ? { numberValue: value } : { stringValue: String(value ?? "") } })) }));
        const atomicWrite = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}:batchUpdate`, {
          method: "POST", headers, body: JSON.stringify({ requests: [
            { appendCells: { sheetId: targetId, rows: cells(submittedRows), fields: "userEnteredValue" } },
            { appendCells: { sheetId: ledgerId, rows: cells(ledgerRows), fields: "userEnteredValue" } },
          ] }),
        });
        if (!atomicWrite.ok) throw new Error("A importação não foi gravada; lançamentos e controle de duplicidade permaneceram inalterados.");
      } else if (submittedRows.length) {
        const range = encodeURIComponent(`'${sheet}'!A:Z`);
        const response = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${range}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, { method: "POST", headers, body: JSON.stringify({ values: submittedRows }) });
        if (!response.ok) throw new Error("Não foi possível importar os lançamentos.");
      }
    } else if (action === "create") {
      if (!values) return NextResponse.json({ error: "Dados do cadastro inválidos." }, { status: 400 });
      const submittedValues = [...values];
      let existingCodeCount = 0;
      if (sheet !== "Configurações") {
        const codeRange = encodeURIComponent(`'${sheet}'!A2:A`);
        const codeResponse = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${codeRange}`, { headers });
        if (!codeResponse.ok) throw new Error("Não foi possível gerar o próximo código com segurança.");
        const codeData = await codeResponse.json() as { values?: string[][] };
        existingCodeCount = codeData.values?.length ?? 0;
        const highestCode = (codeData.values ?? []).reduce((highest, row) => { const digits = String(row[0] ?? "").match(/\d+/g)?.join(""); return Math.max(highest, digits ? Number(digits) : 0); }, 0);
        generatedCode = String(highestCode + 1);
        submittedValues[0] = generatedCode;
      }
      if (sheet === "Contratos") {
        const targetRow = existingCodeCount + 2;
        submittedValues[7] = String(submittedValues[7] ?? "").replace(/^R\$\s*/, "");
        submittedValues[8] = String(submittedValues[8] ?? "").replace(/^R\$\s*/, "");
        submittedValues[9] = `=IF(A${targetRow}="";"";H${targetRow}*I${targetRow})`;
        submittedValues[10] = `=IF(A${targetRow}="";"";G${targetRow}-TODAY())`;
      }
      if (sheet === "Contas a Receber" || sheet === "Contas a Pagar") submittedValues[14] = normalizeFinancialAmount(submittedValues[14]);
      completeFinancialPeriod(sheet, submittedValues);
      const inputOption = sheet === "Contratos" ? "USER_ENTERED" : "RAW";
      if (sheet === "Configurações") {
        const range = encodeURIComponent(`'${sheet}'!A:${column(submittedValues.length)}`);
        const response = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${range}:append?valueInputOption=${inputOption}&insertDataOption=INSERT_ROWS`, { method: "POST", headers, body: JSON.stringify({ values: [submittedValues] }) });
        if (!response.ok) throw new Error("Não salvo: não foi possível gravar o cadastro.");
        const result = await response.json() as { updates?: { updatedRange?: string; updatedRows?: number } };
        const row = Number(result.updates?.updatedRange?.match(/![A-Z]+(\d+):/)?.[1]);
        if (result.updates?.updatedRows !== 1 || !row) throw new Error("Não salvo: a base de dados não confirmou a inclusão.");
        savedRowIndex = row;
      } else {
        const targetRow = existingCodeCount + 2;
        const range = encodeURIComponent(`'${sheet}'!A${targetRow}:${column(submittedValues.length)}${targetRow}`);
        const response = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${range}?valueInputOption=${inputOption}`, { method: "PUT", headers, body: JSON.stringify({ values: [submittedValues] }) });
        if (!response.ok) throw new Error("Não salvo: não foi possível gravar o cadastro.");
        const result = await response.json() as { updatedRows?: number; updatedCells?: number };
        const expectedCells = submittedValues.filter((value) => value !== "").length;
        if (result.updatedRows !== 1 || (result.updatedCells ?? 0) < expectedCells) throw new Error("Não salvo: a base de dados confirmou apenas parte dos campos.");
        savedRowIndex = targetRow;
      }
      savedRow = await confirmStoredRow(spreadsheetId, headers, sheet, savedRowIndex, submittedValues);
    } else if (action === "update" && recordId && expectedVersion && values) {
      const currentRows = await readSheetRowsPaginated(spreadsheetId, headers, sheet, "A", "Z", 2);
      if (currentRows.partial) return NextResponse.json({ error: "Não foi possível localizar o cadastro em toda a base." }, { status: 409 });
      const located = locateRecordById(currentRows.rows, recordId);
      if (located.status === "missing") return NextResponse.json({ error: "O cadastro não existe mais. Recarregue os dados antes de continuar." }, { status: 409 });
      if (located.status === "duplicate") return NextResponse.json({ error: "Há IDs duplicados na base. A atualização foi bloqueada para preservar os dados." }, { status: 409 });
      if (!recordVersionMatches(located.row, expectedVersion)) return NextResponse.json({ error: "Conflito de edição: outra pessoa alterou este cadastro. Recarregue e revise a versão mais recente." }, { status: 409 });
      const targetRowIndex = located.rowIndex;
      const submittedValues = [...values];
      if (sheet === "Contratos") {
        submittedValues[7] = String(submittedValues[7] ?? "").replace(/^R\$\s*/, "");
        submittedValues[8] = String(submittedValues[8] ?? "").replace(/^R\$\s*/, "");
        submittedValues[9] = `=IF(A${targetRowIndex}="";"";H${targetRowIndex}*I${targetRowIndex})`;
        submittedValues[10] = `=IF(A${targetRowIndex}="";"";G${targetRowIndex}-TODAY())`;
      }
      if (sheet === "Contas a Receber" || sheet === "Contas a Pagar") submittedValues[14] = normalizeFinancialAmount(submittedValues[14]);
      completeFinancialPeriod(sheet, submittedValues);
      const range = encodeURIComponent(`'${sheet}'!A${targetRowIndex}:${column(submittedValues.length)}${targetRowIndex}`);
      const inputOption = sheet === "Contratos" ? "USER_ENTERED" : "RAW";
      const response = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${range}?valueInputOption=${inputOption}`, { method: "PUT", headers, body: JSON.stringify({ values: [submittedValues] }) });
      if (!response.ok) throw new Error("Não salvo: não foi possível atualizar o cadastro.");
      const result = await response.json() as { updatedRows?: number; updatedCells?: number };
      const expectedCells = submittedValues.filter((value) => value !== "").length;
      if (result.updatedRows !== 1 || (result.updatedCells ?? 0) < expectedCells) throw new Error("Não salvo: a base de dados confirmou apenas parte da atualização.");
      savedRowIndex = targetRowIndex;
      savedRow = await confirmStoredRow(spreadsheetId, headers, sheet, savedRowIndex, submittedValues);
    } else if (action === "delete" && recordId && expectedVersion) {
      const currentRows = await readSheetRowsPaginated(spreadsheetId, headers, sheet, "A", "Z", 2);
      if (currentRows.partial) return NextResponse.json({ error: "Não foi possível localizar o cadastro em toda a base." }, { status: 409 });
      const located = locateRecordById(currentRows.rows, recordId);
      if (located.status === "missing") return NextResponse.json({ error: "O cadastro não existe mais. Recarregue os dados antes de continuar." }, { status: 409 });
      if (located.status === "duplicate") return NextResponse.json({ error: "Há IDs duplicados na base. A exclusão foi bloqueada para preservar os dados." }, { status: 409 });
      if (!recordVersionMatches(located.row, expectedVersion)) return NextResponse.json({ error: "Conflito de exclusão: outra pessoa alterou este cadastro. Recarregue antes de excluir." }, { status: 409 });
      const metadata = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=sheets.properties`, { headers });
      if (!metadata.ok) throw new Error("Não foi possível conferir a aba antes da exclusão.");
      const info = await metadata.json() as { sheets?: Array<{ properties: { sheetId: number; title: string } }> };
      const sheetId = info.sheets?.find((item) => item.properties.title === sheet)?.properties.sheetId;
      if (sheetId === undefined) throw new Error("A aba não foi encontrada.");
      const response = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}:batchUpdate`, { method: "POST", headers, body: JSON.stringify({ requests: [{ deleteDimension: { range: { sheetId, dimension: "ROWS", startIndex: located.rowIndex - 1, endIndex: located.rowIndex } } }] }) });
      if (!response.ok) throw new Error("Não foi possível excluir o cadastro.");
    } else return NextResponse.json({ error: "Operação inválida." }, { status: 400 });
    let cashFlow: string[][] | undefined, cashFlowStatus: "updated" | "stale" | undefined, cashFlowWarning: string | undefined, cashFlowNotice: string | undefined;
    if (sheet === "Contas a Receber" || sheet === "Contas a Pagar" || sheet === "Transferências") {
      try {
        const synchronization = await syncCashFlow(spreadsheetId, headers);
        cashFlow = synchronization.rows;
        cashFlowStatus = synchronization.status;
        cashFlowWarning = synchronization.warning;
        cashFlowNotice = synchronization.notice;
      } catch (error) {
        cashFlowStatus = "stale";
        cashFlowWarning = `O lançamento foi salvo, mas o fluxo de caixa continua mostrando a última atualização válida. ${error instanceof Error ? error.message : "Falha na sincronização."}`;
      }
    }
    return NextResponse.json({ ok: true, code: generatedCode, imported, skipped, duplicates: skipped, rows: importedRows, row: savedRow, rowIndex: savedRowIndex, rowVersion: savedRow ? recordVersion(savedRow) : undefined, cashFlow, cashFlowStatus, cashFlowWarning, cashFlowNotice });
    } finally {
      releaseImportLock?.();
    }
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Falha ao concluir a operação." }, { status: 500 });
  }
}
