import { createSign } from "node:crypto";
import { INVOICE_ANALYSIS_HEADERS, INVOICE_ANALYSIS_SHEET } from "./invoice-analysis";
import {
  FINANCIAL_CLASSIFICATION_HEADERS,
  FINANCIAL_CLASSIFICATION_SEED,
  FINANCIAL_CLASSIFICATIONS_SHEET,
} from "./financial-classifications";
import { readSheetRowsPaginated } from "./sheet-pagination";

export type SheetRow = string[];

export type VehjoData = {
  connected: boolean;
  updatedAt: string;
  error?: string;
  partial?: boolean;
  warnings?: string[];
  sheets: Record<string, SheetRow[]>;
};

export const SHEET_NAMES = [
  "Clientes",
  "Fazendas",
  "Contratos",
  "Contas a Receber",
  "Contas a Pagar",
  "Contas Bancárias",
  FINANCIAL_CLASSIFICATIONS_SHEET,
  "Fornecedores",
  "Plano de Contas",
  "Orçamento",
  "Transferências",
  "Fluxo de Caixa",
  "Faturamento e DER",
  "Notas Fiscais",
  "Estoque",
  "Recursos Humanos",
  "Patrimônio",
  "Configurações",
  INVOICE_ANALYSIS_SHEET,
] as const;

export const FINANCIAL_SHEETS = ["Contas a Receber", "Contas a Pagar"] as const;
export const FINANCIAL_CONTRACT_TYPE_HEADER = "Tipo de Contrato";

const sheetColumn = (index: number) => {
  let value = index + 1, result = "";
  while (value > 0) {
    const remainder = (value - 1) % 26;
    result = String.fromCharCode(65 + remainder) + result;
    value = Math.floor((value - 1) / 26);
  }
  return result;
};

const normalizedHeader = (value: unknown) => String(value ?? "")
  .normalize("NFD")
  .replace(/[\u0300-\u036f]/g, "")
  .trim()
  .toLocaleLowerCase("pt-BR");

export async function ensureFinancialContractTypeColumns(
  spreadsheetId: string,
  headers: Record<string, string>,
) {
  await Promise.all(FINANCIAL_SHEETS.map(async (sheet) => {
    const headerRange = encodeURIComponent(`'${sheet}'!A1:Z1`);
    const response = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${headerRange}?valueRenderOption=FORMATTED_VALUE`,
      { headers, cache: "no-store" },
    );
    if (!response.ok) throw new Error(`Não foi possível conferir a estrutura de ${sheet}.`);
    const body = await response.json() as { values?: string[][] };
    const currentHeaders = body.values?.[0] ?? [];
    if (currentHeaders.some((header) => normalizedHeader(header) === normalizedHeader(FINANCIAL_CONTRACT_TYPE_HEADER))) return;

    const preferredIndex = 19; // Coluna T: preserva as 19 colunas financeiras existentes.
    const lastUsedIndex = currentHeaders.reduce((last, header, index) => String(header ?? "").trim() ? index : last, -1);
    const targetIndex = currentHeaders[preferredIndex] ? lastUsedIndex + 1 : preferredIndex;
    const targetRange = encodeURIComponent(`'${sheet}'!${sheetColumn(targetIndex)}1`);
    const write = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${targetRange}?valueInputOption=RAW`,
      { method: "PUT", headers, body: JSON.stringify({ values: [[FINANCIAL_CONTRACT_TYPE_HEADER]] }) },
    );
    if (!write.ok) throw new Error(`Não foi possível adicionar ${FINANCIAL_CONTRACT_TYPE_HEADER} em ${sheet}.`);
  }));
}

const b64url = (value: string | Buffer) =>
  Buffer.from(value)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");

export async function getAccessToken() {
  const email = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
  const privateKey = process.env.GOOGLE_PRIVATE_KEY?.replace(/\\n/g, "\n");
  if (!email || !privateKey) {
    throw new Error("A conexão de dados ainda não foi configurada.");
  }

  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = b64url(
    JSON.stringify({
      iss: email,
      scope: "https://www.googleapis.com/auth/spreadsheets",
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600,
    }),
  );
  const unsigned = `${header}.${claim}`;
  const signer = createSign("RSA-SHA256");
  signer.update(unsigned);
  const assertion = `${unsigned}.${b64url(signer.sign(privateKey))}`;

  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
    cache: "no-store",
  });
  if (!response.ok) throw new Error("Não foi possível autenticar a conexão de dados.");
  const body = (await response.json()) as { access_token: string };
  return body.access_token;
}

export async function ensureFinancialClassificationsSheet(
  spreadsheetId: string,
  headers: Record<string, string>,
) {
  const metadata = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=sheets.properties`,
    { headers, cache: "no-store" },
  );
  if (!metadata.ok) throw new Error("Não foi possível conferir as classificações financeiras.");
  const info = (await metadata.json()) as {
    sheets?: Array<{ properties: { title: string } }>;
  };
  if (info.sheets?.some((item) => item.properties.title === FINANCIAL_CLASSIFICATIONS_SHEET)) return;

  const create = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}:batchUpdate`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        requests: [{
          addSheet: {
            properties: {
              title: FINANCIAL_CLASSIFICATIONS_SHEET,
              gridProperties: {
                rowCount: Math.max(1000, FINANCIAL_CLASSIFICATION_SEED.length + 100),
                columnCount: FINANCIAL_CLASSIFICATION_HEADERS.length,
                frozenRowCount: 1,
              },
            },
          },
        }],
      }),
    },
  );
  if (!create.ok) throw new Error("Não foi possível criar a área de classificações financeiras.");

  const lastColumn = String.fromCharCode(64 + FINANCIAL_CLASSIFICATION_HEADERS.length);
  const range = encodeURIComponent(`'${FINANCIAL_CLASSIFICATIONS_SHEET}'!A1:${lastColumn}${FINANCIAL_CLASSIFICATION_SEED.length + 1}`);
  const write = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${range}?valueInputOption=RAW`,
    {
      method: "PUT",
      headers,
      body: JSON.stringify({
        values: [[...FINANCIAL_CLASSIFICATION_HEADERS], ...FINANCIAL_CLASSIFICATION_SEED],
      }),
    },
  );
  if (!write.ok) throw new Error("A área foi criada, mas a base inicial não pôde ser registrada.");
}

export async function getVehjoData(): Promise<VehjoData> {
  const spreadsheetId = process.env.GOOGLE_SHEETS_ID;
  if (!spreadsheetId) {
    return {
      connected: false,
      sheets: {},
      updatedAt: new Date().toISOString(),
      error: "A fonte de dados ainda não foi configurada.",
    };
  }

  try {
    const token = await getAccessToken();
    const writeHeaders = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };
    await Promise.all([
      ensureFinancialClassificationsSheet(spreadsheetId, writeHeaders),
      ensureFinancialContractTypeColumns(spreadsheetId, writeHeaders),
    ]);
    const requiredSheets = SHEET_NAMES.filter((name) => name !== INVOICE_ANALYSIS_SHEET);
    const sheets: Record<string, SheetRow[]> = {};
    const warnings: string[] = [];
    const authorization = { authorization: `Bearer ${token}` };
    const loaded = await Promise.allSettled(requiredSheets.map((name) => readSheetRowsPaginated(spreadsheetId, authorization, name)));
    requiredSheets.forEach((name, index) => {
      const result = loaded[index];
      if (result.status === "fulfilled") {
        sheets[name] = result.value.rows;
        if (result.value.partial) warnings.push(`${name}: leitura parcial após 1.000.000 de linhas.`);
      } else {
        sheets[name] = [];
        warnings.push(`${name}: leitura indisponível; os totais desta aba não são definitivos.`);
      }
    });
    try {
      const analysis = await readSheetRowsPaginated(spreadsheetId, authorization, INVOICE_ANALYSIS_SHEET, "A", "M");
      sheets[INVOICE_ANALYSIS_SHEET] = analysis.rows.length ? analysis.rows : [[...INVOICE_ANALYSIS_HEADERS]];
      if (analysis.partial) warnings.push(`${INVOICE_ANALYSIS_SHEET}: leitura parcial após 1.000.000 de linhas.`);
    } catch {
      sheets[INVOICE_ANALYSIS_SHEET] = [[...INVOICE_ANALYSIS_HEADERS]];
      warnings.push(`${INVOICE_ANALYSIS_SHEET}: leitura indisponível; os totais desta aba não são definitivos.`);
    }
    return { connected: true, sheets, updatedAt: new Date().toISOString(), partial: warnings.length > 0, warnings };
  } catch (error) {
    return {
      connected: false,
      sheets: {},
      updatedAt: new Date().toISOString(),
      error: error instanceof Error ? error.message : "Falha ao ler a planilha.",
    };
  }
}
