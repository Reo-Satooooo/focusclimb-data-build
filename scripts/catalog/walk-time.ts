/**
 * 上りの歩行時間を式で出す（docs/design/scale-300、玲央の決定）: DIN 33466 ＋ 高い所の補正。
 * DIN 33466: 区間ごとに、水平の時間（4 km/時）と高さの時間（登り 300 m/時・下り 500 m/時）の大きい方 ＋ 小さい方の半分。
 * 高い所の補正: 区間の標高が 3,000m より上なら、1,000m ごとに 20% 遅くする（空気が薄い）。
 * 今の 6 座の調べた時間との平均のずれは 15%（docs/design/scale-300/README.md）。調べた時間がある山はそれで上書きする
 */
export const ALTITUDE_BASE_M = 3000;
export const ALTITUDE_SLOWDOWN_PER_1000M = 0.2;

/** 道のりに沿った [累積距離 m, 標高 m] の並び → 上りの歩行時間（分） */
export function walkMinutesDin(profile: [number, number][]): number {
  let hours = 0;
  for (let i = 1; i < profile.length; i++) {
    const km = (profile[i][0] - profile[i - 1][0]) / 1000;
    const dh = profile[i][1] - profile[i - 1][1];
    const horizontal = km / 4;
    const vertical = dh > 0 ? dh / 300 : -dh / 500;
    const seg = Math.max(horizontal, vertical) + Math.min(horizontal, vertical) / 2;
    const alt = (profile[i][1] + profile[i - 1][1]) / 2;
    hours += seg * (1 + (ALTITUDE_SLOWDOWN_PER_1000M * Math.max(0, alt - ALTITUDE_BASE_M)) / 1000);
  }
  return Math.round(hours * 60);
}

/**
 * 道の終わりから山頂まで（道の無い所）の坂の見込み（案 1、玲央の決定 2026-12-17。docs/design/walk-time-review）: 25%。
 * エベレストのルートに当てると、区間の和（1,530 分）とそろう
 */
export const OFF_TRAIL_SLOPE = 0.25;

/** fromM（道の一番高い所）→ toM（山頂）の、残りの上りの歩行時間（分）。DIN の式と同じ高さの補正。50m ごとに足す */
export function walkMinutesToSummit(fromM: number, toM: number): number {
  let hours = 0;
  for (let e = fromM; e < toM; e += 50) {
    const dh = Math.min(50, toM - e);
    const vertical = dh / 300;
    const horizontal = dh / OFF_TRAIL_SLOPE / 1000 / 4;
    const seg = Math.max(horizontal, vertical) + Math.min(horizontal, vertical) / 2;
    hours += seg * (1 + (ALTITUDE_SLOWDOWN_PER_1000M * Math.max(0, e + dh / 2 - ALTITUDE_BASE_M)) / 1000);
  }
  return Math.round(hours * 60);
}
