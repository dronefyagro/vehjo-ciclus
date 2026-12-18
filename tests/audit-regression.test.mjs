import test from "node:test";
import assert from "node:assert/strict";
import { parseBankCsv } from "../app/lib/bank-csv.ts";
import { withLocalImportLock } from "../app/lib/import-lock.ts";
import { normalizeCashFlowDate, partitionCashFlowRecords, preserveCashFlowOnFailure, validateCashFlowProjection } from "../app/lib/cash-flow.ts";
import { legacyRecordVersion, locateRecordById, recordVersion, recordVersionMatches } from "../app/lib/record-concurrency.ts";
import { sessionIsCurrent } from "../app/lib/session-revocation.ts";
import { fiscalDocumentIdentity } from "../app/lib/fiscal-identity.ts";
import { readSheetRowsPaginated } from "../app/lib/sheet-pagination.ts";
import { latestUserRows } from "../app/lib/platform-user-records.ts";
import { BANK_STATEMENT_MAX_FILE_BYTES, FISCAL_DOCUMENT_MAX_FILE_BYTES, uploadWithinLimit } from "../app/lib/upload-limits.ts";
import { classificationAppliesTo, clearDependentClassificationValues, localizedNumbersEqual, normalizeFinancialAmount, orderedFinancialFieldIndexes, previousClassificationFields } from "../app/lib/financial-form.ts";
import { canAccessModule } from "../app/lib/access-control.ts";
import { matchesRecoveryPassword, matchesStoredPassword } from "../app/lib/platform-password.ts";
import { buildFinancialStatementRecords, receiveStatementClientName, statementSettled } from "../app/lib/financial-statements.ts";

test("valores financeiros brasileiros são normalizados igualmente em contas a pagar e receber", () => {
  assert.equal(normalizeFinancialAmount("R$ 2.461,40"), "2461.4");
  assert.equal(localizedNumbersEqual("2.461,40", "2461.4"), true);
  assert.equal(localizedNumbersEqual("R$ 2.461,40", "2461,40"), true);
});

test("classificações respeitam aplicação e ficam disponíveis a todos os perfis autorizados", () => {
  for (const role of ["admin", "supervisor", "user"]) {
    assert.equal(canAccessModule(role, "Contas a Receber"), true);
    assert.equal(canAccessModule(role, "Contas a Pagar"), true);
    assert.equal(canAccessModule(role, "Classificações Financeiras"), true);
  }
  assert.equal(classificationAppliesTo("Ambos", "Contas a Receber"), true);
  assert.equal(classificationAppliesTo("Ambos", "Contas a Pagar"), true);
  assert.equal(classificationAppliesTo("Contas a Receber", "Contas a Receber"), true);
  assert.equal(classificationAppliesTo("Contas a Receber", "Contas a Pagar"), false);
  assert.equal(classificationAppliesTo("Contas a Pagar", "Contas a Pagar"), true);
  assert.equal(classificationAppliesTo("Contas a Pagar", "Contas a Receber"), false);
});

test("cascata financeira segue a hierarquia mesmo quando as colunas estão fora de ordem", () => {
  const headers = ["Código", "Contabilidade", "Conta Corrente", "Tipo Contábil", "Empenho", "Categoria Contábil", "Centro de Custo"];
  const values = ["1", "Receita", "Cliente", "Receita Serviço", "Aplicação", "Controle Biológico", "Drone Agrícola"];
  assert.deepEqual(previousClassificationFields("Categoria Contábil"), ["Tipo Contábil", "Conta Corrente", "Contabilidade"]);
  assert.deepEqual(clearDependentClassificationValues(headers, values, 3), ["1", "", "", "Receita Serviço", "", "", ""]);
  assert.deepEqual(clearDependentClassificationValues(headers, values, 5), ["1", "Receita", "Cliente", "Receita Serviço", "", "Controle Biológico", ""]);
  assert.deepEqual(orderedFinancialFieldIndexes(headers), [0, 3, 2, 1, 5, 6, 4]);
});

test("CSV respeita Débito positivo em módulo e preserva data ISO", () => {
  const parsed = parseBankCsv("Data;Natureza;Valor;Descrição;ID\n2026-11-16;Débito;123,45;Fornecedor A;tx-1");
  assert.equal(parsed.transactions.length, 1);
  assert.equal(parsed.transactions[0].movement, "debit");
  assert.equal(parsed.transactions[0].amount, 123.45);
  assert.equal(parsed.transactions[0].date, "2026-11-16");
});

test("CSV relata linha e motivo de datas e sinais inválidos", () => {
  const parsed = parseBankCsv("Data;Natureza;Valor;Descrição\n31/02/2026;Débito;50,00;Data impossível\n01/03/2026;Crédito;-10,00;Sinal contraditório\n02/03/2026;Débito;25,00;Válida");
  assert.equal(parsed.summary.total, 3);
  assert.equal(parsed.summary.accepted, 1);
  assert.equal(parsed.summary.rejected, 2);
  assert.deepEqual(parsed.rejected.map((item) => item.line), [2, 3]);
  assert.match(parsed.rejected[0].reason, /Data inválida/);
  assert.match(parsed.rejected[1].reason, /contradiz/);
});

test("reimportação simples e concorrente é serializada na instância", async () => {
  const ledger = new Set();
  const importOnce = () => withLocalImportLock("empresa:conta", async () => {
    if (ledger.has("tx-1")) return "duplicate";
    await new Promise((resolve) => setTimeout(resolve, 5));
    ledger.add("tx-1");
    return "imported";
  });
  assert.equal(await importOnce(), "imported");
  assert.equal(await importOnce(), "duplicate");
  ledger.clear();
  const results = await Promise.all([importOnce(), importOnce()]);
  assert.deepEqual(results.sort(), ["duplicate", "imported"]);
  assert.equal(ledger.size, 1);
});

test("falha na atualização preserva o fluxo de caixa anterior", async () => {
  const previous = [["Sequência", "Data", "Tipo"], ["1", "2026-01-01", "Receita", "", "", "", "", "", "", "", "", "", "", "", 10]];
  const next = [["Sequência", "Data", "Tipo"], ["1", "2026-02-01", "Despesa", "", "", "", "", "", "", "", "", "", "", "", 5]];
  const result = await preserveCashFlowOnFailure(previous, next, async () => { throw new Error("indisponível"); });
  assert.equal(result.status, "stale");
  assert.deepEqual(result.rows, previous.map((row) => row.map(String)));
  assert.match(result.warning, /última atualização válida/);
});

test("fluxo de caixa aceita e normaliza moeda brasileira formatada", async () => {
  const projection = [
    ["Sequência", "Data", "Tipo", "Ano", "Mês", "Empresa", "Conta", "Tipo Contábil", "Categoria", "Centro", "Empenho", "Origem", "Pagador", "Destino", "Valor", "Status", "Exercício"],
    ["1", "08/12/2026", "Despesa", "2026", "DEZ", "Dronefy", "Empresa", "Despesa Fixa", "Administrativo", "Consolidado", "Água", "Dronefy", "Dronefy", "Fornecedor", "R$ 6.201,24", "Pago", "2026"],
  ];
  const validated = validateCashFlowProjection(projection);
  assert.equal(validated[1][14], 6201.24);
  let written = [];
  const result = await preserveCashFlowOnFailure([], projection, async (rows) => { written = rows; });
  assert.equal(result.status, "updated");
  assert.equal(written[1][14], 6201.24);
  assert.equal(result.rows[1][14], "6201.24");
});

test("fluxo de caixa continua rejeitando lançamento realmente incompleto", () => {
  const projection = [
    ["Sequência", "Data", "Tipo", "Ano", "Mês", "Empresa", "Conta", "Tipo Contábil", "Categoria", "Centro", "Empenho", "Origem", "Pagador", "Destino", "Valor", "Status", "Exercício"],
    ["1", "", "Despesa", "2026", "DEZ", "Dronefy", "Empresa", "Despesa Fixa", "Administrativo", "Consolidado", "Água", "Dronefy", "Dronefy", "Fornecedor", "R$ 51,52", "Pago", "2026"],
  ];
  assert.throws(() => validateCashFlowProjection(projection), /linha 2/);
});

test("registro antigo incompleto não bloqueia os lançamentos válidos do fluxo de caixa", () => {
  const valid = ["1", "08/12/2026", "Receita", "2026", "DEZ", "Dronefy", "Cliente", "Receita Serviço", "Serviços", "Consolidado", "Aplicação", "Cliente", "Cliente", "Dronefy", "R$ 1.494,82", "Recebido", "2026"];
  const missingDate = ["TRF-IMP-000076", "", "Transferência", "", "", "Dronefy", "Empresa", "Saída por transferência", "Transferência bancária", "Consolidado", "Transferência bancária", "Controle Gerencial Financeiro — linha 88", "", "", "R$ 2.500,00", "Concluída", ""];
  const invalidDateAndValue = ["2", "31/02/2026", "Despesa", "2026", "FEV", "Dronefy", "Empresa", "Despesa", "Outros", "Consolidado", "Teste", "Dronefy", "Dronefy", "Fornecedor", "-", "Pago", "2026"];
  const result = partitionCashFlowRecords([
    { row: valid, source: "Contas a Receber", sourceRow: 2 },
    { row: missingDate, source: "Transferências", sourceRow: 77 },
    { row: invalidDateAndValue, source: "Contas a Pagar", sourceRow: 10 },
  ]);
  assert.equal(result.accepted.length, 1);
  assert.equal(result.accepted[0].row[1], "2026-12-08");
  assert.equal(result.accepted[0].row[14], 1494.82);
  assert.deepEqual(result.rejected[0], { source: "Transferências", sourceRow: 77, recordId: "TRF-IMP-000076", fields: ["data"] });
  assert.deepEqual(result.rejected[1].fields, ["data", "valor"]);
});

test("datas do fluxo são validadas sem depender do fuso do servidor", () => {
  assert.equal(normalizeCashFlowDate("2026-12-08"), "2026-12-08");
  assert.equal(normalizeCashFlowDate("08/12/2026"), "2026-12-08");
  assert.equal(normalizeCashFlowDate("31/02/2026"), null);
  assert.equal(normalizeCashFlowDate(""), null);
});

test("extratos financeiros agrupam receber por cliente e pagar por fornecedor", () => {
  const headers = ["Sequência", "Data", "Contabilidade", "Ano", "Mês", "Empresa", "Conta Corrente", "Tipo Contábil", "Categoria Contábil", "Centro de Custo", "Empenho", "Origem", "CC Pagador", "Destino", "Valor", "Status", "Ano de Exercício", "Relação do Custo", "Comportamento do Custo", "Tipo de Contrato"];
  const data = { connected: true, updatedAt: "2026-12-09", sheets: {
    "Contas a Receber": [headers, ["1", "09/12/2026", "Receita", "2026", "DEZ", "Dronefy", "Cliente", "Receita Serviço", "Monitoramento", "Operação", "Contrato", "Dronefy", "Cliente Alfa", "Dronefy", "R$ 1.494,82", "Recebido", "2026", "Direto", "Variável", "Convênio DASA"]],
    "Contas a Pagar": [headers, ["2", "2026-12-09", "Despesa", "2026", "DEZ", "Dronefy", "Empresa", "Despesa Fixa", "Administrativo", "Sede", "Energia", "Dronefy", "Dronefy", "Fornecedor Beta", "R$ 592,10", "A pagar", "2026", "Indireto", "Fixo", "Dronefy"]],
  } };
  const receive = buildFinancialStatementRecords(data, "receive"), payable = buildFinancialStatementRecords(data, "payable");
  assert.equal(receive[0].counterparty, "Cliente Alfa");
  assert.equal(receive[0].date, "2026-12-09");
  assert.equal(receive[0].value, 1494.82);
  assert.equal(receive[0].contractType, "Convênio DASA");
  assert.equal(receive[0].costCenter, "Operação");
  assert.equal(statementSettled(receive[0].status, "receive"), true);
  assert.equal(payable[0].counterparty, "Fornecedor Beta");
  assert.equal(payable[0].value, 592.1);
  assert.equal(payable[0].contractType, "Dronefy");
  assert.equal(statementSettled(payable[0].status, "payable"), false);
});

test("extrato de contas a receber consolida fazendas no cliente principal", () => {
  assert.equal(receiveStatementClientName("Airson Eugênio de Freitas - Arr. Nova América"), "Airson Eugênio de Freitas");
  assert.equal(receiveStatementClientName("Airson Eugênio de Freitas - Faz. Boa Esperança"), "Airson Eugênio de Freitas");
  assert.equal(receiveStatementClientName("DASA - Destilaria Álcool Serra dos Aimorés S/A - Faz. Dasa III"), "DASA - Destilaria Álcool Serra dos Aimorés S/A");
  assert.equal(receiveStatementClientName("Cliente sem fazenda"), "Cliente sem fazenda");
});

test("edição concorrente detecta versão desatualizada por ID estável", () => {
  const original = ["42", "Cliente A", "Ativo"];
  const changed = ["42", "Cliente A", "Inativo"];
  const located = locateRecordById([changed], "42");
  assert.equal(located.status, "found");
  assert.notEqual(located.version, recordVersion(original));
});

test("edição não gera falso conflito por formatação brasileira de data e moeda", () => {
  const displayed = ["3058", "08/12/2026", "Receita", "2026", "DEZ", "Dronefy", "Cliente", "Receita Serviço", "Controle Biológico", "Drone Agrícola", "Aplicação", "Dronefy", "Cliente", "Dronefy", "R$ 6.201,24", "Recebido", "2026", "", ""];
  const stored = ["3058", "2026-12-08", "Receita", "2026", "DEZ", "Dronefy", "Cliente", "Receita Serviço", "Controle Biológico", "Drone Agrícola", "Aplicação", "Dronefy", "Cliente", "Dronefy", "6201.24", "Recebido", "2026"];
  assert.equal(recordVersion(displayed), recordVersion(stored));
  assert.equal(recordVersionMatches(stored, legacyRecordVersion(stored)), true);
  assert.notEqual(recordVersion(stored), recordVersion(stored.map((value, index) => index === 14 ? "6202.24" : value)));
});

test("sessão revogada, desativada ou com perfil alterado deixa de autorizar", () => {
  const session = { username: "usuario", name: "Usuário", role: "user", sessionVersion: "v1" };
  assert.equal(sessionIsCurrent(session, { username: "usuario", role: "user", active: true, sessionVersion: "v1" }), true);
  assert.equal(sessionIsCurrent(session, { username: "usuario", role: "user", active: false, sessionVersion: "v1" }), false);
  assert.equal(sessionIsCurrent(session, { username: "usuario", role: "user", active: true, sessionVersion: "v2" }), false);
  assert.equal(sessionIsCurrent(session, { username: "usuario", role: "supervisor", active: true, sessionVersion: "v1" }), false);
});

test("a última revisão do usuário prevalece mesmo com data formatada pela planilha", () => {
  const rows = [
    ["Usuário da Plataforma", "operador", "Operador", "user", "salt-1", "hash-antigo", "Ativo", "", "2026-12-06T10:00:00.000Z"],
    ["Usuário da Plataforma", "operador", "Operador", "user", "salt-2", "hash-novo", "Ativo", "", "07/12/2026 09:30:00"],
  ];
  assert.equal(latestUserRows(rows, "Usuário da Plataforma")[0][5], "hash-novo");
});

test("credencial administrativa de recuperação continua válida quando a senha armazenada está desatualizada", async () => {
  const recoveryPassword = "senha-recuperacao-sintetica";
  const recoveryHash = (await import("node:crypto")).createHash("sha256").update(recoveryPassword).digest("hex");
  assert.equal(await matchesStoredPassword(recoveryPassword, "salt-invalido", "hash-invalido", false), false);
  assert.equal(matchesRecoveryPassword(recoveryPassword, recoveryHash), true);
  assert.equal(matchesRecoveryPassword("senha-incorreta", recoveryHash), false);
});

test("hashes armazenados malformados falham de modo seguro sem interromper o login", async () => {
  assert.equal(await matchesStoredPassword("qualquer", "", "", false), false);
  assert.equal(await matchesStoredPassword("qualquer", "salt", "zz", false), false);
  assert.equal(matchesRecoveryPassword("qualquer", "hash-malformado"), false);
});

test("notas com o mesmo número e emissores diferentes não são fundidas", () => {
  const first = fiscalDocumentIdentity({ number: "100", issuerDocument: "11.111.111/0001-11", series: "1", type: "Venda" });
  const second = fiscalDocumentIdentity({ number: "100", issuerDocument: "22.222.222/0001-22", series: "1", type: "Venda" });
  assert.equal(first.ambiguous, false);
  assert.equal(second.ambiguous, false);
  assert.notEqual(first.key, second.key);
  assert.equal(fiscalDocumentIdentity({ number: "100", type: "Venda" }).ambiguous, true);
});

test("leitura paginada continua depois das primeiras 5.000 linhas", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    const firstPage = String(url).includes("A1%3AZ5000");
    return new Response(JSON.stringify({ values: firstPage ? Array.from({ length: 5_000 }, (_, index) => [String(index + 1)]) : [["5001"], ["5002"]] }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const result = await readSheetRowsPaginated("synthetic", { authorization: "Bearer fake" }, "Teste");
    assert.equal(result.rows.length, 5_002);
    assert.equal(result.partial, false);
    assert.equal(calls.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("limites de upload aceitam o máximo exato e rejeitam um byte acima", () => {
  for (const limit of [BANK_STATEMENT_MAX_FILE_BYTES, FISCAL_DOCUMENT_MAX_FILE_BYTES]) {
    assert.equal(uploadWithinLimit(limit, limit), true);
    assert.equal(uploadWithinLimit(limit + 1, limit), false);
  }
});
