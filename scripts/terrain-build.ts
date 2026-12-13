/// <reference types="node" />
/**
 * 地形の格子を作る（同梱の山 scripts/build-mountain-data.ts と、一覧の山 scripts/catalog/build-r2.ts で共有）。
 * 標高の元: 日本の山は国土地理院の標高タイル、海外の山は Copernicus DEM GLO-30（ADR-0003）
 */
import { existsSync, readFileSync } from 'node:fs';

import { gsiSampler } from './gsi-tiles';
import {
  DETAIL_BLEND,
  GRID,
  type GridPlan,
  copernicusCropPath,
  copernicusTiles,
  gsiLayers,
  isGlo90,
} from './terrain-grid';

export type Sampler = (lat: number, lon: number) => number;
export type TerrainSource = { wide: Sampler; detail: Sampler; label: string };

/** 国土地理院: 遠くは DEM10B、ルートの周りは DEM5A（無い所は DEM10B の細かいズーム → 遠くの順で埋める） */
export function readGsi(plan: GridPlan): { wide: Sampler; detail: Sampler; label: string } {
  const l = gsiLayers(plan);
  const wide = gsiSampler(l.wide.layer, l.wide.z);
  const fine = gsiSampler(l.detail.layer, l.detail.z);
  const fill = gsiSampler(l.detailFill.layer, l.detailFill.z);
  const pick = (...vs: number[]) => vs.find((v) => !Number.isNaN(v)) ?? NaN;
  return {
    wide: (lat, lon) => wide(lon, lat),
    detail: (lat, lon) => pick(fine(lon, lat), fill(lon, lat), wide(lon, lat)),
    label: plan.detail
      ? `国土地理院 標高タイル（遠く ${l.wide.layer} z${l.wide.z}、ルートの周り ${l.detail.layer} z${l.detail.z}・${l.detailFill.layer} z${l.detailFill.z}）を加工`
      : `国土地理院 標高タイル（${l.wide.layer} z${l.wide.z}）を加工`,
  };
}

/** Copernicus GLO-30: 山の範囲を切り出したもの（scripts/fetch-dem.ts）を読み、双一次補間で引く */
export function readCopernicus(id: string, plan: GridPlan): { wide: Sampler; detail: Sampler; label: string } {
  const names = copernicusTiles(plan.bbox);
  type Crop = {
    tile: string;
    data: Float32Array;
    w: number;
    h: number;
    west: number;
    north: number;
    rx: number;
    ry: number;
  };
  const crops: Crop[] = [];
  for (const name of names) {
    const f = copernicusCropPath(id, name);
    if (!existsSync(`${f}.json`)) throw new Error(`${f}.json がない（npx tsx scripts/fetch-dem.ts ${id}）`);
    const meta = JSON.parse(readFileSync(`${f}.json`, 'utf8'));
    const buf = readFileSync(`${f}.f32`);
    crops.push({ ...meta, data: new Float32Array(buf.buffer, buf.byteOffset, buf.length / 4) });
  }
  /** 画素の中心で数えた位置が、切り出しの中で補間できる（隣の画素まである）ものを選ぶ */
  const sample: Sampler = (lat, lon) => {
    for (const c of crops) {
      const fx = (lon - c.west) / c.rx - 0.5;
      const fy = (lat - c.north) / c.ry - 0.5;
      const ix = Math.floor(fx);
      const iy = Math.floor(fy);
      if (ix < 0 || iy < 0 || ix + 1 >= c.w || iy + 1 >= c.h) continue;
      const u = fx - ix;
      const v = fy - iy;
      const p = (x: number, y: number) => c.data[y * c.w + x];
      const a = p(ix, iy) * (1 - u) + p(ix + 1, iy) * u;
      const b = p(ix, iy + 1) * (1 - u) + p(ix + 1, iy + 1) * u;
      return a * (1 - v) + b * v;
    }
    // タイルの境目の上（隣の画素が別のタイルにある所）は、いちばん近い画素の値
    for (const c of crops) {
      const ix = Math.round((lon - c.west) / c.rx - 0.5);
      const iy = Math.round((lat - c.north) / c.ry - 0.5);
      if (ix >= 0 && iy >= 0 && ix < c.w && iy < c.h) return c.data[iy * c.w + ix];
    }
    return NaN;
  };
  return {
    wide: sample,
    detail: sample,
    // GLO-30 の無い所を GLO-90 で埋めたときは、出典の名前にも GLO-90 を出す（scripts/fetch-dem.ts の copernicusSource）
    label: `Copernicus DEM ${crops.some((c) => isGlo90(c.tile)) ? (crops.every((c) => isGlo90(c.tile)) ? 'GLO-90' : 'GLO-30・GLO-90') : 'GLO-30'}（${crops.map((c) => `${c.tile.slice(22, 36)}${isGlo90(c.tile) ? ' 90m' : ''}`).join('・')}）を加工`,
  };
}

/**
 * 広い格子（GRID × GRID）と、ルートの周りの細かい格子に標高を打つ。
 * at は標高を引く関数（無い所は 0 にして数える。ルートの点にも使う）
 */
export function sampleTerrain(plan: GridPlan, src: TerrainSource, summitElevation: number, id: string) {
  const missing: string[] = [];
  const at = (s: Sampler, lat: number, lon: number) => {
    const e = s(lat, lon);
    if (Number.isNaN(e)) missing.push(`${lat.toFixed(5)},${lon.toFixed(5)}`);
    return Number.isNaN(e) ? 0 : Math.max(0, e);
  };
  let minE = Infinity;
  let maxE = -Infinity;
  // 標高は uint16 で持つ。ふつうは 0.1m 単位（6,553m まで）、それより高い山は 0.2m 単位
  const heightScale = summitElevation > 6500 ? 0.2 : 0.1;
  const keep = (e: number) => {
    minE = Math.min(minE, e);
    maxE = Math.max(maxE, e);
    return Math.round(e / heightScale);
  };

  // 1. 地形（遠く）: GRID x GRID に打ち直す（格子の中心ではなく端点を含める）
  const heights = new Uint16Array(GRID * GRID);
  for (let r = 0; r < GRID; r++) {
    for (let c = 0; c < GRID; c++) heights[r * GRID + c] = keep(at(src.wide, plan.latAtRow(r), plan.lonAtCol(c)));
  }
  /** 広い格子の値を、列・行の小数で双一次補間する（細かい格子のふちを広い格子にぴったり合わせる） */
  const wideAt = (fc: number, fr: number) => {
    const c = Math.min(GRID - 2, Math.floor(fc));
    const r = Math.min(GRID - 2, Math.floor(fr));
    const tc = fc - c;
    const tr = fr - r;
    const h = (rr: number, cc: number) => heights[rr * GRID + cc] * heightScale;
    return (h(r, c) * (1 - tc) + h(r, c + 1) * tc) * (1 - tr) + (h(r + 1, c) * (1 - tc) + h(r + 1, c + 1) * tc) * tr;
  };

  // 1b. 地形（ルートの周り）: 広い格子の k 分の 1 の格子。ふちの DETAIL_BLEND 格子で広い格子へ近づける
  let detail = null;
  const d = plan.detail;
  if (d) {
    const cols = (d.col1 - d.col0) * d.k + 1;
    const rows = (d.row1 - d.row0) * d.k + 1;
    const hs = new Uint16Array(cols * rows);
    for (let j = 0; j < rows; j++) {
      for (let i = 0; i < cols; i++) {
        const fc = d.col0 + i / d.k;
        const fr = d.row0 + j / d.k;
        const edge = Math.min(i, j, cols - 1 - i, rows - 1 - j);
        const t = Math.min(1, edge / DETAIL_BLEND);
        const w = t * t * (3 - 2 * t);
        hs[j * cols + i] = keep(at(src.detail, plan.latAtRow(fr), plan.lonAtCol(fc)) * w + wideAt(fc, fr) * (1 - w));
      }
    }
    detail = {
      col0: d.col0,
      row0: d.row0,
      k: d.k,
      cols,
      rows,
      heightsBase64: Buffer.from(hs.buffer).toString('base64'),
    };
  }
  if (missing.length)
    throw new Error(`${id}: 標高の無い所が ${missing.length} 点（例: ${missing.slice(0, 3).join(' / ')}）`);

  return { at, heights, detail, heightScale, minE, maxE };
}
