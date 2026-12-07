export type PaginatedSheetRow = string[];

const READ_PAGE_SIZE = 5_000;
const MAX_READ_PAGES = 200;

export async function readSheetRowsPaginated(
  spreadsheetId: string,
  headers: Record<string, string>,
  sheet: string,
  firstColumn = "A",
  lastColumn = "Z",
  startRow = 1,
) {
  const rows: PaginatedSheetRow[] = [];
  for (let page = 0; page < MAX_READ_PAGES; page += 1) {
    const from = startRow + page * READ_PAGE_SIZE;
    const to = from + READ_PAGE_SIZE - 1;
    const range = encodeURIComponent(`'${sheet}'!${firstColumn}${from}:${lastColumn}${to}`);
    const response = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${range}?majorDimension=ROWS&valueRenderOption=FORMATTED_VALUE`,
      { headers, cache: "no-store" },
    );
    if (!response.ok) throw new Error(`Não foi possível ler a aba ${sheet}.`);
    const body = await response.json() as { values?: PaginatedSheetRow[] };
    const pageRows = body.values ?? [];
    rows.push(...pageRows);
    if (pageRows.length < READ_PAGE_SIZE) return { rows, partial: false };
  }
  return { rows, partial: true };
}
