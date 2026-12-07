import { NextResponse } from "next/server";
import { rejectUnsafeMutation } from "../../lib/api-guard";
import { getRequestSession } from "../../lib/auth";
import { canAccessModule } from "../../lib/access-control";
import { loadPdfReader } from "../../lib/pdf-reader";
import { parseFiscalPdfText, type FiscalDocument } from "../../lib/fiscal-invoice-parser";
import { FISCAL_DOCUMENT_MAX_FILE_BYTES, FISCAL_DOCUMENT_MAX_REQUEST_BYTES, uploadLimitMb } from "../../lib/upload-limits";

export const runtime = "nodejs";
export const maxDuration = 60;

type PdfTextItem = { str?: string; hasEOL?: boolean };
const decodeXml = (value = "") => value.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim();
const tag = (xml: string, name: string) => decodeXml(xml.match(new RegExp(`<(?:[\\w-]+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[\\w-]+:)?${name}>`, "i"))?.[1] ?? "");
const money = (value = "") => { const normalized = value.replace(/[^\d,.-]/g, ""); const parsed = Number(normalized.includes(",") ? normalized.replace(/\./g, "").replace(",", ".") : normalized); return Number.isFinite(parsed) ? Math.abs(parsed) : 0; };
const isoDate = (value = "") => { const br = value.match(/(\d{2})\/(\d{2})\/(\d{4})/); if (br) return `${br[3]}-${br[2]}-${br[1]}`; const iso = value.match(/(\d{4})-(\d{2})-(\d{2})/); return iso ? `${iso[1]}-${iso[2]}-${iso[3]}` : ""; };

function parseXml(xml: string, fileName: string): FiscalDocument[] {
  const blocks = [...xml.matchAll(/<(?:[\w-]+:)?NFe\b[\s\S]*?<\/(?:[\w-]+:)?NFe>/gi)].map((match) => match[0]);
  const sources = blocks.length ? blocks : [xml];
  return sources.flatMap((source, index) => {
    const service = /CompNfse|InfNfse|ListaServico|ValoresNfse/i.test(source);
    const number = tag(source, service ? "Numero" : "nNF") || tag(source, "NumeroNfse") || tag(source, "NumeroNota");
    const partyBlock = source.match(/<(?:[\w-]+:)?(?:dest|TomadorServico|Tomador)\b[\s\S]*?<\/(?:[\w-]+:)?(?:dest|TomadorServico|Tomador)>/i)?.[0] ?? source;
    const party = tag(partyBlock, "xNome") || tag(partyBlock, "RazaoSocial") || tag(partyBlock, "NomeRazaoSocial");
    const issuerBlock = source.match(/<(?:[\w-]+:)?(?:emit|PrestadorServico|Prestador)\b[\s\S]*?<\/(?:[\w-]+:)?(?:emit|PrestadorServico|Prestador)>/i)?.[0] ?? source;
    const issuer = tag(issuerBlock, "xNome") || tag(issuerBlock, "RazaoSocial") || tag(issuerBlock, "NomeRazaoSocial");
    const issuerDocument = tag(issuerBlock, "CNPJ") || tag(issuerBlock, "CPF") || tag(issuerBlock, "Cnpj");
    const series = tag(source, "serie") || tag(source, "Serie");
    const date = isoDate(tag(source, "dhEmi") || tag(source, "dEmi") || tag(source, "DataEmissao") || tag(source, "Competencia"));
    const value = money(tag(source, "vNF") || tag(source, "ValorLiquidoNfse") || tag(source, "ValorServicos") || tag(source, "ValorNota"));
    const accessKey = source.match(/Id=["']NFe(\d{44})["']/i)?.[1] || tag(source, "chNFe") || tag(source, "CodigoVerificacao");
    if (!number && !accessKey) return [];
    const notes = [`Emissor: ${issuer}`, `Documento do emissor: ${issuerDocument}`, `Série: ${series}`, `Origem: XML ${fileName}`].filter((item) => !/:\s*$/.test(item)).join("; ");
    return [{ id: `${fileName}-${accessKey || `${issuerDocument || issuer}-${series}-${number}`}-${index}`, number, party, date, value, type: service ? "Prestação de Serviço" : "Venda", accessKey, notes, issuer, issuerDocument, series, identityAmbiguous: !accessKey && (!number || !(issuerDocument || issuer)) }];
  });
}

async function parsePdf(file: File): Promise<FiscalDocument[]> {
  const data = new Uint8Array(await file.arrayBuffer());
  const { getDocument } = await loadPdfReader();
  const document = await getDocument({ data, useSystemFonts: true }).promise;
  let text = "";
  for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
    const page = await document.getPage(pageNumber);
    const content = await page.getTextContent();
    for (const item of content.items as PdfTextItem[]) {
      if (item.str) text += `${item.str} `;
      if (item.hasEOL) text += "\n";
    }
  }
  if (!text.trim()) throw new Error("PDF_IMAGE_ONLY");
  return [parseFiscalPdfText(text, file.name)];
}

export async function POST(request: Request) {
  const rejected = rejectUnsafeMutation(request, FISCAL_DOCUMENT_MAX_REQUEST_BYTES);
  if (rejected) return rejected;
  const session = await getRequestSession(request);
  if (!session || !canAccessModule(session.role, "Notas Fiscais")) return NextResponse.json({ error: "Seu perfil não possui acesso às Notas Fiscais." }, { status: 403 });
  try {
    const form = await request.formData();
    const file = form.get("file");
    const ocrText = String(form.get("ocrText") ?? "").trim();
    if (!(file instanceof File)) return NextResponse.json({ error: "Selecione um arquivo PDF ou XML." }, { status: 400 });
    if (file.size > FISCAL_DOCUMENT_MAX_FILE_BYTES) return NextResponse.json({ error: `O arquivo deve ter no máximo ${uploadLimitMb(FISCAL_DOCUMENT_MAX_FILE_BYTES)}.` }, { status: 413 });
    const extension = file.name.toLocaleLowerCase("pt-BR").split(".").pop();
    const documents = extension === "xml" || /xml/i.test(file.type) ? parseXml(await file.text(), file.name) : extension === "pdf" || file.type === "application/pdf" ? ocrText ? [parseFiscalPdfText(ocrText, file.name)] : await parsePdf(file) : [];
    if (!documents.length) return NextResponse.json({ error: "Nenhuma nota fiscal reconhecida neste arquivo." }, { status: 422 });
    return NextResponse.json({ fileName: file.name, documents });
  } catch (error) {
    if (error instanceof Error && error.message === "PDF_IMAGE_ONLY") return NextResponse.json({ error: "Esta nota não possui texto pesquisável. Iniciando leitura óptica no navegador.", code: "OCR_REQUIRED" }, { status: 422 });
    return NextResponse.json({ error: error instanceof Error ? error.message : "Não foi possível interpretar o documento fiscal." }, { status: 500 });
  }
}

