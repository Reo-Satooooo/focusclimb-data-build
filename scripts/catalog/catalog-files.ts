/** 山の一覧（scripts/catalog）のファイルの置き場と、CSV の読み込み */
export const CANDIDATES_CSV = 'docs/design/scale-300/candidates.csv';
export const RAW_CATALOG = 'data-raw/catalog';
export const CATALOG_JSON = 'scripts/catalog/catalog.json';
/** 区分ごとの一覧（玲央が見る。build-catalog.ts が書く） */
export const LISTS_CSV = 'docs/design/scale-300/lists.csv';

/** 引用符の付いた値（中のカンマ・二重の引用符）に対応した CSV の読み込み。1 行目が見出し */
export function readCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
      cell = '';
    } else cell += ch;
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  const [head, ...body] = rows;
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ''])));
}
