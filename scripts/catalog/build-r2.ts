/// <reference types="node" />
/**
 * 一覧の山（scripts/catalog/catalog.json）の地形とルートを、Cloudflare R2（data.focusclimb.net）に置く形で作る（docs/design/scale-300/round2.md）。
 * 形は同梱の 6 座（src/data/<山>/terrain.json・route.json）と同じ。アプリは選んだ山だけ取りに行く（最初の 6 座は同梱のまま）。
 * 入力: data-raw/catalog/routes/<Q>.json（auto-route.ts）・data-raw/catalog/osm-geofabrik/<Q>.json（山小屋の名前・登山のルートの名前）
 * 標高: 日本の山は国土地理院の標高タイル、海外の山は Copernicus DEM GLO-30（scripts/fetch-dem.ts と同じ取り方。無いものだけ取る）
 * 出力: data-raw/r2/mountains/v<版>/<Q>/terrain.json・route.json（git に入らない）。一覧と大きさは r2-manifest.ts。
 * GitHub Actions では pipeline.ts が 1 座ずつ呼ぶ（衛星写真 satellite.jpg も）
 * 使い方: npx tsx scripts/catalog/build-r2.ts [Q...]（省略で全部。作り済みは飛ばす。FORCE=1 で作り直す）
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

import type { AppLanguage } from '../../src/i18n/languages';
import { fetchDem } from '../fetch-dem';
import type { LatLon } from '../mountains';
import { areaOf, metersBetween } from '../route-line';
import { readCopernicus, readGsi, sampleTerrain } from '../terrain-build';
import { GRID, planGrid } from '../terrain-grid';
import type { CatalogMountain } from './build-catalog';
import { CATALOG_JSON, RAW_CATALOG } from './catalog-files';
import { OSM_GEOFABRIK } from './fetch-osm-geofabrik';
import type { AutoRoute, OsmElement } from './route-finder';
import { readWalkSections, routeWalk } from './walk-override';

/** R2 に置くデータの版（形を変えたら上げる。アプリは版ごとに取り直す） */
export const R2_VERSION = 1;
export const R2_DIR = 'data-raw/r2';
export const r2MountainDir = (q: string) => `${R2_DIR}/mountains/v${R2_VERSION}/${q}`;

const ROUTE_STEP_M = 15;
const ROUTE_MAX_POINTS = 800;
/** 山小屋を区切りにする: ルートからこの距離まで、前後の区切りからこの道のりより離れている */
const HUT_MAX_M = 150;
const HUT_GAP_M = 300;

type Names = Partial<Record<AppLanguage, string>> & { en: string };

/** OSM の名前の欄 → アプリの言語（無い言語は英語で出す。英語も無ければ地元の名前） */
const OSM_NAME_KEYS: Record<AppLanguage, string[]> = {
  en: ['name:en'],
  ja: ['name:ja'],
  zhHant: ['name:zh-Hant', 'name:zh-TW', 'name:zh'],
  ko: ['name:ko'],
  es: ['name:es'],
  fr: ['name:fr'],
  de: ['name:de'],
  ptBR: ['name:pt-BR', 'name:pt'],
  it: ['name:it'],
};
export function osmNames(tags: Record<string, string> | undefined): Names | null {
  if (!tags?.name) return null;
  const out: Partial<Record<AppLanguage, string>> = {};
  for (const [lang, keys] of Object.entries(OSM_NAME_KEYS) as [AppLanguage, string[]][]) {
    const v = keys.map((k) => tags[k]).find(Boolean);
    if (v) out[lang] = v;
  }
  return { ...out, en: out.en ?? tags.name };
}

/** 範囲（一辺 km）: ルートの広がりの 2.4 倍・山頂の標高（km）の 4 倍・8km の大きい方、40km まで（今の 6 座の値に近い） */
export function areaKmOf(line: LatLon[], summitElevationM: number): number {
  const lats = line.map((p) => p.lat);
  const lons = line.map((p) => p.lon);
  const lat0 = (Math.min(...lats) + Math.max(...lats)) / 2;
  const w = metersBetween({ lat: lat0, lon: Math.min(...lons) }, { lat: lat0, lon: Math.max(...lons) });
  const h = metersBetween({ lat: Math.min(...lats), lon: lons[0] }, { lat: Math.max(...lats), lon: lons[0] });
  const extentKm = Math.max(w, h) / 1000;
  return Math.min(40, Math.ceil(Math.max(8, extentKm * 2.4, (summitElevationM / 1000) * 4)));
}

/** 等高線の間隔（衛星写真の無いときの地図の見た目）: 高さの幅で決める（今の 6 座と同じ組） */
export function contourOf(relief: number): [number, number] {
  return relief < 800 ? [10, 50] : relief < 2500 ? [50, 250] : [100, 500];
}

/** 1 座の terrain.json・route.json を作る（GitHub Actions の pipeline.ts からも使う） */
export async function buildR2Mountain(m: CatalogMountain, catalogWalk: number | null) {
  const out = r2MountainDir(m.q);
  if (!process.env.FORCE && existsSync(`${out}/route.json`)) return 'skip';
  const rf = `${RAW_CATALOG}/routes/${m.q}.json`;
  if (!existsSync(rf)) return 'no-route';
  const r = JSON.parse(readFileSync(rf, 'utf8')) as AutoRoute & { walkMinutes: number | null };
  if (r.status === 'failed' || !r.line || r.line.length < 2) return 'no-route';
  const line = r.line;
  // 道の終わりで止まるルートは、地形の範囲に山頂も入れる（玲央の決定 b: 山頂が地形の外の 5 座）。細かい格子はルートのまわりだけ
  const extent = r.goal?.kind === 'summit' ? line : [...line, { lat: r.summit.lat, lon: r.summit.lon }];
  const cfg = {
    id: m.q,
    source: (m.region === 'Japan' ? 'gsi' : 'copernicus') as 'gsi' | 'copernicus',
    areaKm: areaKmOf(extent, m.elevationM),
  };
  const plan = planGrid(cfg, areaOf(cfg, extent), line);
  await fetchDem(cfg.id, cfg.source, plan);
  const src = cfg.source === 'gsi' ? readGsi(plan) : readCopernicus(cfg.id, plan);
  const { at, heights, detail, heightScale, minE, maxE } = sampleTerrain(plan, src, m.elevationM, m.q);
  const { bbox } = plan;
  const lat0 = (bbox.south + bbox.north) / 2;
  const lonC = (bbox.west + bbox.east) / 2;
  const toLocal = (p: LatLon) => ({
    x: ((p.lon - lonC) / (bbox.east - bbox.west)) * plan.widthM,
    z: ((lat0 - p.lat) / (bbox.north - bbox.south)) * plan.depthM,
  });

  // ルート: 同梱の山と同じく、道のりに沿って等間隔に打ち直す
  const cum = [0];
  for (let i = 1; i < line.length; i++) cum.push(cum[i - 1] + metersBetween(line[i - 1], line[i]));
  const total = cum[cum.length - 1];
  const n = Math.max(2, Math.min(ROUTE_MAX_POINTS, Math.ceil(total / ROUTE_STEP_M) + 1));
  const step = total / (n - 1);
  const points: number[][] = [];
  const lls: LatLon[] = [];
  let seg = 0;
  for (let s = 0; s < n; s++) {
    const dist = Math.min(total, s * step);
    while (seg < line.length - 2 && cum[seg + 1] < dist) seg++;
    const span = cum[seg + 1] - cum[seg];
    const t = span > 0 ? (dist - cum[seg]) / span : 0;
    const a = line[seg];
    const b = line[seg + 1];
    const p = { lat: a.lat + (b.lat - a.lat) * t, lon: a.lon + (b.lon - a.lon) * t };
    const l = toLocal(p);
    lls.push(p);
    points.push([l.x, l.z, at(src.detail, p.lat, p.lon), dist]);
  }

  // 区切り: 始まり（登山口・バス停・山小屋などの名前があればその名前）→ ルートの近くの名前のある山小屋 → 終わり（山頂か道の終わり）
  const osm = existsSync(`${OSM_GEOFABRIK}/${m.q}.json`)
    ? (JSON.parse(readFileSync(`${OSM_GEOFABRIK}/${m.q}.json`, 'utf8')) as { source?: string; elements: OsmElement[] })
    : { elements: [] };
  const els = osm.elements;
  // 取り先: Geofabrik のまとめデータ（source に Geofabrik）か、Overpass の答え（1 回目・C で 1 座ずつ）
  const osmSource = osm.source?.startsWith('Geofabrik') ? 'Geofabrik' : 'Overpass';
  const nearest = (p: LatLon) => {
    let best = { i: 0, d: Infinity };
    lls.forEach((q, i) => {
      const d = metersBetween(p, q);
      if (d < best.d) best = { i, d };
    });
    return best;
  };
  const startTags = els.find(
    (e) =>
      e.type === 'node' &&
      r.start &&
      Math.abs(e.lat - r.start.lat) < 1e-7 &&
      Math.abs(e.lon - r.start.lon) < 1e-7 &&
      e.tags?.name,
  )?.tags;
  type Cp = { names?: Names; term?: string; osm: string | null; distance: number; elevation: number };
  const cps: Cp[] = [
    {
      ...(startTags ? { names: osmNames(startTags)! } : r.start?.name ? { names: { en: r.start.name } } : {}),
      term: startTags || r.start?.name ? undefined : 'trailhead',
      osm: null,
      distance: 0,
      elevation: points[0][2],
    },
  ];
  const huts = els
    .filter((e) => e.tags?.name && (e.tags.tourism === 'alpine_hut' || e.tags.tourism === 'wilderness_hut'))
    .map((e) => {
      const at2 =
        e.type === 'node'
          ? { lat: e.lat, lon: e.lon }
          : e.type === 'way'
            ? (e.center ?? e.geometry?.find(Boolean) ?? null)
            : null;
      return at2 ? { e, near: nearest(at2) } : null;
    })
    .filter((h): h is NonNullable<typeof h> => h !== null && h.near.d <= HUT_MAX_M)
    .sort((a, b) => a.near.i - b.near.i);
  for (const h of huts) {
    const d = points[h.near.i][3];
    if (d - cps[cps.length - 1].distance < HUT_GAP_M || total - d < HUT_GAP_M) continue;
    cps.push({
      names: osmNames(h.e.tags)!,
      osm: `${h.e.type}/${h.e.id}`,
      distance: d,
      elevation: points[h.near.i][2],
    });
  }
  cps.push({
    term: r.goal?.kind === 'summit' ? 'summit' : 'trailEnd',
    osm: null,
    distance: total,
    elevation: points[points.length - 1][2],
  });

  // ルートの名前: 使った登山のルート（relation）の名前があればそれ。無ければ null（アプリは始まりの名前で出す）
  const relName = els
    .filter((e) => e.type === 'relation' && (r.relationIds ?? []).includes(e.id) && e.tags?.name)
    .map((e) => osmNames(e.tags))[0];

  const round = (v: number, dd: number) => Math.round(v * 10 ** dd) / 10 ** dd;
  // 歩く時間: 調べた時間（catalogWalk）→ 区間の和 → 式 ＋ 道の終わりから山頂までの残り（walk-override.ts）
  const endsAtSummit = r.goal?.kind === 'summit';
  const timed = routeWalk(
    m.q,
    r.walkMinutes ?? null,
    Math.max(...points.map((p) => p[2])),
    m.elevationM,
    endsAtSummit,
    readWalkSections(),
  );
  const contour = contourOf(maxE - minE);
  mkdirSync(out, { recursive: true });
  writeFileSync(
    `${out}/terrain.json`,
    JSON.stringify({
      source: src.label,
      bbox,
      grid: GRID,
      widthM: round(plan.widthM, 1),
      depthM: round(plan.depthM, 1),
      heightScale,
      minElevation: round(minE, 1),
      maxElevation: round(maxE, 1),
      contour: { interval: contour[0], index: contour[1] },
      heightsBase64: Buffer.from(heights.buffer).toString('base64'),
      detail,
    }),
  );
  writeFileSync(
    `${out}/route.json`,
    JSON.stringify({
      source: `OpenStreetMap（${osmSource}、自動のルート ${r.status}）`,
      mountain: { id: m.q, wikidata: m.q, names: m.names, summitElevation: m.elevationM },
      endsAtSummit,
      walkMinutes: catalogWalk ?? timed.walkMinutes,
      walk: timed.walk,
      camera: null,
      names: relName ?? null,
      lengthM: round(total, 1),
      points: points.map((p) => [round(p[0], 1), round(p[1], 1), round(p[2], 1), round(p[3], 1)]),
      checkpoints: cps.map((c) => ({ ...c, distance: round(c.distance, 1), elevation: round(c.elevation, 1) })),
      // 確かめの印（routes.csv と同じ。カードで玲央が見る）
      review: { status: r.status, flags: r.flags, goal: r.goal?.kind ?? null, start: r.start?.kind ?? null },
    }),
  );
  return 'built';
}

async function main() {
  const catalog = JSON.parse(readFileSync(CATALOG_JSON, 'utf8')) as CatalogMountain[];
  const only = process.argv.slice(2);
  const counts: Record<string, number> = {};
  for (const m of catalog) {
    if (m.existing || (only.length && !only.includes(m.q))) continue;
    let res: string;
    try {
      res = await buildR2Mountain(m, m.walkMinutesOverride ?? null);
    } catch (e) {
      res = 'error';
      console.log(`${m.q} ${m.names.en}: ${(e as Error).message}`);
    }
    counts[res] = (counts[res] ?? 0) + 1;
    if (res === 'built') console.log(`${m.q} ${m.names.en}: 作った`);
  }
  console.log(JSON.stringify(counts));
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
