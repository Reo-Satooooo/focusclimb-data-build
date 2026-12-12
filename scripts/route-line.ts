/// <reference types="node" />
/**
 * OSM の way をつないで、始点から終点までの 1 本の線にする（取得した data-raw/osm/<山>/ways.json から）。
 * 前の線の端に近い方の端から次の way をつなぐ。端が離れていれば直線で補い、その区間を記録する。
 */
import { existsSync, readFileSync } from 'node:fs';

import { type LatLon, type MountainConfig, osmDir } from './mountains';

const R = 6371008.8;

export function metersBetween(a: LatLon, b: LatLon): number {
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLon = ((b.lon - a.lon) * Math.PI) / 180;
  const m = Math.cos((((a.lat + b.lat) / 2) * Math.PI) / 180);
  return R * Math.hypot(dLat, dLon * m);
}

export type Gap = { after: string; meters: number; from: LatLon; to: LatLon };

type OsmWay = { type: string; id: number; geometry?: LatLon[] };

export function loadWays(m: MountainConfig): Map<number, LatLon[]> {
  const f = `${osmDir(m.id)}/ways.json`;
  if (!existsSync(f)) throw new Error(`${f} がない（npx tsx scripts/fetch-osm.ts ${m.id}）`);
  const data = JSON.parse(readFileSync(f, 'utf8')) as { elements: OsmWay[] };
  return new Map(data.elements.filter((e) => e.type === 'way').map((e) => [e.id, e.geometry ?? []]));
}

/** つなぐ点が 1m 以上離れていたら「すき間」とする */
const GAP_M = 1;

function nearestIndex(pts: LatLon[], p: LatLon): { index: number; meters: number } {
  let index = 0;
  let meters = Infinity;
  pts.forEach((q, i) => {
    const d = metersBetween(p, q);
    if (d < meters) {
      meters = d;
      index = i;
    }
  });
  return { index, meters };
}

/**
 * way は端どうしでなく、途中の node でつながることがある（枝の往復を入れないため）。
 * 各 way は「前の線の終わりにいちばん近い頂点」から「次の部分にいちばん近い頂点」までを使う
 */
export function chainRoute(m: MountainConfig): { line: LatLon[]; gaps: Gap[] } {
  const ways = loadWays(m);
  const parts: { label: string; pts: LatLon[] }[] = m.ways.map((w) => {
    if (typeof w === 'number') {
      const g = ways.get(w);
      if (!g || g.length === 0) throw new Error(`${m.id}: way ${w} の形がない`);
      return { label: `way ${w}`, pts: g };
    }
    return { label: `点 ${w.lat.toFixed(5)},${w.lon.toFixed(5)}`, pts: [w] };
  });
  /** 部分 b の中で、部分 a のどれかの頂点にいちばん近い頂点 */
  const touching = (a: LatLon[], b: LatLon[]) => {
    let best = { index: 0, meters: Infinity };
    for (const p of a) {
      const n = nearestIndex(b, p);
      if (n.meters < best.meters) best = n;
    }
    return best;
  };
  const line: LatLon[] = [];
  const gaps: Gap[] = [];
  parts.forEach((p, i) => {
    const pts = p.pts;
    const prev = parts[i - 1];
    const next = parts[i + 1];
    let from: number;
    if (i === 0) {
      // 最初: 始点があればそこから。無ければ、次の部分から遠い方の端から
      from = m.start
        ? nearestIndex(pts, m.start).index
        : next && touching(next.pts, pts).index < pts.length / 2
          ? pts.length - 1
          : 0;
    } else {
      const tail = line[line.length - 1];
      const n = nearestIndex(pts, tail);
      from = n.index;
      if (n.meters >= GAP_M) gaps.push({ after: prev.label, meters: n.meters, from: tail, to: pts[from] });
    }
    let to: number;
    if (!next) {
      // 最後: 終点があればそこまで。無ければ、つないだ点から遠い方の端まで
      to = m.end ? nearestIndex(pts, m.end).index : from < pts.length / 2 ? pts.length - 1 : 0;
    } else {
      to = touching(next.pts, pts).index;
      // 次とつながる点がつないだ点と同じなら（端で触れているだけ）、遠い方の端まで行く
      if (to === from && pts.length > 1 && i > 0) to = from < pts.length / 2 ? pts.length - 1 : 0;
    }
    const seg = from <= to ? pts.slice(from, to + 1) : pts.slice(to, from + 1).reverse();
    const sameAsTail = line.length > 0 && metersBetween(line[line.length - 1], seg[0]) < GAP_M;
    line.push(...(sameAsTail ? seg.slice(1) : seg));
  });
  return { line: trim(line, m.start, m.end), gaps };
}

/** 始点・終点にいちばん近い頂点より外を落とす */
function trim(line: LatLon[], start?: LatLon, end?: LatLon): LatLon[] {
  const nearest = (p: LatLon) => {
    let best = Infinity;
    let at = 0;
    line.forEach((q, i) => {
      const d = metersBetween(p, q);
      if (d < best) {
        best = d;
        at = i;
      }
    });
    return at;
  };
  const a = start ? nearest(start) : 0;
  const b = end ? nearest(end) : line.length - 1;
  const out = line.slice(Math.min(a, b), Math.max(a, b) + 1);
  return a <= b ? out : out.reverse();
}

/** 線の外接の四角の中心と、一辺 areaKm の正方形の範囲 */
export function areaOf(m: Pick<MountainConfig, 'areaKm'>, line: LatLon[]) {
  const lats = line.map((p) => p.lat);
  const lons = line.map((p) => p.lon);
  const lat0 = (Math.min(...lats) + Math.max(...lats)) / 2;
  const lon0 = (Math.min(...lons) + Math.max(...lons)) / 2;
  const half = (m.areaKm * 1000) / 2;
  const dLat = (half / R) * (180 / Math.PI);
  const dLon = dLat / Math.cos((lat0 * Math.PI) / 180);
  return { west: lon0 - dLon, east: lon0 + dLon, south: lat0 - dLat, north: lat0 + dLat };
}
