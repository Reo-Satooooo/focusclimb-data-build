/**
 * 地形の格子の決め方（取得と前処理で共有）。
 * 遠くは範囲全体の GRID × GRID、ルートの周りは広い格子の k 分の 1 の細かい格子（ADR-0003）。
 */
import type { LatLon, MountainConfig } from './mountains';
import { metersBetween } from './route-line';

export const GRID = 256;
/** 細かい格子の目安の間隔（m）。元のデータの細かさに合わせる */
const DETAIL_TARGET_M = { gsi: 15, copernicus: 30 } as const;
/** 細かい格子の点の数の上限（同梱のデータを小さく保つ） */
const DETAIL_MAX_POINTS = 92_000;
/** 細かい格子の範囲: ルートの外接の四角に、ルートの対角の長さのこの割合を足す（長いルートは上限まで） */
const DETAIL_MARGIN = 0.45;
const DETAIL_MARGIN_MAX_M = 2000;
/** 細かい格子のふちを、広い格子へ少しずつ近づける幅（細かい格子の数） */
export const DETAIL_BLEND = 12;

export type Bbox = { west: number; east: number; south: number; north: number };

export type GridPlan = {
  bbox: Bbox;
  widthM: number;
  depthM: number;
  lonAtCol: (c: number) => number;
  latAtRow: (r: number) => number;
  detail: { col0: number; col1: number; row0: number; row1: number; k: number } | null;
};

export function planGrid(m: Pick<MountainConfig, 'source'>, bbox: Bbox, line: LatLon[]): GridPlan {
  const lonAtCol = (c: number) => bbox.west + ((bbox.east - bbox.west) * c) / (GRID - 1);
  const latAtRow = (r: number) => bbox.north - ((bbox.north - bbox.south) * r) / (GRID - 1);
  const lat0 = (bbox.south + bbox.north) / 2;
  const widthM = metersBetween({ lat: lat0, lon: bbox.west }, { lat: lat0, lon: bbox.east });
  const depthM = metersBetween({ lat: bbox.south, lon: bbox.west }, { lat: bbox.north, lon: bbox.west });
  const spacing = widthM / (GRID - 1);

  const lats = line.map((p) => p.lat);
  const lons = line.map((p) => p.lon);
  const diag = metersBetween(
    { lat: Math.min(...lats), lon: Math.min(...lons) },
    { lat: Math.max(...lats), lon: Math.max(...lons) },
  );
  const marginDegLat = Math.min(diag * DETAIL_MARGIN, DETAIL_MARGIN_MAX_M) / 111_195;
  const marginDegLon = marginDegLat / Math.cos((lat0 * Math.PI) / 180);
  const col = (lon: number) => ((lon - bbox.west) / (bbox.east - bbox.west)) * (GRID - 1);
  const row = (lat: number) => ((bbox.north - lat) / (bbox.north - bbox.south)) * (GRID - 1);
  const clamp = (v: number) => Math.max(0, Math.min(GRID - 1, v));
  const col0 = clamp(Math.floor(col(Math.min(...lons) - marginDegLon)));
  const col1 = clamp(Math.ceil(col(Math.max(...lons) + marginDegLon)));
  const row0 = clamp(Math.floor(row(Math.max(...lats) + marginDegLat)));
  const row1 = clamp(Math.ceil(row(Math.min(...lats) - marginDegLat)));
  let k = Math.floor(spacing / DETAIL_TARGET_M[m.source]);
  while (k >= 2 && ((col1 - col0) * k + 1) * ((row1 - row0) * k + 1) > DETAIL_MAX_POINTS) k--;
  return {
    bbox,
    widthM,
    depthM,
    lonAtCol,
    latAtRow,
    detail: k >= 2 ? { col0, col1, row0, row1, k } : null,
  };
}

/** 国土地理院の標高タイルの層とズーム。遠くは格子の間隔に合うズーム、細かい格子は DEM5A（無い所は DEM10B） */
export function gsiLayers(plan: GridPlan) {
  const lat0 = (plan.bbox.south + plan.bbox.north) / 2;
  const spacing = plan.widthM / (GRID - 1);
  const pxAt = (z: number) => (40_075_016 * Math.cos((lat0 * Math.PI) / 180)) / 2 ** z / 256;
  let z = 8;
  while (z < 14 && pxAt(z) > spacing / 2) z++;
  return {
    wide: { layer: 'dem_png', z },
    detail: { layer: 'dem5a_png', z: 15 },
    detailFill: { layer: 'dem_png', z: 14 },
  } as const;
}

export function detailBbox(plan: GridPlan): Bbox | null {
  const d = plan.detail;
  if (!d) return null;
  return {
    west: plan.lonAtCol(d.col0),
    east: plan.lonAtCol(d.col1),
    north: plan.latAtRow(d.row0),
    south: plan.latAtRow(d.row1),
  };
}

/** Copernicus の 1 枚から山の範囲だけを切り出したもの（.f32 と .json）。scripts/fetch-dem.ts が書く */
export const copernicusCropPath = (mountainId: string, tile: string) => `data-raw/dem/${mountainId}/${tile}`;

/** GLO-30 のタイル名から、同じ所の GLO-90 のタイル名（COG_10 → COG_30） */
export const glo90Name = (tile30: string) => tile30.replace('_COG_10_', '_COG_30_');
export const isGlo90 = (tile: string) => tile.includes('_COG_30_');
/** タイルの置き場（AWS Open Data。GLO-30 は copernicus-dem-30m、GLO-90 は copernicus-dem-90m） */
export const copernicusUrl = (tile: string) =>
  `https://copernicus-dem-${isGlo90(tile) ? 90 : 30}m.s3.amazonaws.com/${tile}/${tile}.tif`;

/** Copernicus GLO-30 のタイル名（1 度ごと。名前は南西の角） */
export function copernicusTiles(bbox: Bbox): string[] {
  const out: string[] = [];
  for (let lat = Math.floor(bbox.south); lat <= Math.floor(bbox.north); lat++) {
    for (let lon = Math.floor(bbox.west); lon <= Math.floor(bbox.east); lon++) {
      const ns = `${lat < 0 ? 'S' : 'N'}${String(Math.abs(lat)).padStart(2, '0')}`;
      const ew = `${lon < 0 ? 'W' : 'E'}${String(Math.abs(lon)).padStart(3, '0')}`;
      out.push(`Copernicus_DSM_COG_10_${ns}_00_${ew}_00_DEM`);
    }
  }
  return out;
}
