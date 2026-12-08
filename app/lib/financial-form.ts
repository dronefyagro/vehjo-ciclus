export const FINANCIAL_CLASSIFICATION_HIERARCHY = [
  "Tipo Contábil",
  "Conta Corrente",
  "Contabilidade",
  "Categoria Contábil",
  "Centro de Custo",
  "Empenho",
] as const;

const normalizedLabel = (value: unknown) => String(value ?? "")
  .normalize("NFD")
  .replace(/[\u0300-\u036f]/g, "")
  .replace(/\s+/g, " ")
  .trim()
  .toLocaleLowerCase("pt-BR");

export const classificationAppliesTo = (application: unknown, moduleName: unknown) => {
  const normalizedApplication = normalizedLabel(application || "Ambos");
  return normalizedApplication === "ambos" || normalizedApplication === normalizedLabel(moduleName);
};

export const clearDependentClassificationValues = (headers: string[], source: string[], changedIndex: number) => {
  const values = [...source];
  const changedLevel = FINANCIAL_CLASSIFICATION_HIERARCHY.findIndex((field) => normalizedLabel(field) === normalizedLabel(headers[changedIndex]));
  if (changedLevel < 0) return values;
  FINANCIAL_CLASSIFICATION_HIERARCHY.slice(changedLevel + 1).forEach((field) => {
    const dependentIndex = headers.findIndex((header) => normalizedLabel(header) === normalizedLabel(field));
    if (dependentIndex >= 0) values[dependentIndex] = "";
  });
  return values;
};

export const previousClassificationFields = (field: string) => {
  const level = FINANCIAL_CLASSIFICATION_HIERARCHY.findIndex((item) => normalizedLabel(item) === normalizedLabel(field));
  return level < 0 ? [] : FINANCIAL_CLASSIFICATION_HIERARCHY.slice(0, level);
};

export const orderedFinancialFieldIndexes = (headers: string[]) => {
  const classificationIndexes = FINANCIAL_CLASSIFICATION_HIERARCHY
    .map((field) => headers.findIndex((header) => normalizedLabel(header) === normalizedLabel(field)))
    .filter((index) => index >= 0);
  if (!classificationIndexes.length) return headers.map((_, index) => index);
  const classificationSet = new Set(classificationIndexes);
  const regularIndexes = headers.map((_, index) => index).filter((index) => !classificationSet.has(index));
  const firstClassificationIndex = Math.min(...classificationIndexes);
  const insertionIndex = regularIndexes.filter((index) => index < firstClassificationIndex).length;
  return [...regularIndexes.slice(0, insertionIndex), ...classificationIndexes, ...regularIndexes.slice(insertionIndex)];
};

export const localizedNumber = (input: unknown): number | null => {
  const compact = String(input ?? "").replace(/\s|\u00a0/g, "").replace(/R\$/gi, "");
  if (!compact || !/^-?[\d.,]+$/.test(compact)) return null;
  const lastComma = compact.lastIndexOf(","), lastDot = compact.lastIndexOf(".");
  let normalized = compact;
  if (lastComma > lastDot) normalized = compact.replace(/\./g, "").replace(",", ".");
  else if (lastDot > lastComma && lastComma >= 0) normalized = compact.replace(/,/g, "");
  else if (lastComma >= 0) normalized = compact.replace(",", ".");
  else if ((compact.match(/\./g) ?? []).length > 1) normalized = compact.replace(/\./g, "");
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
};

export const normalizeFinancialAmount = (input: unknown) => {
  const parsed = localizedNumber(input);
  return parsed === null ? String(input ?? "").trim() : String(Math.abs(parsed));
};

export const localizedNumbersEqual = (left: unknown, right: unknown) => {
  const leftNumber = localizedNumber(left), rightNumber = localizedNumber(right);
  return leftNumber !== null && rightNumber !== null && leftNumber === rightNumber;
};
