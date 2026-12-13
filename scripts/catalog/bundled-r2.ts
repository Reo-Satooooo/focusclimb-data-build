/// <reference types="node" />
/**
 * 同梱の 6 座を、アプリの手作りのデータのまま R2 の形に写す（玲央の決定 A、2026-12-14。StepSummit が R2 から読むため）。
 * 自動ではルートを作らない（同梱の 6 座は手作りのルートを残す決定）。中身はアプリと 1 バイトも変えない
 *  - src/data/<id>/route.json・terrain.json → data-raw/r2/mountains/v<版>/<Q>/
 *  - assets/look/satellite-<id>.jpg → satellite.jpg、src/data/satellite.json の撮影日・太陽の向き → 一覧（index.json）の記録
 * 使うのは依頼の includeBundled と upload が両方 true の回だけ（pipeline.ts）
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

import type { CatalogMountain } from './build-catalog';
import { r2MountainDir } from './build-r2';
import { SATELLITE_META_DIR } from './r2-manifest';

export const BUNDLED_SATELLITE_JSON = 'src/data/satellite.json';
/** 同梱の 6 座（src/data/<id>/。一覧 catalog.json の existing と同じ） */
export const BUNDLED_IDS = ['fuji', 'takao', 'yari', 'kilimanjaro', 'montblanc', 'everest'] as const;
export const bundledFiles = (id: string) => ({
  route: `src/data/${id}/route.json`,
  terrain: `src/data/${id}/terrain.json`,
  satellite: `assets/look/satellite-${id}.jpg`,
});

/** 同梱の 1 座を写す。写したファイルの名前を返す */
export function copyBundled(m: CatalogMountain): string[] {
  if (!m.existing) throw new Error(`${m.q}: 同梱の山ではない`);
  const src = bundledFiles(m.existing);
  const dir = r2MountainDir(m.q);
  mkdirSync(dir, { recursive: true });
  copyFileSync(src.route, `${dir}/route.json`);
  copyFileSync(src.terrain, `${dir}/terrain.json`);
  const copied = ['route.json', 'terrain.json'];
  const meta = (
    JSON.parse(readFileSync(BUNDLED_SATELLITE_JSON, 'utf8')) as Record<
      string,
      { date: string; sunAzimuth: number; sunElevation: number }
    >
  )[m.existing];
  if (existsSync(src.satellite) && meta) {
    copyFileSync(src.satellite, `${dir}/satellite.jpg`);
    mkdirSync(SATELLITE_META_DIR, { recursive: true });
    writeFileSync(`${SATELLITE_META_DIR}/${m.q}.json`, JSON.stringify(meta));
    copied.push('satellite.jpg');
  }
  return copied;
}
