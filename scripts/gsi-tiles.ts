/// <reference types="node" />
/**
 * 国土地理院の標高タイル（PNG 形式）を読む。取得は scripts/fetch-gsi-tiles.ts、置き場は data-raw/gsi/。
 * 仕様: https://maps.gsi.go.jp/development/demtile.html
 *   x = 2^16 R + 2^8 G + B。x < 2^23 なら標高 = 0.01x（m）、x = 2^23 は無効値、x > 2^23 なら 0.01(x − 2^24)
 */
import { existsSync, readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';

export type GsiLayer = 'dem_png' | 'dem5a_png';

export const GSI_DIR = 'data-raw/gsi';

export const tilePath = (layer: GsiLayer, z: number, x: number, y: number) => `${GSI_DIR}/${layer}/${z}/${x}/${y}.png`;

/** 経度・緯度 → タイルの座標（小数。整数部がタイルの番号） */
export function tileXY(lon: number, lat: number, z: number) {
  const n = 2 ** z;
  const r = (lat * Math.PI) / 180;
  return { x: ((lon + 180) / 360) * n, y: ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n };
}

/**
 * 範囲を覆うタイルの番号。双一次補間は前後の画素を引くので、範囲のふちから 1 画素ぶん外まで含める
 * （範囲のふちがタイルの端の半画素の中にあると、隣のタイルが要る。立山で格子の東の 1 列が欠けた）
 */
export function tilesFor(bbox: { west: number; east: number; south: number; north: number }, z: number) {
  const a = tileXY(bbox.west, bbox.north, z);
  const b = tileXY(bbox.east, bbox.south, z);
  const px = 1 / 256;
  const out: { x: number; y: number }[] = [];
  for (let x = Math.floor(a.x - px); x <= Math.floor(b.x + px); x++)
    for (let y = Math.floor(a.y - px); y <= Math.floor(b.y + px); y++) out.push({ x, y });
  return out;
}

/** PNG（8bit の RGB / RGBA、インターレースなし）を読む */
function decodePng(buf: Buffer) {
  let p = 8;
  let w = 0;
  let h = 0;
  let bpp = 3;
  const idat: Buffer[] = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p);
    const type = buf.toString('ascii', p + 4, p + 8);
    const d = buf.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') {
      w = d.readUInt32BE(0);
      h = d.readUInt32BE(4);
      if (d[8] !== 8 || (d[9] !== 2 && d[9] !== 6) || d[12] !== 0) throw new Error('対応していない PNG');
      bpp = d[9] === 6 ? 4 : 3;
    }
    if (type === 'IDAT') idat.push(d);
    p += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = w * bpp;
  const out = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? out[y * stride + i - bpp] : 0;
      const b = y ? out[(y - 1) * stride + i] : 0;
      const c = i >= bpp && y ? out[(y - 1) * stride + i - bpp] : 0;
      let v = raw[y * (stride + 1) + 1 + i];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) {
        const pp = a + b - c;
        const pa = Math.abs(pp - a);
        const pb = Math.abs(pp - b);
        const pc = Math.abs(pp - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[y * stride + i] = v & 0xff;
    }
  }
  return { w, h, bpp, data: out };
}

/** 海（国土地理院が 404 を返したタイル・無効値）を 0m とみなす層。Copernicus の海も 0m なのと合わせる */
const SEA_AS_ZERO: GsiLayer[] = ['dem_png'];
const SEA_TILE = new Float32Array(256 * 256);

/**
 * 1 つの層・ズームのタイルから、経度・緯度の標高を双一次補間で引く。
 * ★ dem_png（DEM10B）は海を 0m にする（島・海辺の山: 利尻山・羅臼岳・宮之浦岳）。DEM5A の無効値は NaN のまま（細かい格子は DEM10B で埋める）。
 * 取っていないタイル（.404 の印も無い）は NaN のまま（取り忘れを検査で見つける）
 */
export function gsiSampler(layer: GsiLayer, z: number) {
  const seaZero = SEA_AS_ZERO.includes(layer);
  const cache = new Map<string, Float32Array | null>();
  const tile = (x: number, y: number) => {
    const key = `${x}/${y}`;
    if (!cache.has(key)) {
      const f = tilePath(layer, z, x, y);
      if (!existsSync(f)) cache.set(key, seaZero && existsSync(`${f}.404`) ? SEA_TILE : null);
      else {
        const png = decodePng(readFileSync(f));
        const e = new Float32Array(256 * 256);
        for (let i = 0; i < 256 * 256; i++) {
          const o = i * png.bpp;
          const v = png.data[o] * 65536 + png.data[o + 1] * 256 + png.data[o + 2];
          const invalid = v === 2 ** 23 || (png.bpp === 4 && png.data[o + 3] === 0);
          e[i] = invalid ? (seaZero ? 0 : NaN) : v < 2 ** 23 ? v * 0.01 : (v - 2 ** 24) * 0.01;
        }
        cache.set(key, e);
      }
    }
    return cache.get(key) ?? null;
  };
  /** 全体の画素の座標で 1 画素を引く */
  const pixel = (px: number, py: number) => {
    const t = tile(Math.floor(px / 256), Math.floor(py / 256));
    return t ? t[(py % 256) * 256 + (px % 256)] : NaN;
  };
  return (lon: number, lat: number) => {
    const { x, y } = tileXY(lon, lat, z);
    const fx = x * 256 - 0.5;
    const fy = y * 256 - 0.5;
    const ix = Math.floor(fx);
    const iy = Math.floor(fy);
    const tx = fx - ix;
    const ty = fy - iy;
    const a = pixel(ix, iy) * (1 - tx) + pixel(ix + 1, iy) * tx;
    const b = pixel(ix, iy + 1) * (1 - tx) + pixel(ix + 1, iy + 1) * tx;
    return a * (1 - ty) + b * ty;
  };
}
