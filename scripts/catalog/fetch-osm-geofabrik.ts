/// <reference types="node" />
/**
 * 一覧の山ごとの OSM のまわりのデータを、Geofabrik のまとめデータ（国・地方ごとの .osm.pbf）から作る（docs/design/scale-300/round2.md）。
 * 1 回目は Overpass の公開サーバーから 1 座ずつ取った（約 9 時間・混むと失敗）。まとめデータを落として手元で切り出す形に替えた。
 *  1. Geofabrik の一覧（index-v1.json、地域の形つき）から、山頂のまわり（10km の四角の 4 隅と中心）を含む、いちばん小さい地域を選ぶ。
 *     国境の山は、点ごとに選んだ地域をすべて使い、切り出した結果を 1 つにまとめる
 *  2. 地域の .osm.pbf を落とす（無いものだけ。data-raw/catalog/geofabrik/、git に入らない）
 *  3. osmium で山ごとの四角を切り出し（extract）、道・登山口・駐車場・バス停・駅・ロープウェイ・山小屋・登山のルート・峰に絞り（tags-filter）、
 *     1 回目（fetch-osm-areas.ts の Overpass の答え）と同じ形の JSON にする（data-raw/catalog/osm-geofabrik/<Q>.json）
 * 道具: osmium-tool（Homebrew）。使い方: npx tsx scripts/catalog/fetch-osm-geofabrik.ts [Q...]（省略で全部）
 * 通信に個人の情報を入れない。Geofabrik へは 1 本ずつ落とす
 */
import { execFileSync } from 'node:child_process';
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';

import type { CatalogMountain } from './build-catalog';
import { CATALOG_JSON, RAW_CATALOG } from './catalog-files';
import { AREA_RADIUS_M } from './fetch-osm-areas';

export const UA = 'focusclimb-data-script';
const INDEX_URL = 'https://download.geofabrik.de/index-v1.json';
export const GF = `${RAW_CATALOG}/geofabrik`;
export const OSM_GEOFABRIK = `${RAW_CATALOG}/osm-geofabrik`;

/** 1 回目の Overpass の問い合わせと同じもの（fetch-osm-areas.ts の areaQuery） */
const FILTERS = [
  'w/highway=path,footway,track,steps,bridleway,pedestrian,unclassified,tertiary',
  'r/route=hiking,foot,mountain_hiking',
  'n/highway=trailhead,bus_stop',
  'n/railway=station,halt',
  'nwr/amenity=parking',
  'nwr/tourism=alpine_hut,wilderness_hut',
  'nwr/aerialway=station',
  'n/natural=peak,volcano',
];

type Ring = [number, number][];
type Feature = {
  properties: { id: string; parent?: string; urls: { pbf: string } };
  geometry: { type: 'Polygon' | 'MultiPolygon'; coordinates: Ring[] | Ring[][] } | null;
};
export type Region = { id: string; url: string; polys: Ring[][]; area: number };

function inRing(ring: Ring, lon: number, lat: number): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
const inPoly = (poly: Ring[], lon: number, lat: number) =>
  inRing(poly[0], lon, lat) && !poly.slice(1).some((h) => inRing(h, lon, lat));

function regions(): Region[] {
  const file = `${GF}/index-v1.json`;
  const idx = JSON.parse(readFileSync(file, 'utf8')) as { features: Feature[] };
  return idx.features
    .filter((f) => f.geometry)
    .map((f) => {
      const g = f.geometry!;
      const polys = (g.type === 'Polygon' ? [g.coordinates] : g.coordinates) as Ring[][];
      // 大きさの目安: 外側の輪の外接の四角の面積（度）
      let area = 0;
      for (const p of polys) {
        const xs = p[0].map((c) => c[0]);
        const ys = p[0].map((c) => c[1]);
        area += (Math.max(...xs) - Math.min(...xs)) * (Math.max(...ys) - Math.min(...ys));
      }
      return { id: f.properties.id, url: f.properties.urls.pbf, polys, area };
    });
}

/** 山頂のまわりの四角（半径 10km。道を遠くまで探す山は review.json の wideRoute の距離） */
export function boxOf(lat: number, lon: number, radiusM = AREA_RADIUS_M) {
  const dLat = radiusM / 111_195;
  const dLon = dLat / Math.cos((lat * Math.PI) / 180);
  return { west: lon - dLon, east: lon + dLon, south: lat - dLat, north: lat + dLat };
}

/** その山に使う地域（四角の 4 隅と中心のそれぞれで、含むいちばん小さい地域） */
function regionsFor(all: Region[], lat: number, lon: number, radiusM: number): Region[] {
  const b = boxOf(lat, lon, radiusM);
  const pts: [number, number][] = [
    [lon, lat],
    [b.west, b.south],
    [b.west, b.north],
    [b.east, b.south],
    [b.east, b.north],
  ];
  const out = new Map<string, Region>();
  for (const [x, y] of pts) {
    const r = all.filter((g) => g.polys.some((p) => inPoly(p, x, y))).sort((a, c) => a.area - c.area)[0];
    if (r) out.set(r.id, r);
  }
  return [...out.values()];
}

async function download(url: string, file: string) {
  if (existsSync(file)) return;
  mkdirSync(GF, { recursive: true });
  const t0 = Date.now();
  // Actions では curl で落とす（2 回、スイスを落とす途中で止まった）: 1 分のあいだ 100KB/秒を下回ったら切ってやり直す
  if (process.env.GITHUB_ACTIONS) {
    execFileSync(
      'curl',
      [
        '-fsSL',
        '--limit-rate',
        '30M',
        '--retry',
        '5',
        '--retry-all-errors',
        '--speed-limit',
        '100000',
        '--speed-time',
        '60',
        '-A',
        UA,
        '-o',
        `${file}.part`,
        url,
      ],
      { stdio: 'inherit' },
    );
  } else {
    const res = await fetch(url, { headers: { 'User-Agent': UA } });
    if (!res.ok || !res.body) throw new Error(`${url}: ${res.status}`);
    await finished(Readable.fromWeb(res.body as never).pipe(createWriteStream(`${file}.part`)));
  }
  renameSync(`${file}.part`, file);
  console.log(`  ${Math.round(statSync(file).size / 1e6)}MB を ${Math.round((Date.now() - t0) / 1000)} 秒で落とした`);
}

// ---------- OPL → Overpass の答えと同じ形 ----------

const unescape = (s: string) => s.replace(/%([0-9a-f]+)%/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)));
function tagsOf(s: string): Record<string, string> | undefined {
  if (!s) return undefined;
  const out: Record<string, string> = {};
  for (const kv of s.split(',')) {
    const i = kv.indexOf('=');
    out[unescape(kv.slice(0, i))] = unescape(kv.slice(i + 1));
  }
  return out;
}

type El = Record<string, unknown> & { type: string; id: number };
function parseOpl(text: string, coords: Map<number, { lat: number; lon: number }>, out: Map<string, El>) {
  const raw: { kind: string; id: number; f: Record<string, string> }[] = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    const parts = line.split(' ');
    const f: Record<string, string> = {};
    for (const p of parts.slice(1)) f[p[0]] = p.slice(1);
    raw.push({ kind: line[0], id: Number(parts[0].slice(1)), f });
  }
  for (const r of raw) if (r.kind === 'n') coords.set(r.id, { lat: Number(r.f.y), lon: Number(r.f.x) });
  for (const r of raw) {
    const tags = tagsOf(r.f.T ?? '');
    if (r.kind === 'n') {
      // 道の点だけの印の無い点は出さない（Overpass の答えにも無い）
      if (tags) out.set(`n${r.id}`, { type: 'node', id: r.id, lat: Number(r.f.y), lon: Number(r.f.x), tags });
    } else if (r.kind === 'w') {
      const nodes = (r.f.N ?? '')
        .split(',')
        .filter(Boolean)
        .map((n) => Number(n.slice(1)));
      const geometry = nodes.map((n) => coords.get(n) ?? null);
      const pts = geometry.filter((p): p is { lat: number; lon: number } => p !== null);
      const center = pts.length
        ? { lat: pts.reduce((a, p) => a + p.lat, 0) / pts.length, lon: pts.reduce((a, p) => a + p.lon, 0) / pts.length }
        : undefined;
      out.set(`w${r.id}`, { type: 'way', id: r.id, nodes, geometry, tags, center });
    } else if (r.kind === 'r') {
      const members = (r.f.M ?? '')
        .split(',')
        .filter(Boolean)
        .map((m) => {
          const at = m.indexOf('@');
          const type = { n: 'node', w: 'way', r: 'relation' }[m[0]] ?? m[0];
          return { type, ref: Number(m.slice(1, at)), role: unescape(m.slice(at + 1)) };
        });
      out.set(`r${r.id}`, { type: 'relation', id: r.id, members, tags });
    }
  }
}

/** Geofabrik の地域の一覧（無ければ落とす） */
export async function loadRegions(): Promise<Region[]> {
  if (!existsSync(`${GF}/index-v1.json`)) await download(INDEX_URL, `${GF}/index-v1.json`);
  return regions();
}

/** 山ごとの切り出しの半径（ふつう 10km、review.json の wideRoute の山は広く） */
export function radiusReader() {
  const wide = (
    JSON.parse(readFileSync('scripts/catalog/review.json', 'utf8')) as { wideRoute: { q: string; maxGoalM: number }[] }
  ).wideRoute;
  return (q: string) => wide.find((w) => w.q === q)?.maxGoalM ?? AREA_RADIUS_M;
}

export type RegionPlan = {
  /** 山ごとに使う地域 */
  plan: Map<string, string[]>;
  /** 地域ごとの山（1 つの地域の切り出しは 1 回の osmium extract で） */
  byRegion: Map<string, { region: Region; qs: CatalogMountain[] }>;
};
export function planRegions(all: Region[], targets: CatalogMountain[], radiusOf: (q: string) => number): RegionPlan {
  const byRegion = new Map<string, { region: Region; qs: CatalogMountain[] }>();
  const plan = new Map<string, string[]>();
  for (const m of targets) {
    const rs = regionsFor(all, m.coord.lat, m.coord.lon, radiusOf(m.q));
    plan.set(
      m.q,
      rs.map((r) => r.id),
    );
    for (const r of rs) {
      const e = byRegion.get(r.id) ?? { region: r, qs: [] };
      e.qs.push(m);
      byRegion.set(r.id, e);
    }
  }
  return { plan, byRegion };
}

export const regionPbf = (id: string) => `${GF}/${id.replace(/\//g, '_')}.osm.pbf`;
export const oplOf = (regionId: string, q: string) => `${GF}/cut/${regionId}/${q}.opl`;

/**
 * 1 つの地域の切り出し: data-raw/catalog/geofabrik/cut/<地域>/<Q>.opl。
 * removePbf: 切り出したら地域の .osm.pbf を消す（GitHub Actions は空きディスクが小さいので 1 つずつ落として消す）
 */
export async function cutRegion(
  id: string,
  region: Region,
  qs: CatalogMountain[],
  radiusOf: (q: string) => number,
  removePbf = false,
) {
  const pending = qs.filter((m) => !existsSync(oplOf(id, m.q)));
  if (!pending.length) return 0;
  const pbf = regionPbf(id);
  console.log(`${id}: 落とす（${region.url}）`);
  await download(region.url, pbf);
  cutPbf(id, pbf, pending, radiusOf);
  if (removePbf) rmSync(pbf);
  console.log(`${id}: ${pending.length} 座を切り出した`);
  return pending.length;
}

/** .osm.pbf から山ごとの四角を切り出し、道などに絞って OPL にする（data-raw/catalog/geofabrik/cut/<id>/<Q>.opl） */
export function cutPbf(id: string, pbf: string, pending: CatalogMountain[], radiusOf: (q: string) => number) {
  const dir = `${GF}/cut/${id}`;
  mkdirSync(dir, { recursive: true });
  const config = {
    directory: dir,
    extracts: pending.map((m) => {
      const b = boxOf(m.coord.lat, m.coord.lon, radiusOf(m.q));
      return { output: `${m.q}.osm.pbf`, bbox: [b.west, b.south, b.east, b.north] };
    }),
  };
  writeFileSync(`${dir}/extracts.json`, JSON.stringify(config));
  execFileSync('osmium', ['extract', '-c', `${dir}/extracts.json`, '--overwrite', '-s', 'smart', pbf], {
    stdio: 'inherit',
  });
  for (const m of pending) {
    const cut = `${dir}/${m.q}.osm.pbf`;
    const filtered = `${dir}/${m.q}.filtered.osm.pbf`;
    execFileSync('osmium', ['tags-filter', cut, ...FILTERS, '--overwrite', '-o', filtered]);
    const opl = execFileSync('osmium', ['cat', filtered, '-f', 'opl,add_metadata=false'], {
      maxBuffer: 1024 * 1024 * 1024,
    }).toString();
    writeFileSync(oplOf(id, m.q), opl);
    rmSync(cut);
    rmSync(filtered);
  }
}

/** 山の使う地域の切り出しを 1 つにまとめる（data-raw/catalog/osm-geofabrik/<Q>.json）。切り出しが足りなければ false */
export function mergeMountain(q: string, regionIds: string[]): boolean {
  if (!regionIds.every((id) => existsSync(oplOf(id, q)))) return false;
  const coords = new Map<number, { lat: number; lon: number }>();
  const els = new Map<string, El>();
  for (const id of regionIds) parseOpl(readFileSync(oplOf(id, q), 'utf8'), coords, els);
  mkdirSync(OSM_GEOFABRIK, { recursive: true });
  writeFileSync(
    `${OSM_GEOFABRIK}/${q}.json`,
    JSON.stringify({
      source: `Geofabrik ${regionIds.join('+')}`,
      elements: [...els.values()],
    }),
  );
  return true;
}

async function main() {
  const all = await loadRegions();
  const catalog = JSON.parse(readFileSync(CATALOG_JSON, 'utf8')) as CatalogMountain[];
  const only = process.argv.slice(2);
  const targets = catalog.filter((m) => !m.existing && (!only.length || only.includes(m.q)));
  mkdirSync(OSM_GEOFABRIK, { recursive: true });
  const radiusOf = radiusReader();
  const { plan, byRegion } = planRegions(all, targets, radiusOf);
  writeFileSync(`${GF}/plan.json`, JSON.stringify(Object.fromEntries(plan), null, 1));
  console.log(`地域 ${byRegion.size} 個: ${[...byRegion.keys()].join(', ')}`);
  if (process.env.PLAN_ONLY) return;
  // 落とすだけ（osmium が無くても先に落とせる）。小さい地域から
  if (process.env.DOWNLOAD_ONLY) {
    const sizes = existsSync(`${GF}/sizes.json`)
      ? (JSON.parse(readFileSync(`${GF}/sizes.json`, 'utf8')) as Record<string, number>)
      : {};
    const order = [...byRegion.values()].sort((a, b) => (sizes[a.region.id] ?? 0) - (sizes[b.region.id] ?? 0));
    for (const { region } of order) {
      const pbf = regionPbf(region.id);
      if (existsSync(pbf)) continue;
      const t0 = Date.now();
      await download(region.url, pbf);
      console.log(
        `${region.id}: 落とした（${((sizes[region.id] ?? 0) / 1e6).toFixed(0)}MB、${((Date.now() - t0) / 60000).toFixed(1)} 分）`,
      );
    }
    return;
  }
  for (const [id, { region, qs }] of byRegion) await cutRegion(id, region, qs, radiusOf);
  // 山ごとに、使った地域の切り出しを 1 つにまとめる
  for (const m of targets) mergeMountain(m.q, plan.get(m.q) ?? []);
  console.log(`${targets.length} 座を書いた（${OSM_GEOFABRIK}）`);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
