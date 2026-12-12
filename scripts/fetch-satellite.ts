/// <reference types="node" />
/**
 * 地形に貼る衛星写真（デザインの見本「案C 地形の質感」）を assets/look/satellite-<山>.jpg に書く。
 * 元は Copernicus Sentinel-2 L2A の赤・緑・青のバンド（B04・B03・B02、10m、地表の反射率、UTM の COG）。
 * AWS Open Data にあり、認証なしで読める。
 *   場面の検索: Element84 の earth-search（STAC）。範囲の中の雲（SCL の分類）が少ない日を選び、同じ日の複数のタイルを継ぎ合わせる
 *   読み方: COG から範囲の分だけを HTTP の Range で読む（まるごとは落とさない）
 *   色: 反射率から自前で色にする（TCI は反射率 0.2 ほどで白く飛び、雪や氷河の模様が消えるため）
 * 出力の範囲は src/data/<山>/terrain.json の bbox ちょうど。経度・緯度に対して線形（北が上、u が東）:
 *   lon = west + u * (east - west)、lat = north - v * (north - south)
 * 出典の表示（必須）: 「Contains modified Copernicus Sentinel data <年>」。選んだ場面は docs/design/look/satellite.md
 * 使い方: npx tsx scripts/fetch-satellite.ts [山の id ...]（省略で 6 座）
 *   日を決めて取り直す: npx tsx scripts/fetch-satellite.ts fuji --date=2025-09-08
 * 通信に個人の情報（メールアドレスなど）を入れない。JPEG への変換は macOS の sips、Linux（GitHub Actions）は ImageMagick。
 * 一覧の山（R2 に置く分）は scripts/catalog/pipeline.ts が makeSatellite を使う。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fromUrl } from 'geotiff';

import { RAW } from './mountains';
import { encodePng } from './png';

const UA = 'focusclimb-data-script';
const STAC = 'https://earth-search.aws.element84.com/v1/search';
const SIZE = 2048;
/** 1 画素を 2×2 に分けて平均する（10m の元を 12〜15m に縮めるときのちらつきを抑える） */
const SUB = 2;
/** JPEG の質。1 枚がこの大きさを超えたら質を下げてやり直す */
const JPEG_QUALITY = 82;
const JPEG_MIN_QUALITY = 60;
const MAX_BYTES = 1.2 * 1024 * 1024;
const OUT_DIR = 'assets/look';
const CACHE = `${RAW}/satellite`;

type Bbox = { west: number; east: number; south: number; north: number };

/** 山ごとの探す時期。日本の山は雪の少ない初夏〜秋（雪は点数で避ける）、エベレストはモンスーン明け〜冬の晴れた季節 */
const SEASONS: Record<string, { months: number[]; years: number[] }> = {
  fuji: { months: [5, 6, 7, 8, 9, 10, 11], years: [2023, 2024, 2025] },
  yari: { months: [6, 7, 8, 9, 10], years: [2023, 2024, 2025] },
  everest: { months: [10, 11, 12, 1, 2], years: [2023, 2024, 2025] },
  // 出典の年（2024–2025）に収めるため、高尾山は 2024 年から
  takao: { months: [4, 5, 6, 7, 8, 9, 10, 11], years: [2024, 2025] },
  // モンブランは夏（雪は当たり前なので弱く避ける）、キリマンジャロは乾季
  montblanc: { months: [7, 8, 9], years: [2023, 2024, 2025] },
  kilimanjaro: { months: [1, 2, 7, 8, 9, 10], years: [2023, 2024, 2025] },
};
/** 場面の雲の割合（タイル全体）でまず絞り、上位のこの数の日だけ、範囲の中の雲を SCL で数える */
const CANDIDATES = 30;
/**
 * 点数（小さいほどよい）の重み。雲・雲の影の % + 雪の % × snow + 太陽が 60 度より低い分 × 0.05。
 * 日本の山は雪を強く避ける（範囲の数 % でも山頂が真っ白になる）。エベレストは雪が当たり前なので弱く
 */
const SNOW_WEIGHT: Record<string, number> = {
  fuji: 3,
  yari: 3,
  takao: 3,
  everest: 0.1,
  montblanc: 0.1,
  kilimanjaro: 0.5,
};
/** 選んだ場面の記録（撮影日・太陽の向き）。アプリは太陽の向きで、写真に焼き付いた影を薄める（src/lib/satellite.ts） */
const META = 'src/data/satellite.json';
const ALL = ['takao', 'fuji', 'yari', 'montblanc', 'kilimanjaro', 'everest'];
const SUN_WEIGHT = 0.05;

type Item = {
  id: string;
  date: string;
  cloud: number;
  snow: number;
  nodata: number;
  epsg: number;
  /** 赤・緑・青のバンドの COG */
  bands: [string, string, string];
  /** DN → 反射率（反射率 = DN × scale + offset。処理の版 04.00 以降は offset −0.1） */
  scale: number;
  offset: number;
  /** 場面の分類（SCL、20m）。雲・雲の影・雪の数え上げに使う */
  scl: string;
  /** 撮ったときの太陽の高さ（度）。低いと山の影が写真に焼き付く（アプリの動く光と食い違う） */
  sunElevation: number;
  sunAzimuth: number;
};

// ---------- 経度・緯度 → UTM（WGS84、Krüger の級数。誤差は mm の桁） ----------

const A = 6378137;
const F = 1 / 298.257223563;
const N = F / (2 - F);
const A_HAT = (A / (1 + N)) * (1 + (N * N) / 4 + N ** 4 / 64);
const ALPHA = [
  N / 2 - (2 / 3) * N ** 2 + (5 / 16) * N ** 3,
  (13 / 48) * N ** 2 - (3 / 5) * N ** 3,
  (61 / 240) * N ** 3,
];
const E = Math.sqrt(F * (2 - F));
const K0 = 0.9996;

/** EPSG 326xx（北半球）/ 327xx（南半球）の UTM の座標（m） */
function toUtm(lon: number, lat: number, epsg: number): [number, number] {
  const zone = epsg % 100;
  const south = Math.floor(epsg / 100) === 327;
  const lon0 = ((zone - 1) * 6 - 180 + 3) * (Math.PI / 180);
  const phi = lat * (Math.PI / 180);
  const dl = lon * (Math.PI / 180) - lon0;
  const sinPhi = Math.sin(phi);
  const t = Math.sinh(Math.atanh(sinPhi) - E * Math.atanh(E * sinPhi));
  const xi = Math.atan2(t, Math.cos(dl));
  const eta = Math.atanh(Math.sin(dl) / Math.sqrt(1 + t * t));
  let x = eta;
  let y = xi;
  for (let j = 1; j <= 3; j++) {
    const a = ALPHA[j - 1];
    x += a * Math.cos(2 * j * xi) * Math.sinh(2 * j * eta);
    y += a * Math.sin(2 * j * xi) * Math.cosh(2 * j * eta);
  }
  return [500000 + K0 * A_HAT * x, (south ? 10000000 : 0) + K0 * A_HAT * y];
}

// ---------- 場面を探す ----------

async function search(bbox: Bbox, from: string, to: string): Promise<Item[]> {
  const items: Item[] = [];
  const body = {
    collections: ['sentinel-2-l2a'],
    bbox: [bbox.west, bbox.south, bbox.east, bbox.north],
    datetime: `${from}T00:00:00Z/${to}T23:59:59Z`,
    // タイル全体では雲が多くても、範囲の中は晴れていることがあるので広めに取る
    query: { 'eo:cloud_cover': { lt: 60 } },
    limit: 100,
  };
  const res = await fetch(STAC, {
    method: 'POST',
    headers: { 'User-Agent': UA, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`STAC: ${res.status}`);
  const json = (await res.json()) as {
    features: {
      id: string;
      properties: Record<string, unknown>;
      assets: Record<string, { href: string; 'raster:bands'?: { scale?: number; offset?: number }[] }>;
    }[];
  };
  for (const f of json.features) {
    const p = f.properties;
    const code = (p['proj:epsg'] as number | undefined) ?? Number(String(p['proj:code'] ?? '').replace('EPSG:', ''));
    const bands = [f.assets.red?.href, f.assets.green?.href, f.assets.blue?.href];
    const scl = f.assets.scl?.href;
    // COG（https の .tif）だけを使う。古い一部の場面は s3:// の JP2 を指していて、範囲だけを読めない
    const cog = (h?: string): h is string => !!h && h.startsWith('https://') && h.endsWith('.tif');
    if (!bands.every(cog) || !cog(scl) || !code) continue;
    const rb = f.assets.red['raster:bands']?.[0];
    items.push({
      id: f.id,
      date: String(p.datetime).slice(0, 10),
      cloud: Number(p['eo:cloud_cover'] ?? 100),
      snow: Number(p['s2:snow_ice_percentage'] ?? 0),
      nodata: Number(p['s2:nodata_pixel_percentage'] ?? 0),
      epsg: code,
      bands: bands as [string, string, string],
      scale: rb?.scale ?? 0.0001,
      offset: rb?.offset ?? 0,
      scl,
      sunElevation: Number(p['view:sun_elevation'] ?? 45),
      sunAzimuth: Number(p['view:sun_azimuth'] ?? 180),
    });
  }
  return items;
}

/** 同じ日の場面をまとめ、タイル全体の雲の少ない順に並べる */
function rankDates(items: Item[], months: number[]): { date: string; items: Item[]; score: number }[] {
  const byDate = new Map<string, Item[]>();
  for (const it of items) {
    if (!months.includes(Number(it.date.slice(5, 7)))) continue;
    // 同じタイルの別の処理（_0 と _1。軌道の切れ目で欠けの位置が違う）も両方とも継ぎ合わせに使う
    byDate.set(it.date, [...(byDate.get(it.date) ?? []), it]);
  }
  return [...byDate.entries()]
    .map(([date, list]) => ({
      date,
      items: list,
      score: Math.max(...list.map((x) => x.cloud)),
    }))
    .sort((a, b) => a.score - b.score);
}

// ---------- COG から範囲を読む ----------

/** 読んだ範囲（1 バンド）。値 0 はデータの無い画素 */
type Patch = {
  epsg: number;
  x0: number;
  y0: number;
  rx: number;
  ry: number;
  w: number;
  h: number;
  px: ArrayLike<number>;
};

/** 読み込みが時々失敗する（S3 の一時的な不調）ので、間をあけて 3 回まで試す */
async function readPatch(href: string, epsg: number, bbox: Bbox): Promise<Patch | null> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await readPatchOnce(href, epsg, bbox);
    } catch (e) {
      if (attempt >= 3) throw e;
      console.log(`  読み込みに失敗、やり直す（${attempt}）: ${href}`);
      await new Promise((r) => setTimeout(r, 3000 * attempt));
    }
  }
}

async function readPatchOnce(href: string, epsg: number, bbox: Bbox): Promise<Patch | null> {
  const tiff = await fromUrl(href, { headers: { 'User-Agent': UA } });
  const image = await tiff.getImage();
  const [ox, oy] = image.getOrigin();
  const [rx, ry] = image.getResolution(); // ry は負
  // bbox の縁を細かく UTM に移して、外接の四角を取る（経緯度の線は UTM では少し曲がる）
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i <= 32; i++) {
    const s = i / 32;
    for (const [lon, lat] of [
      [bbox.west + s * (bbox.east - bbox.west), bbox.north],
      [bbox.west + s * (bbox.east - bbox.west), bbox.south],
      [bbox.west, bbox.south + s * (bbox.north - bbox.south)],
      [bbox.east, bbox.south + s * (bbox.north - bbox.south)],
    ]) {
      const [x, y] = toUtm(lon, lat, epsg);
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
  }
  const px0 = Math.max(0, Math.floor((minX - ox) / rx) - 2);
  const px1 = Math.min(image.getWidth(), Math.ceil((maxX - ox) / rx) + 2);
  const py0 = Math.max(0, Math.floor((maxY - oy) / ry) - 2);
  const py1 = Math.min(image.getHeight(), Math.ceil((minY - oy) / ry) + 2);
  if (px1 <= px0 || py1 <= py0) return null;
  const [data] = (await image.readRasters({ window: [px0, py0, px1, py1] })) as unknown as ArrayLike<number>[];
  return { epsg, x0: ox + px0 * rx, y0: oy + py0 * ry, rx, ry, w: px1 - px0, h: py1 - py0, px: data };
}

/** いちばん近い画素の値（SCL 用）。範囲の外か、データの無い画素（0）なら -1 */
function nearest(p: Patch, x: number, y: number): number {
  const ix = Math.floor((x - p.x0) / p.rx);
  const iy = Math.floor((y - p.y0) / p.ry);
  if (ix < 0 || iy < 0 || ix >= p.w || iy >= p.h) return -1;
  const v = p.px[iy * p.w + ix];
  return v === 0 ? -1 : v;
}

/**
 * 範囲の中の雲・雲の影・雪・データの無い部分の割合を SCL で数える（128×128 の点で）。
 * SCL の分類: 3 雲の影、8・9 雲、10 薄い巻雲、11 雪・氷
 */
async function localCover(items: Item[], bbox: Bbox) {
  const patches: Patch[] = [];
  for (const it of items) {
    const p = await readPatch(it.scl, it.epsg, bbox);
    if (p) patches.push(p);
  }
  const G = 128;
  let cloud = 0;
  let snow = 0;
  let empty = 0;
  for (let j = 0; j < G; j++) {
    for (let i = 0; i < G; i++) {
      const lon = bbox.west + ((i + 0.5) / G) * (bbox.east - bbox.west);
      const lat = bbox.north - ((j + 0.5) / G) * (bbox.north - bbox.south);
      let v = -1;
      for (const p of patches) {
        const [x, y] = toUtm(lon, lat, p.epsg);
        v = nearest(p, x, y);
        if (v >= 0) break;
      }
      if (v < 0) empty++;
      else if (v === 3 || v === 8 || v === 9 || v === 10) cloud++;
      else if (v === 11) snow++;
    }
  }
  const n = G * G;
  return { cloud: (cloud / n) * 100, snow: (snow / n) * 100, empty: (empty / n) * 100 };
}

/** 1 つの場面の 3 バンド（赤・緑・青。同じ格子）と、DN → 反射率の offset（下の offsetOf） */
type Scene = { item: Item; r: Patch; g: Patch; b: Patch; offset: number };

/**
 * STAC の raster:bands は offset −0.1（処理の版 04.00 以降の DN は反射率 + 0.1）と書くが、
 * earth-search の COG には既に offset を引いたもの（DN 1000 未満がふつうにある）が混じる（2026-12 に確かめた）。
 * offset が残っていれば DN は 1000 未満にならないので、データの無い所を除いて 1% 以上が 1000 未満なら offset 0 とみなす
 */
function offsetOf(p: Patch, metaOffset: number): number {
  if (metaOffset === 0) return 0;
  let valid = 0;
  let low = 0;
  for (let i = 0; i < p.px.length; i += 7) {
    const v = p.px[i];
    if (v === 0) continue;
    valid++;
    if (v < 1000) low++;
  }
  return valid > 0 && low / valid > 0.01 ? 0 : metaOffset;
}

/** 双線形で 1 点の反射率を取る。範囲の外か、データの無い画素（0）に掛かれば false */
function sample(sc: Scene, x: number, y: number, out: number[]): boolean {
  const p = sc.r;
  const fx = (x - p.x0) / p.rx - 0.5;
  const fy = (y - p.y0) / p.ry - 0.5;
  const ix = Math.floor(fx);
  const iy = Math.floor(fy);
  if (ix < 0 || iy < 0 || ix + 1 >= p.w || iy + 1 >= p.h) return false;
  const tx = fx - ix;
  const ty = fy - iy;
  const i00 = iy * p.w + ix;
  const idx = [i00, i00 + 1, i00 + p.w, i00 + p.w + 1];
  const wts = [(1 - tx) * (1 - ty), tx * (1 - ty), (1 - tx) * ty, tx * ty];
  const bands = [sc.r, sc.g, sc.b];
  for (let c = 0; c < 3; c++) {
    let v = 0;
    for (let k = 0; k < 4; k++) {
      const dn = bands[c].px[idx[k]];
      if (dn === 0) return false;
      v += dn * wts[k];
    }
    out[c] = v * sc.item.scale + sc.offset;
  }
  return true;
}

/** bbox を SIZE×SIZE に描く（反射率）。埋まらなかった画素の割合も返す */
function render(scenes: Scene[], bbox: Bbox): { refl: Float32Array; empty: number } {
  const refl = new Float32Array(SIZE * SIZE * 3);
  const px = [0, 0, 0];
  let empty = 0;
  for (let v = 0; v < SIZE; v++) {
    for (let u = 0; u < SIZE; u++) {
      const acc = [0, 0, 0];
      let n = 0;
      for (let sy = 0; sy < SUB; sy++) {
        for (let sx = 0; sx < SUB; sx++) {
          const lon = bbox.west + ((u + (sx + 0.5) / SUB) / SIZE) * (bbox.east - bbox.west);
          const lat = bbox.north - ((v + (sy + 0.5) / SUB) / SIZE) * (bbox.north - bbox.south);
          for (const sc of scenes) {
            const [x, y] = toUtm(lon, lat, sc.r.epsg);
            if (sample(sc, x, y, px)) {
              acc[0] += px[0];
              acc[1] += px[1];
              acc[2] += px[2];
              n++;
              break;
            }
          }
        }
      }
      const o = (v * SIZE + u) * 3;
      if (n === 0) empty++;
      else for (let c = 0; c < 3; c++) refl[o + c] = acc[c] / n;
    }
  }
  return { refl, empty: empty / (SIZE * SIZE) };
}

/** 反射率 → 色の明るさの倍率。森（赤 0.03・緑 0.06 ほど）が暗く沈みすぎない程度 */
const GAIN = 2.2;
/** 黒の点（反射率）。残ったもや（薄い白さ）を引いて締める */
const BLACK = 0.012;
/** 彩度を少しだけ上げる（大気の補正のあとの色は淡い） */
const SATURATION = 1.25;

/**
 * 反射率から 8bit の色へ。黒の点を引いて倍率をかけ、明るいところは Reinhard の式でなめらかに寄せ（反射率 1 で白。
 * 雪・氷河の起伏を残す）、sRGB のガンマ（1/2.2）。3 色に同じ曲線（色味は変えない）
 */
function toRgb(refl: Float32Array): Uint8Array {
  const out = new Uint8Array(refl.length);
  const white = GAIN;
  const tone = (r: number) => {
    const x = Math.max(0, r - BLACK) * GAIN;
    return Math.min(1, (x * (1 + x / (white * white))) / (1 + x)) ** (1 / 2.2);
  };
  for (let i = 0; i < refl.length; i += 3) {
    const c = [tone(refl[i]), tone(refl[i + 1]), tone(refl[i + 2])];
    const l = 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];
    for (let k = 0; k < 3; k++) out[i + k] = Math.round(Math.min(1, Math.max(0, l + (c[k] - l) * SATURATION)) * 255);
  }
  return out;
}

export type SatelliteMeta = { date: string; scenes: string[]; sunAzimuth: number; sunElevation: number };
export type SatelliteOptions = { months: number[]; years: number[]; snowWeight: number; date?: string };

/** PNG → JPEG（Mac は sips、Linux（GitHub Actions）は ImageMagick） */
function toJpeg(png: string, jpg: string, quality: number) {
  if (process.platform === 'darwin')
    execFileSync('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', String(quality), png, '--out', jpg], {
      stdio: 'ignore',
    });
  else execFileSync('convert', [png, '-quality', String(quality), jpg], { stdio: 'ignore' });
}

/** 範囲（bbox）の衛星写真を 1 枚作り、jpg に書く。key は雲の数え上げの記録の名前 */
export async function makeSatellite(
  key: string,
  bbox: Bbox,
  jpg: string,
  opts: SatelliteOptions,
): Promise<SatelliteMeta> {
  const { date } = opts;
  const items: Item[] = [];
  if (date) items.push(...(await search(bbox, date, date)));
  else {
    // 1 回の検索は 100 件までなので、月ごとに探す
    for (const y of opts.years) {
      for (const mo of opts.months) {
        const last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
        const mm = String(mo).padStart(2, '0');
        items.push(...(await search(bbox, `${y}-${mm}-01`, `${y}-${mm}-${last}`)));
      }
    }
  }
  const dates = rankDates(items, date ? [Number(date.slice(5, 7))] : opts.months);
  if (dates.length === 0) throw new Error(`${key}: 場面が見つからない`);
  // 候補の日ごとに、範囲の中の雲・雪を数えて点数にする（小さいほどよい。覆えない日は外す）
  // 数えた結果は data-raw/satellite/cover-<山>.json に残し、やり直しのときは読まない
  const coverFile = `${CACHE}/cover-${key}.json`;
  const coverCache = (existsSync(coverFile) ? JSON.parse(readFileSync(coverFile, 'utf8')) : {}) as Record<
    string,
    { cloud: number; snow: number; empty: number }
  >;
  mkdirSync(CACHE, { recursive: true });
  const scored: { date: string; items: Item[]; score: number }[] = [];
  for (const d of dates.slice(0, CANDIDATES)) {
    // データの無い部分が少ない場面を先に（継ぎ目を減らす）
    const ordered = [...d.items].sort((a, b) => a.nodata - b.nodata);
    const ck = ordered.map((x) => x.id).join(',');
    const c = coverCache[ck] ?? (await localCover(ordered, bbox));
    coverCache[ck] = c;
    writeFileSync(coverFile, JSON.stringify(coverCache, null, 1));
    console.log(
      `${key}: ${d.date} 雲 ${c.cloud.toFixed(1)}% 雪 ${c.snow.toFixed(1)}% 欠け ${c.empty.toFixed(1)}% ` +
        `太陽 ${Math.min(...ordered.map((x) => x.sunElevation)).toFixed(0)}°（${ordered.map((x) => x.id).join(', ')}）`,
    );
    if (c.empty > 0.1) continue;
    const sun = Math.min(...ordered.map((x) => x.sunElevation));
    const score = c.cloud + c.snow * opts.snowWeight + Math.max(0, 60 - sun) * SUN_WEIGHT;
    scored.push({ date: d.date, items: ordered, score });
  }
  scored.sort((a, b) => a.score - b.score);
  for (const d of scored.slice(0, 2)) {
    console.log(`${key}: ${d.date} を描く（点数 ${d.score.toFixed(2)}）`);
    const scenes: Scene[] = [];
    for (const it of d.items) {
      const [r, g, b] = await Promise.all(it.bands.map((h) => readPatch(h, it.epsg, bbox)));
      if (!r || !g || !b) continue;
      const offset = offsetOf(r, it.offset);
      console.log(`  ${it.id}: offset ${offset}（STAC の値 ${it.offset}）`);
      scenes.push({ item: it, r, g, b, offset });
    }
    const { refl, empty } = render(scenes, bbox);
    if (empty > 0.001) {
      console.log(`  覆えない部分が ${(empty * 100).toFixed(2)}% あるので次へ`);
      continue;
    }
    mkdirSync(dirname(jpg), { recursive: true });
    const png = `${CACHE}/satellite-${key}.png`;
    writeFileSync(png, encodePng(SIZE, SIZE, toRgb(refl)));
    let quality = JPEG_QUALITY;
    for (;;) {
      toJpeg(png, jpg, quality);
      if (statSync(jpg).size <= MAX_BYTES || quality <= JPEG_MIN_QUALITY) break;
      quality = Math.max(JPEG_MIN_QUALITY, quality - 4);
    }
    rmSync(png);
    const used = d.items.map((x) => x.id).join(', ');
    console.log(`  → ${jpg}（${(statSync(jpg).size / 1024).toFixed(0)} KB、質 ${quality}）場面: ${used}`);
    const avg = (f: (x: Item) => number) => d.items.reduce((a, x) => a + f(x), 0) / d.items.length;
    return {
      date: d.date,
      scenes: d.items.map((x) => x.id),
      sunAzimuth: Math.round(avg((x) => x.sunAzimuth) * 10) / 10,
      sunElevation: Math.round(avg((x) => x.sunElevation) * 10) / 10,
    };
  }
  throw new Error(`${key}: bbox を覆える日が見つからない`);
}

async function make(id: string, date?: string) {
  const terrain = JSON.parse(readFileSync(`src/data/${id}/terrain.json`, 'utf8')) as { bbox: Bbox };
  const season = SEASONS[id] ?? { months: [6, 7, 8, 9, 10], years: [2024, 2025] };
  const meta = (existsSync(META) ? JSON.parse(readFileSync(META, 'utf8')) : {}) as Record<string, unknown>;
  meta[id] = await makeSatellite(id, terrain.bbox, `${OUT_DIR}/satellite-${id}.jpg`, {
    ...season,
    snowWeight: SNOW_WEIGHT[id] ?? 1,
    date,
  });
  const sorted = Object.fromEntries(ALL.filter((k) => meta[k]).map((k) => [k, meta[k]]));
  writeFileSync(META, JSON.stringify(sorted, null, 2) + '\n');
}

async function main() {
  const args = process.argv.slice(2);
  const date = args.find((a) => a.startsWith('--date='))?.slice('--date='.length);
  const ids = args.filter((a) => !a.startsWith('--'));
  for (const id of ids.length ? ids : ALL) await make(id, date);
}

if (require.main === module) {
  main().catch((e: unknown) => {
    console.error(e);
    process.exit(1);
  });
}
