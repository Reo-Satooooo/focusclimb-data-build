/// <reference types="node" />
/**
 * R2（data.focusclimb.net）に置く山のデータの一覧 mountains/v<版>/index.json を作る（ADR-0008）。
 * 山ごとにファイルの大きさと SHA-256、衛星写真の撮影日と太陽の向き。アプリはこれを見て、選んだ山だけ取りに行く
 * 山の名前（今ある言語ぶん）・緯度経度・標高も足す（玲央の決定 2026-12-15。StepSummit がアプリを出し直さずに新しい山を地図に出すため。
 * 今ある項目は変えない・消さない。足すだけ）。元は山の一覧 catalog.json
 * 使い方: npx tsx scripts/catalog/r2-manifest.ts
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';

import type { CatalogMountain } from './build-catalog';
import { R2_DIR, R2_VERSION } from './build-r2';
import { CATALOG_JSON } from './catalog-files';

export type ManifestFile = { bytes: number; sha256: string };
/** 足した項目: 山の名前（今ある言語ぶん）・山頂の緯度経度・標高（m）。一覧に無い山には付けない */
export type ManifestPlace = { names: CatalogMountain['names']; lat: number; lon: number; elevationM: number };
export type Manifest = {
  version: number;
  generatedAt: string;
  mountains: Record<
    string,
    {
      files: Record<string, ManifestFile>;
      satellite: { date: string; sunAzimuth: number; sunElevation: number } | null;
    } & Partial<ManifestPlace>
  >;
};

export const MANIFEST_FILES = ['terrain.json', 'route.json', 'satellite.jpg'] as const;
/** 衛星写真の撮影日・太陽の向き（R2 には置かず、一覧にだけ入れる） */
export const SATELLITE_META_DIR = 'data-raw/pipeline/satellite';

/** 山の一覧の 1 座から、足す項目を作る（一覧に無ければ何も足さない） */
export function placeOf(m: CatalogMountain | undefined): Partial<ManifestPlace> {
  if (!m) return {};
  return { names: m.names, lat: m.coord.lat, lon: m.coord.lon, elevationM: m.elevationM };
}

export function writeManifest(): Manifest {
  const root = `${R2_DIR}/mountains/v${R2_VERSION}`;
  const catalog = JSON.parse(readFileSync(CATALOG_JSON, 'utf8')) as CatalogMountain[];
  const byQ = new Map(catalog.map((m) => [m.q, m]));
  const mountains: Manifest['mountains'] = {};
  for (const q of existsSync(root) ? readdirSync(root).sort() : []) {
    const dir = `${root}/${q}`;
    if (!statSync(dir).isDirectory() || !existsSync(`${dir}/route.json`)) continue;
    const files: Record<string, ManifestFile> = {};
    for (const f of MANIFEST_FILES) {
      if (!existsSync(`${dir}/${f}`)) continue;
      const buf = readFileSync(`${dir}/${f}`);
      files[f] = { bytes: buf.length, sha256: createHash('sha256').update(buf).digest('hex') };
    }
    const metaFile = `${SATELLITE_META_DIR}/${q}.json`;
    const meta = existsSync(metaFile)
      ? (JSON.parse(readFileSync(metaFile, 'utf8')) as {
          date: string;
          sunAzimuth: number;
          sunElevation: number;
        })
      : null;
    mountains[q] = {
      files,
      satellite: meta ? { date: meta.date, sunAzimuth: meta.sunAzimuth, sunElevation: meta.sunElevation } : null,
      ...placeOf(byQ.get(q)),
    };
  }
  const manifest: Manifest = { version: R2_VERSION, generatedAt: new Date().toISOString(), mountains };
  writeFileSync(`${root}/index.json`, JSON.stringify(manifest));
  return manifest;
}

if (require.main === module) {
  const m = writeManifest();
  const bytes = Object.values(m.mountains).reduce(
    (a, x) => a + Object.values(x.files).reduce((b, f) => b + f.bytes, 0),
    0,
  );
  console.log(`index.json: ${Object.keys(m.mountains).length} 座、${(bytes / 1e6).toFixed(1)}MB`);
}
