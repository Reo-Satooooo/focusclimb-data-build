/// <reference types="node" />
/**
 * 山ごとの標高データを data-raw/ に取る（git に入らない）。範囲はルートから決める（先に scripts/fetch-osm.ts）。
 *   日本の山: 国土地理院の標高タイル → data-raw/gsi/。1 枚ずつ間をあけ、無いものだけを取る
 *   海外の山: Copernicus DEM GLO-30（AWS Open Data、認証なし）→ data-raw/dem/<山>/。
 *     1 度四方のファイル（COG）から、範囲の分だけを読む（HTTP の Range。まるごと落とすと 1 枚 20 分かかったため）
 * 使い方: npx tsx scripts/fetch-dem.ts [山の id ...]（省略で全部）
 * 通信に個人の情報（メールアドレスなど）を入れない。
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { fromFile, fromUrl } from 'geotiff';
import { dirname } from 'node:path';

import { tilePath, tilesFor } from './gsi-tiles';
import { RAW, mountainsFromArgs } from './mountains';
import { areaOf, chainRoute } from './route-line';
import {
  type Bbox,
  type GridPlan,
  copernicusCropPath,
  copernicusTiles,
  copernicusUrl,
  detailBbox,
  glo90Name,
  gsiLayers,
  planGrid,
} from './terrain-grid';

const UA = 'focusclimb-data-script';
const WAIT_MS = 400;

async function get(url: string, file: string): Promise<'ok' | 'missing'> {
  mkdirSync(dirname(file), { recursive: true });
  const res = await fetch(url, { headers: { 'User-Agent': UA } });
  if (res.status === 404) return 'missing';
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  return 'ok';
}

/**
 * ★ GLO-30 のタイルが公開されていない所（アルメニア・アゼルバイジャン。AWS で 404）だけ GLO-90 のタイルを使う。
 * GLO-30 がある所は GLO-30 のまま。出典は src/i18n/attributions.ts の COPERNICUS_90_*
 */
export async function copernicusSource(tile30: string): Promise<string> {
  if (existsSync(`${RAW}/dem/${tile30}.tif`)) return tile30;
  const head = (t: string) =>
    fetch(copernicusUrl(t), { method: 'HEAD', headers: { 'User-Agent': UA } }).then((r) => r.status);
  if ((await head(tile30)) !== 404) return tile30;
  const tile90 = glo90Name(tile30);
  if ((await head(tile90)) === 200) return tile90;
  return tile30;
}

/** Copernicus の 1 枚から、範囲（と補間のための 2 画素の余白）だけを読み、Float32 の生のデータと位置の JSON にする */
async function cropCopernicus(tile: string, bbox: Bbox, out: string) {
  const local = `${RAW}/dem/${tile}.tif`;
  const tiff = existsSync(local)
    ? await fromFile(local)
    : await fromUrl(copernicusUrl(tile), {
        headers: { 'User-Agent': UA },
      });
  const image = await tiff.getImage();
  const [ox, oy] = image.getOrigin();
  const [rx, ry] = image.getResolution(); // ry は負
  const w = image.getWidth();
  const h = image.getHeight();
  const x0 = Math.max(0, Math.floor((bbox.west - ox) / rx) - 2);
  const x1 = Math.min(w, Math.ceil((bbox.east - ox) / rx) + 2);
  const y0 = Math.max(0, Math.floor((bbox.north - oy) / ry) - 2);
  const y1 = Math.min(h, Math.ceil((bbox.south - oy) / ry) + 2);
  if (x1 <= x0 || y1 <= y0) return;
  const [data] = (await image.readRasters({ window: [x0, y0, x1, y1] })) as unknown as Float32Array[];
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(`${out}.f32`, Buffer.from(new Float32Array(data).buffer));
  writeFileSync(
    `${out}.json`,
    JSON.stringify({ tile, west: ox + x0 * rx, north: oy + y0 * ry, rx, ry, w: x1 - x0, h: y1 - y0 }),
  );
}

/** 1 座の地形の範囲の標高データを取る（無いものだけ）。一覧の山（scripts/catalog/build-r2.ts）からも使う */
export async function fetchDem(id: string, source: 'gsi' | 'copernicus', plan: GridPlan) {
  {
    const m = { id, source };
    if (m.source === 'gsi') {
      const layers = gsiLayers(plan);
      const d = detailBbox(plan);
      const jobs = [
        { ...layers.wide, bbox: plan.bbox },
        ...(d
          ? [
              { ...layers.detail, bbox: d },
              { ...layers.detailFill, bbox: d },
            ]
          : []),
      ];
      let fetched = 0;
      for (const job of jobs) {
        for (const { x, y } of tilesFor(job.bbox, job.z)) {
          const f = tilePath(job.layer, job.z, x, y);
          if (existsSync(f) || existsSync(`${f}.404`)) continue;
          const r = await get(`https://cyberjapandata.gsi.go.jp/xyz/${job.layer}/${job.z}/${x}/${y}.png`, f);
          if (r === 'missing') writeFileSync(`${f}.404`, ''); // データの無いタイル（海など）。次から取りに行かない
          fetched++;
          await new Promise((res) => setTimeout(res, WAIT_MS));
        }
      }
      console.log(`${m.id}: 国土地理院の標高タイル 新しく ${fetched} 枚`);
    } else {
      for (const t of copernicusTiles(plan.bbox)) {
        const out = copernicusCropPath(m.id, t);
        if (existsSync(`${out}.json`)) continue;
        const tile = await copernicusSource(t);
        await cropCopernicus(tile, plan.bbox, out);
        console.log(`${m.id}: ${tile} の範囲を読んだ`);
      }
    }
  }
}

async function main() {
  for (const m of mountainsFromArgs(process.argv)) {
    const { line } = chainRoute(m);
    await fetchDem(m.id, m.source, planGrid(m, areaOf(m, line), line));
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
