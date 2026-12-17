/// <reference types="node" />
/**
 * R2 の山の歩く時間を決める（1 か所。build-r2.ts と、時間だけを直す回の pipeline.ts が使う）。
 * 1. 区間の和（案 3、玲央の決定 2026-12-17）: 5,000m 以上の山と技術の要る山は、エベレストと同じく、ふつうのルートの
 *    区間ごとの時間（出どころの最短〜最長）を足し、その真ん中。review.json の walkSections（出どころの URL つき）
 * 2. 式（DIN 33466 ＋高さの補正）＋ 道の終わりから山頂までの残り（案 1）: ルートが山頂の手前で止まる山は、
 *    ルートの一番高い所から山頂までを同じ式で足す（walk-time.ts の walkMinutesToSummit）
 * 同梱の 6 座は調べた時間のまま（アプリのデータを写す。ここは通らない）
 */
import { readFileSync } from 'node:fs';

import { walkMinutesToSummit } from './walk-time';

export type WalkSections = {
  q: string;
  name: string;
  /** ふつうのルートの名前と、区間の始まり（ベースキャンプ・登山口など） */
  route: string;
  start: { name: string; elevationM: number };
  sections: { from: string; to: string; minHours: number; maxHours: number }[];
  sources: string[];
  detail?: string;
};

export const readWalkSections = (): WalkSections[] =>
  (JSON.parse(readFileSync('scripts/catalog/review.json', 'utf8')) as { walkSections?: WalkSections[] }).walkSections ??
  [];

/** 区間の和の真ん中（分） */
export function sectionsMinutes(s: WalkSections): number {
  const min = s.sections.reduce((a, x) => a + x.minHours, 0);
  const max = s.sections.reduce((a, x) => a + x.maxHours, 0);
  return Math.round(((min + max) / 2) * 60);
}

/** route.json に書く時間の内わけ（時間だけを直す回が、式の時間をもう一度足さないよう残す） */
export type WalkParts = { base: number | null; toSummit: number; sections: number | null };

/**
 * 歩く時間（分）と内わけ。base: ルートに沿った式の時間、topM: ルートの一番高い所の標高、summitM: 山頂の標高
 */
export function routeWalk(
  q: string,
  base: number | null,
  topM: number,
  summitM: number,
  endsAtSummit: boolean,
  walkSections: WalkSections[],
): { walkMinutes: number | null; walk: WalkParts } {
  const s = walkSections.find((x) => x.q === q);
  const toSummit = endsAtSummit ? 0 : walkMinutesToSummit(topM, summitM);
  const sections = s ? sectionsMinutes(s) : null;
  const walkMinutes = sections ?? (base === null ? null : base + toSummit);
  return { walkMinutes, walk: { base, toSummit, sections } };
}
