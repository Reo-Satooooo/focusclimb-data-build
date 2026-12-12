/// <reference types="node" />
/**
 * 一覧の山ごとに、山頂のまわり（半径 10km）の OSM の道・登山口・駐車場・バス停・山小屋・登山のルートを取る
 * （data-raw/catalog/osm/<Q>.json、git に入らない）。ルートを自動で作る元（scripts/catalog/auto-route.ts）。
 * Overpass は 1 本ずつ・間をあけて・混んでいたら待つ。取得済みは取り直さない。
 * 使い方: npx tsx scripts/catalog/fetch-osm-areas.ts [Q...]（省略で全部）
 * 通信に個人の情報を入れない。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

import { RAW_CATALOG, readCsv } from './catalog-files';

const UA = 'focusclimb-data-script';
const OVERPASS = process.env.OVERPASS ?? 'https://overpass-api.de/api/interpreter';
export const AREA_RADIUS_M = 10_000;
const WAIT_MS = 12_000;

// 車道は登山口へつなぐ分だけ（service・secondary などは数が多く重いので取らない）
const HIGHWAYS = 'path|footway|track|steps|bridleway|pedestrian|unclassified|tertiary';

export function areaQuery(lat: number, lon: number): string {
  const a = `(around:${AREA_RADIUS_M},${lat},${lon})`;
  return `[out:json][timeout:180];
(
  way["highway"~"^(${HIGHWAYS})$"]${a};
  relation["route"~"^(hiking|foot|mountain_hiking)$"]${a};
  node["highway"~"^(trailhead|bus_stop)$"]${a};
  node["railway"~"^(station|halt)$"]${a};
  nwr["amenity"="parking"]${a};
  nwr["tourism"~"^(alpine_hut|wilderness_hut)$"]${a};
  nwr["aerialway"="station"]${a};
  node["natural"~"^(peak|volcano)$"](around:2000,${lat},${lon});
);
out body geom qt;`;
}

/** 一覧の山の座標（facts.csv の最初の座標） */
export function summitCoords(): Map<string, { lat: number; lon: number }> {
  const out = new Map<string, { lat: number; lon: number }>();
  for (const r of readCsv(readFileSync(`${RAW_CATALOG}/facts.csv`, 'utf8'))) {
    const q = r.m.split('/').pop()!;
    const m = /POINT\(([-\d.]+) ([-\d.]+)\)/.exec(r.coord);
    if (m && !out.has(q)) out.set(q, { lon: Number(m[1]), lat: Number(m[2]) });
  }
  return out;
}

async function main() {
  const dir = `${RAW_CATALOG}/osm`;
  mkdirSync(dir, { recursive: true });
  const coords = summitCoords();
  const only = process.argv.slice(2);
  // SHARD=0/2 などで、2 つの Overpass のサーバーに分けて取る（それぞれ 1 本ずつ）
  const [shard, shards] = (process.env.SHARD ?? '0/1').split('/').map(Number);
  const targets = [...coords].filter(([q], i) => (!only.length || only.includes(q)) && i % shards === shard);
  // REVERSE=1 で後ろから（同じ組を 2 つのサーバーで前と後ろから取る。取得済みは飛ばす）
  if (process.env.REVERSE === '1') targets.reverse();
  // 一覧から外した山（scripts/catalog/review.json）は取らない
  const excluded = new Set(
    (JSON.parse(readFileSync('scripts/catalog/review.json', 'utf8')) as { exclude: { q: string }[] }).exclude.map(
      (e) => e.q,
    ),
  );
  for (let i = targets.length - 1; i >= 0; i--) if (excluded.has(targets[i][0])) targets.splice(i, 1);
  let n = 0;
  for (const [q, { lat, lon }] of targets) {
    const f = `${dir}/${q}.json`;
    if (existsSync(f)) continue;
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        const res = await fetch(OVERPASS, {
          method: 'POST',
          headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded' },
          body: `data=${encodeURIComponent(areaQuery(lat, lon))}`,
        });
        const text = await res.text();
        if (res.ok && text.trimStart().startsWith('{')) {
          writeFileSync(f, text);
          break;
        }
      } catch {
        // 接続が切れたら待ってやり直す
      }
      await new Promise((r) => setTimeout(r, 60_000));
    }
    n++;
    console.log(`${n}/${targets.length} ${q} ${existsSync(f) ? 'ok' : '取れなかった'}`);
    await new Promise((r) => setTimeout(r, WAIT_MS));
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
