export type FiscalIdentityInput = {
  accessKey?: string;
  number?: string;
  issuer?: string;
  issuerDocument?: string;
  series?: string;
  type?: string;
};

const normalized = (value = "") => value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-zA-Z0-9]+/g, "").toLocaleLowerCase("pt-BR");

export function fiscalDocumentIdentity(input: FiscalIdentityInput) {
  const accessKey = normalized(input.accessKey);
  if (accessKey) return { key: `chave:${accessKey}`, ambiguous: false, reason: "Chave fiscal" };
  const number = normalized(input.number);
  const issuer = normalized(input.issuerDocument) || normalized(input.issuer);
  const series = normalized(input.series) || "semserie";
  const type = normalized(input.type) || "semtipo";
  if (!number || !issuer) return { key: "", ambiguous: true, reason: "Sem chave fiscal e sem identificação suficiente do emissor." };
  return { key: `fallback:${issuer}:${series}:${type}:${number}`, ambiguous: false, reason: "Emissor, série, tipo e número" };
}

export function fiscalIdentityFromRow(row: readonly string[]) {
  const notes = row.find((value) => /(?:Prestador|Emissor|Documento do emissor|Série):/i.test(value)) ?? row.join("; ");
  const issuer = notes.match(/(?:Prestador|Emissor):\s*([^;]+)/i)?.[1] ?? "";
  const issuerDocument = notes.match(/Documento do emissor:\s*([^;]+)/i)?.[1] ?? "";
  const series = notes.match(/Série:\s*([^;]+)/i)?.[1] ?? "";
  return fiscalDocumentIdentity({ accessKey: row[7], number: row[1], type: row[2], issuer, issuerDocument, series });
}
