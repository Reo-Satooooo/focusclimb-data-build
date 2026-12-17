/// <reference types="node" />
/**
 * 一覧の山ぜんぶで、OSM からルートを自動で作り、歩行時間を式で出す（docs/design/scale-300）。
 * 入力: scripts/catalog/catalog.json（一覧）・data-raw/catalog/osm-geofabrik/<Q>.json（fetch-osm-geofabrik.ts。無ければ 1 回目の data-raw/catalog/osm/<Q>.json）
 * 出力: data-raw/catalog/routes/<Q>.json（線など。git に入らない）と docs/design/scale-300/routes.csv（結果の一覧）
 * 使い方: npx tsx scripts/catalog/auto-route.ts
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

import { CATALOG_JSON, RAW_CATALOG } from './catalog-files';
import type { CatalogMountain, Start } from './build-catalog';
import { elevationProfile, elevationSampler } from './elevation';
import { OSM_GEOFABRIK } from './fetch-osm-geofabrik';
import { directRoute, findRoute, type LatLon, type OsmElement } from './route-finder';
import { walkMinutesDin } from './walk-time';

const ROUTES_CSV = 'docs/design/scale-300/routes.csv';

/**
 * 道を遠くまで探す山。noTrail: 道の無い山（大きな車道も取り、道の終わりで止める。玲央の決定）。
 * direct: 決めたスタート（m.start）から山頂まで、道を探さずに道なしの線を引く（玲央の決定。round13）
 */
export type WideRoute = {
  q: string;
  maxGoalM: number;
  noTrail?: boolean;
  direct?: boolean;
  /**
   * 道なしの線の出発点と通過点（国の最高地点でない山。最高地点は lists.json の start）。
   * 玲央の決定（2026-12-17）: 道が山に届いていなかった 18 座を、ふつうのルートの出発点から山頂まで引き直す
   */
  start?: Pick<Start, 'name' | 'lat' | 'lon' | 'elevationM' | 'via'> & { source: string };
};
export const readWideRoutes = () =>
  (JSON.parse(readFileSync('scripts/catalog/review.json', 'utf8')) as { wideRoute: WideRoute[] }).wideRoute;

/**
 * 1 座のルートを作り、data-raw/catalog/routes/<Q>.json に書く（GitHub Actions の pipeline.ts からも使う）。
 * 低い国は決めたスタート（m.start、玲央の決定: 主な出発地）から。道を遠くまで探す山は review.json の wideRoute
 */
export async function routeMountain(m: CatalogMountain, osmFile: string, wide: WideRoute[]) {
  const elements = JSON.parse(readFileSync(osmFile, 'utf8')).elements;
  const w = wide.find((x) => x.q === m.q);
  const st = w?.start ?? m.start;
  const fixed = st ? { lat: st.lat, lon: st.lon, name: st.name } : undefined;
  // 標高でゴール・出発点を選ぶ（道の点と山頂の標高。読めなければ標高を見ずに選ぶ）
  const pts: LatLon[] = [m.coord];
  for (const e of elements as OsmElement[]) if (e.type === 'way') for (const g of e.geometry ?? []) if (g) pts.push(g);
  const elevAt = await elevationSampler(pts).catch(() => undefined);
  const r =
    w?.direct && fixed
      ? directRoute(m.coord, fixed, st?.via)
      : findRoute(elements, m.coord, w?.maxGoalM, fixed, w?.noTrail, elevAt);
  let walkMinutes: number | null = null;
  if (r.line) {
    try {
      walkMinutes = walkMinutesDin(await elevationProfile(r.line));
    } catch (e) {
      r.flags.push('long');
      r.reason = `標高が読めなかった: ${(e as Error).message}`;
    }
  }
  mkdirSync(`${RAW_CATALOG}/routes`, { recursive: true });
  writeFileSync(`${RAW_CATALOG}/routes/${m.q}.json`, JSON.stringify({ ...r, walkMinutes }));
  return { route: r, walkMinutes };
}

async function main() {
  const catalog = JSON.parse(readFileSync(CATALOG_JSON, 'utf8')) as CatalogMountain[];
  // 道を遠くまで探す山（2 回目のカードの答え。ふつうは山頂から 10km）
  const wide = readWideRoutes();
  mkdirSync(`${RAW_CATALOG}/routes`, { recursive: true });
  const rows: string[][] = [];
  const csvCell = (v: unknown) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v ?? ''));
  for (const m of catalog) {
    // 2 回目から Geofabrik のまとめデータ（fetch-osm-geofabrik.ts）を先に使う。無ければ 1 回目の Overpass のデータ
    const gf = `${OSM_GEOFABRIK}/${m.q}.json`;
    const osm = existsSync(gf) ? gf : `${RAW_CATALOG}/osm/${m.q}.json`;
    if (m.existing) {
      // 今の 6 座は手で作ったルートと調べた時間のまま（scripts/mountains.ts）
      rows.push([
        m.q,
        m.names.en,
        m.names.ja ?? '',
        m.region,
        'existing',
        '',
        '',
        '',
        '',
        '',
        String(m.walkMinutesOverride ?? ''),
        'researched',
        '',
      ]);
      continue;
    }
    if (!existsSync(osm)) {
      rows.push([
        m.q,
        m.names.en,
        m.names.ja ?? '',
        m.region,
        'failed',
        'OSM のデータをまだ取っていない',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
      ]);
      continue;
    }
    const { route: r, walkMinutes } = await routeMountain(m, osm, wide);
    const walk = walkMinutes == null ? '' : String(walkMinutes);
    rows.push([
      m.q,
      m.names.en,
      m.names.ja ?? '',
      m.region,
      r.status,
      r.reason ?? '',
      r.start ? `${r.start.kind}${r.start.name ? `:${r.start.name}` : ''}` : '',
      r.goal ? `${r.goal.kind}(${r.goal.metersToSummit}m)` : '',
      r.lengthM ? (r.lengthM / 1000).toFixed(1) : '',
      r.flags.join(' '),
      walk,
      walk ? 'formula' : '',
      (r.relationIds ?? []).join(' '),
    ]);
    console.log(`${m.q} ${m.names.en}: ${r.status} ${r.lengthM ?? ''}m ${walk}分 ${r.flags.join(' ')}`);
  }
  const head = [
    'wikidata',
    'name_en',
    'name_ja',
    'region',
    'status',
    'reason',
    'start',
    'goal',
    'length_km',
    'flags',
    'walk_minutes',
    'walk_source',
    'osm_relations',
  ];
  writeFileSync(ROUTES_CSV, [head, ...rows].map((r) => r.map(csvCell).join(',')).join('\n') + '\n');
  const count = (s: string) => rows.filter((r) => r[4] === s).length;
  console.log(`ok ${count('ok')}・review ${count('review')}・failed ${count('failed')}・existing ${count('existing')}`);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
