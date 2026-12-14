/// <reference types="node" />
/**
 * 山の一覧（300 座以上。玲央の決定: candidates.csv の枠 ＋ 日本百名山、8000m 峰を入れる、登山の対象でない山・登頂が禁止の山を外す、
 * Wikidata の誤りを直す）を scripts/catalog/catalog.json に書く。
 * 3 回目（玲央の決定）: 区分（日本百名山・8000m 峰・7 大陸最高峰・国の最高地点）の山はすべて入れる。1 回目に外した山でも、区分に入る山は入れる
 * 入力: docs/design/scale-300/candidates.csv、data-raw/catalog/（fetch-catalog.ts）、scripts/catalog/review.json（外す山・直す所）、
 *       scripts/catalog/lists.json（区分）、scripts/mountains.ts（今の 6 座。調べた歩行時間で上書き）
 * 使い方: npx tsx scripts/catalog/build-catalog.ts
 */
import { readFileSync, writeFileSync } from 'node:fs';

import type { AppLanguage } from '../../src/i18n/languages';
import { MOUNTAINS } from '../mountains';
import { WIKIDATA_LANGUAGES, tidy } from '../wikidata-labels';
import { CANDIDATES_CSV, CATALOG_JSON, LISTS_CSV, RAW_CATALOG, readCsv } from './catalog-files';

/** 区分。round1 は 1 回目の一覧（candidates.csv ＋ 日本百名山 ＋ 今の 6 座から外した山を除く） */
export const LIST_KEYS = ['hyakumeizan', 'eightThousander', 'sevenSummits', 'countryHighpoint', 'round1'] as const;
export type ListKey = (typeof LIST_KEYS)[number];
export type Access = { kind: 'forbidden' | 'restricted' | 'conflict' | 'disputed'; detail: string };

export type CountryHighpoint = {
  countryQ: string;
  country: string;
  region: string;
  /** Wikidata の Q。Wikidata に最高地点が無い国は FC-<国> */
  q: string;
  name: string;
  /** Wikidata に無い地点の名前 */
  names?: { en: string; ja?: string };
  /** Wikidata の座標・標高が無い・合わないときの値 */
  coord?: { lat: number; lon: number };
  elevationM?: number;
  /** 最高地点が低い・平ら・建物や道路のそば（玲央の決定ですべて入れる） */
  lowPoint?: string;
  /** Wikidata の最高地点と違う山・位置にした理由 */
  choice?: string;
  /** 登山の禁止・紛争・係争の印。ルートを作る判断には使わない（玲央の決定） */
  access?: Access;
  /** スタート（最低地点でなく主な出発地。玲央の決定。決め方の順は Claude の案: 1 登山口・よく使われる出発地 → 2 同じ島・地域のいちばん近い町や村の中心 → 3 最高地点が建物・道路の上なら首都の中心や主な広場） */
  start?: Start;
};
export type Start = {
  rule: 1 | 2 | 3;
  name: string;
  nameJa: string;
  lat: number;
  lon: number;
  elevationM: number;
  /** 見込み（直線の 1.3 倍の道のりと DIN の式） */
  walkKm: number;
  walkMinutes: number;
  detail: string;
  /** 道なしの線（review.json の direct）の通過点。出発点から順に（玲央の決定: ローガン山はキング・トレンチの通過点） */
  via?: { lat: number; lon: number; name?: string; source: string }[];
};
export type Lists = {
  eightThousanders: string[];
  sevenSummits: { continent: string; q: string; region?: string; country?: string }[];
  countryHighpoints: CountryHighpoint[];
};

export type CatalogMountain = {
  q: string;
  names: Partial<Record<AppLanguage, string>> & { en: string };
  elevationM: number;
  /** 標高の出どころ: Wikidata の優先の値・ただ 1 つの値・直した値（review.json）・今の 6 座の値 */
  elevationSource: 'preferred' | 'single' | 'fixed' | 'existing' | 'max';
  coord: { lat: number; lon: number };
  /** 山域のとき、登山の目標にした峰（review.json の representative） */
  peak?: { q: string; name: string };
  region: string;
  countries: string[];
  /** 日本百名山に入っているか（一覧を作るためだけに使う。アプリに言葉を出すかは別に決める） */
  hyakumeizan: boolean;
  /** 入っている区分（重なりは 1 つの山にまとめ、区分を並べる） */
  lists: ListKey[];
  /** 最高地点である国（英語名） */
  highpointOf?: string[];
  /** 登山の禁止・立ち入りの制限・紛争・国境係争（lists.json）。ルートを作る判断には使わない */
  access?: Access;
  /** 低い国のスタートの案（lists.json） */
  start?: Start;
  /** 今の 6 座（scripts/mountains.ts）。ルートは手で作ったもの */
  existing?: string;
  walkMinutesOverride?: number;
  notes?: string[];
};

type Review = {
  exclude: { q: string; name: string; reason: string; detail: string }[];
  fixElevation: { q: string; elevationM: number; detail: string }[];
  representative: { q: string; peakQ: string; peakName: string; elevationM: number; lat: number; lon: number }[];
  notes: { q: string; detail: string }[];
};

const q = (uri: string) => uri.split('/').pop()!;

function main() {
  const review = JSON.parse(readFileSync('scripts/catalog/review.json', 'utf8')) as Review;
  const lists = JSON.parse(readFileSync('scripts/catalog/lists.json', 'utf8')) as Lists;
  const highpoints = lists.countryHighpoints;
  const listed = new Set([
    ...lists.eightThousanders,
    ...lists.sevenSummits.map((s) => s.q),
    ...highpoints.map((h) => h.q),
  ]);
  const excludedRound1 = new Set(review.exclude.map((e) => e.q));
  // 区分に入る山は、1 回目に外した山（登頂が禁止など）でも入れる
  const excluded = new Set([...excludedRound1].filter((id) => !listed.has(id)));
  const cand = readCsv(readFileSync(CANDIDATES_CSV, 'utf8'));
  const hyaku = new Set(readCsv(readFileSync(`${RAW_CATALOG}/hyakumeizan.csv`, 'utf8')).map((r) => q(r.m)));
  const labels: Record<string, Record<string, string>> = {};
  for (const r of readCsv(readFileSync(`${RAW_CATALOG}/labels.csv`, 'utf8'))) (labels[q(r.m)] ??= {})[r.lang] = r.label;
  const facts = readCsv(readFileSync(`${RAW_CATALOG}/facts.csv`, 'utf8'));

  const existingByQ = new Map(MOUNTAINS.map((m) => [m.wikidata, m]));
  const round1 = new Set(
    [...cand.map((r) => r.wikidata), ...hyaku, ...existingByQ.keys()].filter((id) => !excludedRound1.has(id)),
  );
  const ids = [...new Set([...cand.map((r) => r.wikidata), ...hyaku, ...existingByQ.keys(), ...listed])].filter(
    (id) => !excluded.has(id),
  );

  const out: CatalogMountain[] = [];
  for (const id of ids) {
    const c = cand.find((r) => r.wikidata === id);
    const ex = existingByQ.get(id);
    const rows = facts.filter((r) => q(r.m) === id);
    // 標高: 直した値 → 今の 6 座 → 優先の値 → m の値がただ 1 つ（または 1m 以内でそろう） → いちばん高い値（確かめが要る）
    const meters = rows
      .filter((r) => r.elev && !r.rank.includes('Deprecated'))
      .map((r) => ({
        v: q(r.unit) === 'Q3710' ? Number(r.elev) * 0.3048 : Number(r.elev),
        unit: q(r.unit),
        pref: r.rank.includes('Preferred'),
      }))
      .filter((x) => x.unit === 'Q11573' || x.unit === 'Q3710');
    const hp = highpoints.filter((h) => h.q === id);
    const hpFix = hp.find((h) => h.elevationM != null || h.coord);
    const fix = review.fixElevation.find((f) => f.q === id);
    const rep = review.representative.find((r) => r.q === id);
    let elevationM: number;
    let elevationSource: CatalogMountain['elevationSource'];
    const uniq = [...new Set(meters.map((x) => Math.round(x.v)))];
    if (rep) [elevationM, elevationSource] = [rep.elevationM, 'fixed'];
    else if (hpFix?.elevationM != null) [elevationM, elevationSource] = [hpFix.elevationM, 'fixed'];
    else if (fix) [elevationM, elevationSource] = [fix.elevationM, 'fixed'];
    else if (ex) [elevationM, elevationSource] = [ex.summitElevationOverride?.value ?? ex.summitElevation, 'existing'];
    else if (meters.some((x) => x.pref)) [elevationM, elevationSource] = [meters.find((x) => x.pref)!.v, 'preferred'];
    else if (uniq.length && Math.max(...uniq) - Math.min(...uniq) <= 1)
      [elevationM, elevationSource] = [meters[0].v, 'single'];
    else if (uniq.length) [elevationM, elevationSource] = [Math.max(...uniq), 'max'];
    else continue; // 標高の無い山は入れない（review.json で直す）

    const coordRow = rows.find((r) => /POINT/.test(r.coord));
    const m = coordRow && /POINT\(([-\d.]+) ([-\d.]+)\)/.exec(coordRow.coord);
    const coord = rep
      ? { lat: rep.lat, lon: rep.lon }
      : (hpFix?.coord ?? (m ? { lon: Number(m[1]), lat: Number(m[2]) } : null));
    if (!coord) continue;

    // 名前（9 言語。Wikidata のラベル。英語が無ければ今の 6 座の英語名か Q の番号）
    const l = labels[id] ?? {};
    const raw: Partial<Record<AppLanguage, string>> = {};
    for (const [lang, codes] of Object.entries(WIKIDATA_LANGUAGES) as [AppLanguage, string[]][]) {
      const hit = codes.map((code) => l[code]).find(Boolean);
      if (hit) raw[lang] = hit;
    }
    const names = tidy({ ...hp.find((h) => h.names)?.names, ...raw });
    const seven = lists.sevenSummits.find((s) => s.q === id);
    // 地域・国: 候補の表 → 国の最高地点・7 大陸最高峰（lists.json） → 日本百名山
    const region = c?.region ?? hp[0]?.region ?? seven?.region ?? (hyaku.has(id) ? 'Japan' : 'Unknown');
    const countryOf = c?.countries ?? (hp.length ? hp.map((h) => h.country).join('/') : (seven?.country ?? 'Japan'));
    const countries = rows.length || hp.length ? [...new Set(countryOf.split('/'))] : [];
    const inLists = LIST_KEYS.filter((k) =>
      k === 'hyakumeizan'
        ? hyaku.has(id)
        : k === 'eightThousander'
          ? lists.eightThousanders.includes(id)
          : k === 'sevenSummits'
            ? Boolean(seven)
            : k === 'countryHighpoint'
              ? hp.length > 0
              : round1.has(id),
    );
    const access = hp.find((h) => h.access)?.access;
    const start = hp.find((h) => h.start)?.start;
    out.push({
      q: id,
      names: { ...names, en: names.en ?? ex?.nameEn ?? id },
      elevationM: Math.round(elevationM * 10) / 10,
      elevationSource,
      coord,
      ...(rep ? { peak: { q: rep.peakQ, name: rep.peakName } } : {}),
      region,
      countries,
      hyakumeizan: hyaku.has(id),
      lists: inLists,
      ...(hp.length ? { highpointOf: hp.map((h) => h.country) } : {}),
      ...(access ? { access } : {}),
      ...(start ? { start } : {}),
      ...(ex ? { existing: ex.id, walkMinutesOverride: ex.walkMinutes } : {}),
      ...(review.notes.some((n) => n.q === id)
        ? { notes: review.notes.filter((n) => n.q === id).map((n) => n.detail) }
        : {}),
    });
  }
  out.sort((a, b) => a.region.localeCompare(b.region) || b.elevationM - a.elevationM);
  writeFileSync(CATALOG_JSON, JSON.stringify(out, null, 1) + '\n');
  // 玲央が見る一覧（区分ごとに、どの山がどの区分に入るか）
  const cell = (v: unknown) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v ?? ''));
  writeFileSync(
    LISTS_CSV,
    [
      [
        'wikidata',
        'name_en',
        'name_ja',
        'elevation_m',
        'region',
        'countries',
        ...LIST_KEYS,
        'highpoint_of',
        'access',
        'access_detail',
      ],
      ...out.map((m) => [
        m.q,
        m.names.en,
        m.names.ja ?? '',
        m.elevationM,
        m.region,
        m.countries.join('/'),
        ...LIST_KEYS.map((k) => (m.lists.includes(k) ? 'x' : '')),
        (m.highpointOf ?? []).join('/'),
        m.access?.kind ?? '',
        m.access?.detail ?? '',
      ]),
    ]
      .map((r) => r.map(cell).join(','))
      .join('\n') + '\n',
  );
  const byRegion = out.reduce<Record<string, number>>(
    (acc, m) => ({ ...acc, [m.region]: (acc[m.region] ?? 0) + 1 }),
    {},
  );
  console.log(`一覧 ${out.length} 座（外した ${excluded.size}）`, byRegion);
  console.log(`区分: ${LIST_KEYS.map((k) => `${k} ${out.filter((m) => m.lists.includes(k)).length}`).join('・')}`);
  const missing = [...listed, ...hyaku].filter((id) => !excluded.has(id) && !out.some((m) => m.q === id));
  if (missing.length) console.log(`区分にあるのに一覧に入らなかった山（標高か座標が無い）: ${missing.join(', ')}`);
  console.log(
    `標高: ${['preferred', 'single', 'fixed', 'existing', 'max'].map((s) => `${s} ${out.filter((m) => m.elevationSource === s).length}`).join('・')}`,
  );
}

if (require.main === module) main();
