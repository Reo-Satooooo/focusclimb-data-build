/// <reference types="node" />
/**
 * ルートに沿った標高（歩行時間の式のため）。Copernicus GLO-30 の 1 度四方のファイル（COG）から、範囲の分だけ読む（HTTP の Range）。
 * GLO-30 の無い所は地形と同じく GLO-90（scripts/fetch-dem.ts の copernicusSource。アラガツ山などで歩行時間が出なかった）
 * 日本の山も含め、歩行時間の目安だけに使う（地図・3D の地形は今の前処理: 日本は国土地理院）
 */
import { fromUrl } from 'geotiff';

import { copernicusSource } from '../fetch-dem';
import { copernicusUrl } from '../terrain-grid';
import { type LatLon, meters } from './route-finder';

const UA = 'focusclimb-data-script';

function tileName(lat: number, lon: number) {
  const la = Math.floor(lat);
  const lo = Math.floor(lon);
  return `Copernicus_DSM_COG_10_${la < 0 ? 'S' : 'N'}${String(Math.abs(la)).padStart(2, '0')}_00_${lo < 0 ? 'W' : 'E'}${String(Math.abs(lo)).padStart(3, '0')}_00_DEM`;
}

/** 線を 25m ごとに打ち直し、[累積距離 m, 標高 m] の並びにする */
export async function elevationProfile(line: LatLon[]): Promise<[number, number][]> {
  const pts: { p: LatLon; d: number }[] = [{ p: line[0], d: 0 }];
  for (let i = 1; i < line.length; i++) {
    const seg = meters(line[i - 1], line[i]);
    const n = Math.max(1, Math.ceil(seg / 25));
    for (let s = 1; s <= n; s++) {
      const t = s / n;
      pts.push({
        p: {
          lat: line[i - 1].lat + (line[i].lat - line[i - 1].lat) * t,
          lon: line[i - 1].lon + (line[i].lon - line[i - 1].lon) * t,
        },
        d: pts[pts.length - 1].d + seg / n,
      });
    }
  }
  // タイルごとに、そのタイルに入る点の範囲だけを読む
  const byTile = new Map<string, number[]>();
  pts.forEach(({ p }, i) =>
    (byTile.get(tileName(p.lat, p.lon)) ?? byTile.set(tileName(p.lat, p.lon), []).get(tileName(p.lat, p.lon))!).push(i),
  );
  const elev = new Array<number>(pts.length).fill(NaN);
  for (const [name, idx] of byTile) {
    const tiff = await fromUrl(copernicusUrl(await copernicusSource(name)), { headers: { 'User-Agent': UA } });
    const image = await tiff.getImage();
    const [ox, oy] = image.getOrigin();
    const [rx, ry] = image.getResolution();
    const xs = idx.map((i) => (pts[i].p.lon - ox) / rx);
    const ys = idx.map((i) => (pts[i].p.lat - oy) / ry);
    const x0 = Math.max(0, Math.floor(Math.min(...xs)) - 1);
    const y0 = Math.max(0, Math.floor(Math.min(...ys)) - 1);
    const x1 = Math.min(image.getWidth(), Math.ceil(Math.max(...xs)) + 2);
    const y1 = Math.min(image.getHeight(), Math.ceil(Math.max(...ys)) + 2);
    const [data] = (await image.readRasters({ window: [x0, y0, x1, y1] })) as unknown as Float32Array[];
    const w = x1 - x0;
    idx.forEach((i, k) => {
      const x = Math.min(w - 1, Math.max(0, Math.round(xs[k] - x0 - 0.5)));
      const y = Math.min(y1 - y0 - 1, Math.max(0, Math.round(ys[k] - y0 - 0.5)));
      elev[i] = data[y * w + x];
    });
  }
  // 30m の格子の細かいでこぼこ（と、道と格子のずれ）が登りを水増しするので、前後 150m の平均でならす
  const smooth = elev.map((_, i) => {
    const w = elev.slice(Math.max(0, i - 3), i + 4).filter((v) => !Number.isNaN(v));
    return w.reduce((a, b) => a + b, 0) / w.length;
  });
  return pts.map((p, i) => [p.d, smooth[i]]);
}

/**
 * 範囲の標高をまとめて読み、点の標高を返す関数にする（ルートのゴール・出発点を標高で選ぶため。route-finder.ts の findRoute）。
 * 読めないタイル（海など）の点は NaN
 */
export async function elevationSampler(points: LatLon[]): Promise<(p: LatLon) => number> {
  const byTile = new Map<string, LatLon[]>();
  for (const p of points) {
    const name = tileName(p.lat, p.lon);
    (byTile.get(name) ?? byTile.set(name, []).get(name)!).push(p);
  }
  const grids = new Map<
    string,
    { ox: number; oy: number; rx: number; ry: number; x0: number; y0: number; w: number; h: number; data: Float32Array }
  >();
  for (const [name, ps] of byTile) {
    try {
      const tiff = await fromUrl(copernicusUrl(await copernicusSource(name)), { headers: { 'User-Agent': UA } });
      const image = await tiff.getImage();
      const [ox, oy] = image.getOrigin();
      const [rx, ry] = image.getResolution();
      // 点が多い（10 万を超える）ので、Math.min(...) を使わずに範囲を出す
      let [xMin, xMax, yMin, yMax] = [Infinity, -Infinity, Infinity, -Infinity];
      for (const p of ps) {
        const x = (p.lon - ox) / rx;
        const y = (p.lat - oy) / ry;
        [xMin, xMax, yMin, yMax] = [Math.min(xMin, x), Math.max(xMax, x), Math.min(yMin, y), Math.max(yMax, y)];
      }
      const x0 = Math.max(0, Math.floor(xMin) - 1);
      const y0 = Math.max(0, Math.floor(yMin) - 1);
      const x1 = Math.min(image.getWidth(), Math.ceil(xMax) + 2);
      const y1 = Math.min(image.getHeight(), Math.ceil(yMax) + 2);
      const [data] = (await image.readRasters({ window: [x0, y0, x1, y1] })) as unknown as Float32Array[];
      grids.set(name, { ox, oy, rx, ry, x0, y0, w: x1 - x0, h: y1 - y0, data });
    } catch {
      // 海などでタイルが無い所は NaN（標高を使わずに選ぶ）
    }
  }
  return (p) => {
    const g = grids.get(tileName(p.lat, p.lon));
    if (!g) return NaN;
    const x = Math.round((p.lon - g.ox) / g.rx - g.x0 - 0.5);
    const y = Math.round((p.lat - g.oy) / g.ry - g.y0 - 0.5);
    return x < 0 || y < 0 || x >= g.w || y >= g.h ? NaN : g.data[y * g.w + x];
  };
}
