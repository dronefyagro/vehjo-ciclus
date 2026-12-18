"use client";

import Image from "next/image";
import { Fragment, useMemo, useState } from "react";
import type { VehjoData } from "./lib/google-sheets";
import { buildFinancialStatementRecords, normalizeStatementText, receiveStatementClientName, statementSettled, type StatementKind, type StatementRecord } from "./lib/financial-statements";

const brazilianDate = (value: string) => value ? value.split("-").reverse().join("/") : "—";
const brl = (value: number) => value.toLocaleString("pt-BR", { style: "currency", currency: "BRL", minimumFractionDigits: 2 });
const saoPauloDate = () => {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
  const value = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${value.year}-${value.month}-${value.day}`;
};
const listedValues = (values: string[]) => [...new Set(values.filter(Boolean))].sort((a, b) => a.localeCompare(b, "pt-BR")).join(", ") || "Todos";

type GroupedStatements = Array<readonly [string, StatementRecord[]]>;

function ReceiveStatementTable({ grouped, total, count }: { grouped: GroupedStatements; total: number; count: number }) {
  return <div className="statement-table-wrap"><table className="statement-table receive-statement-table">
    <thead><tr><th>Data</th><th>Exercício</th><th>Categoria contábil</th><th>Centro de custo</th><th>Tipo de contrato</th><th>Empenho</th><th>CC pagador</th><th>Valor</th><th>Status</th><th>Acumulado</th></tr></thead>
    <tbody>{grouped.length ? grouped.map(([name, rows]) => {
      let accumulated = 0;
      const groupTotal = rows.reduce((sum, row) => sum + row.value, 0);
      return <Fragment key={name}><tr className="statement-group"><td colSpan={10}><strong>{name}:</strong><span>{brl(groupTotal)} - {rows.length} lançamento(s)</span></td></tr>{rows.map((record, index) => {
        accumulated += record.value;
        return <tr key={`${record.id}-${record.date}-${index}`}><td>{brazilianDate(record.date)}</td><td>{record.exerciseYear || "—"}</td><td>{record.category || "—"}</td><td>{record.costCenter || "—"}</td><td>{record.contractType || "—"}</td><td>{record.commitment || "—"}</td><td>{record.payer || "—"}</td><td className="statement-value">{brl(record.value)}</td><td><span className={statementSettled(record.status, "receive") ? "statement-status settled" : "statement-status pending"}>{record.status || "Não informado"}</span></td><td className="statement-value">{brl(accumulated)}</td></tr>;
      })}</Fragment>;
    }) : <tr><td colSpan={10} className="statement-empty">Nenhum lançamento encontrado para os filtros selecionados.</td></tr>}</tbody>
    <tfoot><tr><td colSpan={7}>TOTAL DO EXTRATO</td><td>{brl(total)}</td><td colSpan={2}>{count.toLocaleString("pt-BR")} lançamento(s)</td></tr></tfoot>
  </table></div>;
}

function PayableStatementTable({ grouped, total, count }: { grouped: GroupedStatements; total: number; count: number }) {
  return <div className="statement-table-wrap"><table className="statement-table payable-statement-table"><thead><tr><th>Data</th><th>Documento</th><th>Empresa</th><th>Exercício</th><th>Contabilidade</th><th>Conta corrente</th><th>Tipo contábil</th><th>Categoria contábil</th><th>Centro de custo</th><th>Tipo de contrato</th><th>Empenho</th><th>Relação do custo</th><th>Comportamento</th><th>Origem</th><th>CC pagador</th><th>Destino</th><th>Valor</th><th>Status</th><th>Acumulado</th></tr></thead><tbody>{grouped.length ? grouped.map(([name, rows]) => { let accumulated = 0; const groupTotal = rows.reduce((sum, row) => sum + row.value, 0); return <Fragment key={name}><tr className="statement-group"><td colSpan={19}><strong>{name}</strong><span>{rows.length} lançamento(s) · {brl(groupTotal)}</span></td></tr>{rows.map((record, index) => { accumulated += record.value; return <tr key={`${record.id}-${record.date}-${index}`}><td>{brazilianDate(record.date)}</td><td>{record.id || "—"}</td><td>{record.company || "—"}</td><td>{record.exerciseYear || "—"}</td><td>{record.accounting || "—"}</td><td>{record.account || "—"}</td><td>{record.accountingType || "—"}</td><td>{record.category || "—"}</td><td>{record.costCenter || "—"}</td><td>{record.contractType || "—"}</td><td>{record.commitment || "—"}</td><td>{record.costRelation || "—"}</td><td>{record.costBehavior || "—"}</td><td>{record.origin || "—"}</td><td>{record.payer || "—"}</td><td>{record.destination || "—"}</td><td className="statement-value">{brl(record.value)}</td><td><span className={statementSettled(record.status, "payable") ? "statement-status settled" : "statement-status pending"}>{record.status || "Não informado"}</span></td><td className="statement-value">{brl(accumulated)}</td></tr>; })}</Fragment>; }) : <tr><td colSpan={19} className="statement-empty">Nenhum lançamento encontrado para os filtros selecionados.</td></tr>}</tbody><tfoot><tr><td colSpan={16}>TOTAL DO EXTRATO</td><td>{brl(total)}</td><td colSpan={2}>{count.toLocaleString("pt-BR")} lançamento(s)</td></tr></tfoot></table></div>;
}

export default function FinancialStatements({ data }: { data: VehjoData }) {
  const currentExerciseYear = saoPauloDate().slice(0, 4);
  const [kind, setKind] = useState<StatementKind>("receive");
  const [year, setYear] = useState(currentExerciseYear);
  const [counterparty, setCounterparty] = useState("Todos");
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [status, setStatus] = useState("Todos");
  const [contractType, setContractType] = useState("Todos");
  const [costCenter, setCostCenter] = useState("Todos");
  const [query, setQuery] = useState("");
  const records = useMemo(() => buildFinancialStatementRecords(data, kind), [data, kind]);
  const years = useMemo(() => [...new Set([currentExerciseYear, ...records.map((record) => record.exerciseYear || record.date.slice(0, 4)).filter(Boolean)])].sort((a, b) => b.localeCompare(a, "pt-BR")), [records, currentExerciseYear]);
  const recordsInYear = useMemo(() => records.filter((record) => year === "Todos" || (record.exerciseYear || record.date.slice(0, 4)) === year), [records, year]);
  const counterparties = useMemo(() => [...new Set(recordsInYear.map((record) => record.counterparty))].sort((a, b) => a.localeCompare(b, "pt-BR")), [recordsInYear]);
  const statuses = useMemo(() => [...new Set(recordsInYear.map((record) => record.status).filter(Boolean))].sort((a, b) => a.localeCompare(b, "pt-BR")), [recordsInYear]);
  const contractTypes = useMemo(() => [...new Set(recordsInYear.map((record) => record.contractType).filter(Boolean))].sort((a, b) => a.localeCompare(b, "pt-BR")), [recordsInYear]);
  const costCenters = useMemo(() => [...new Set(recordsInYear.map((record) => record.costCenter).filter(Boolean))].sort((a, b) => a.localeCompare(b, "pt-BR")), [recordsInYear]);
  const filtered = useMemo(() => recordsInYear.filter((record) => (
    (counterparty === "Todos" || record.counterparty === counterparty)
    && (!start || (record.date && record.date >= start))
    && (!end || (record.date && record.date <= end))
    && (status === "Todos" || record.status === status)
    && (contractType === "Todos" || record.contractType === contractType)
    && (costCenter === "Todos" || record.costCenter === costCenter)
    && (!query || Object.values(record).some((value) => normalizeStatementText(value).includes(normalizeStatementText(query))))
  )), [recordsInYear, counterparty, start, end, status, contractType, costCenter, query]);
  const grouped = useMemo(() => {
    const result = new Map<string, StatementRecord[]>();
    for (const record of filtered) {
      const groupName = kind === "receive" ? receiveStatementClientName(record.counterparty) : record.counterparty;
      result.set(groupName, [...(result.get(groupName) ?? []), record]);
    }
    return [...result.entries()].sort(([left], [right]) => left.localeCompare(right, "pt-BR")).map(([name, rows]) => [name, rows.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id, "pt-BR"))] as const);
  }, [filtered, kind]);
  const total = filtered.reduce((sum, record) => sum + record.value, 0);
  const realized = filtered.filter((record) => statementSettled(record.status, kind)).reduce((sum, record) => sum + record.value, 0);
  const outstanding = total - realized;
  const label = kind === "receive" ? "Contas a Receber" : "Contas a Pagar";
  const personLabel = kind === "receive" ? "Cliente / pagador" : "Fornecedor / beneficiário";
  const periodStart = start || (year !== "Todos" ? `${year}-01-01` : "");
  const periodEnd = end || (year !== "Todos" ? (year === currentExerciseYear ? saoPauloDate() : `${year}-12-31`) : "");
  const periodLabel = periodStart || periodEnd ? `${periodStart ? brazilianDate(periodStart) : "início"} a ${periodEnd ? brazilianDate(periodEnd) : brazilianDate(saoPauloDate())}` : "Todo o período";
  const generatedAt = new Date().toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short", timeZone: "America/Sao_Paulo" });
  const displayedContractTypes = contractType === "Todos" ? listedValues(filtered.map((record) => record.contractType)) : contractType;
  const displayedCostCenters = costCenter === "Todos" ? listedValues(filtered.map((record) => record.costCenter)) : costCenter;

  return <div className="module-page financial-statements-page">
    <div className="module-intro statement-screen-header"><div className="module-title"><span className="module-icon">R$</span><div><span>CENTRAL DE RELATÓRIOS</span><h2>Extratos financeiros</h2><p>Movimentações completas por cliente, pagador, fornecedor ou beneficiário</p></div></div><button className="primary-action" onClick={() => window.print()}>Salvar em PDF</button></div>
    <div className="statement-type-selector" role="tablist" aria-label="Tipo de extrato financeiro"><button type="button" role="tab" aria-selected={kind === "receive"} className={kind === "receive" ? "active" : ""} onClick={() => { setKind("receive"); setYear(currentExerciseYear); setCounterparty("Todos"); setStart(""); setEnd(""); setStatus("Todos"); setContractType("Todos"); setCostCenter("Todos"); setQuery(""); }}>Extrato de Contas a Receber</button><button type="button" role="tab" aria-selected={kind === "payable"} className={kind === "payable" ? "active" : ""} onClick={() => { setKind("payable"); setYear(currentExerciseYear); setCounterparty("Todos"); setStart(""); setEnd(""); setStatus("Todos"); setContractType("Todos"); setCostCenter("Todos"); setQuery(""); }}>Extrato de Contas a Pagar</button></div>
    <div className="statement-filters">
      <label><span>{personLabel}</span><select value={counterparty} onChange={(event) => setCounterparty(event.target.value)}><option>Todos</option>{counterparties.map((item) => <option key={item}>{item}</option>)}</select></label>
      <label><span>Ano</span><select value={year} onChange={(event) => { setYear(event.target.value); setCounterparty("Todos"); setStatus("Todos"); setContractType("Todos"); setCostCenter("Todos"); }}><option value="Todos">Todos</option>{years.map((item) => <option key={item}>{item}</option>)}</select></label>
      <label><span>Data inicial</span><input type="date" value={start} onChange={(event) => setStart(event.target.value)}/></label>
      <label><span>Data final</span><input type="date" value={end} onChange={(event) => setEnd(event.target.value)}/></label>
      <label><span>Status</span><select value={status} onChange={(event) => setStatus(event.target.value)}><option>Todos</option>{statuses.map((item) => <option key={item}>{item}</option>)}</select></label>
      <label><span>Tipo de Contrato</span><select value={contractType} onChange={(event) => setContractType(event.target.value)}><option>Todos</option>{contractTypes.map((item) => <option key={item}>{item}</option>)}</select></label>
      <label><span>Centro de Custo</span><select value={costCenter} onChange={(event) => setCostCenter(event.target.value)}><option>Todos</option>{costCenters.map((item) => <option key={item}>{item}</option>)}</select></label>
      <label><span>Pesquisa</span><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Documento, categoria, origem..."/></label>
    </div>
    <section className={`statement-document ${kind === "receive" ? "receive-statement-document" : "payable-statement-document"}`}>
      <header className="statement-print-header"><div className="statement-company"><Image src="/dronefy-logo.png" alt="Dronefy" width={58} height={58}/><div><strong>DRONEFY</strong><span>Prestação de Serviços Drones Agrícolas Ltda.</span></div></div><div className="statement-title"><small>EXTRATO FINANCEIRO</small><h3>{label}</h3></div><div className="statement-report-meta"><span>{periodLabel}</span><span>Emitido em {generatedAt}</span></div></header>
      <div className="statement-identification"><div><span>{personLabel}</span><strong>{counterparty}</strong></div><div><span>Período</span><strong>{periodLabel}</strong></div><div><span>Centro de Custo</span><strong>{displayedCostCenters}</strong></div><div><span>Tipo de Contrato</span><strong>{displayedContractTypes}</strong></div><div><span>Quantidade</span><strong>{filtered.length.toLocaleString("pt-BR")} lançamento(s)</strong></div></div>
      <div className="statement-kpis"><article><span>Valor total</span><strong>{brl(total)}</strong></article><article><span>{kind === "receive" ? "Recebido" : "Pago"}</span><strong>{brl(realized)}</strong></article><article><span>{kind === "receive" ? "A receber" : "A pagar"}</span><strong>{brl(outstanding)}</strong></article><article><span>{kind === "receive" ? "Clientes" : "Fornecedores"}</span><strong>{grouped.length.toLocaleString("pt-BR")}</strong></article></div>
      {kind === "receive" ? <ReceiveStatementTable grouped={grouped} total={total} count={filtered.length}/> : <PayableStatementTable grouped={grouped} total={total} count={filtered.length}/>}
      <footer className="statement-footer"><span>VEJHO Ciclus · Gestão Integrada</span><span>Relatório gerencial gerado a partir dos lançamentos financeiros cadastrados.</span></footer>
    </section>
  </div>;
}
