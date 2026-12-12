/// <reference types="node" />
/**
 * 山・区切りの各言語の名前（Wikidata のラベル。ADR-0004）。取得は scripts/fetch-wikidata.ts、前処理が読む。
 */
import { existsSync, readFileSync } from 'node:fs';

import { type AppLanguage, LATIN_LANGUAGES } from '../src/i18n/languages';
import { RAW } from './mountains';

export const WIKIDATA_FILE = `${RAW}/wikidata/labels.json`;
export const ELEVATION_FILE = `${RAW}/wikidata/elevations.json`;

/** アプリの言語 → Wikidata の言語コード（前から順に探す）。繁体字は zh-hant・台湾・香港、ポルトガル語はブラジル・ポルトガル */
export const WIKIDATA_LANGUAGES: Record<AppLanguage, string[]> = {
  en: ['en'],
  ja: ['ja'],
  zhHant: ['zh-hant', 'zh-tw', 'zh-hk'],
  ko: ['ko'],
  es: ['es'],
  fr: ['fr'],
  de: ['de'],
  ptBR: ['pt-br', 'pt'],
  it: ['it'],
};

type Labels = Record<string, Record<string, { value: string }>>;

export function loadLabels(): Labels {
  if (!existsSync(WIKIDATA_FILE)) throw new Error(`${WIKIDATA_FILE} がない（npx tsx scripts/fetch-wikidata.ts）`);
  return JSON.parse(readFileSync(WIKIDATA_FILE, 'utf8'));
}

/** Wikidata の ID → 各言語の名前（ラベルの無い言語は入れない。表示は英語にフォールバックする） */
export function namesOf(labels: Labels, qid: string): Partial<Record<AppLanguage, string>> {
  const l = labels[qid];
  if (!l) throw new Error(`${qid} のラベルが ${WIKIDATA_FILE} にない（npx tsx scripts/fetch-wikidata.ts）`);
  const out: Partial<Record<AppLanguage, string>> = {};
  for (const [lang, codes] of Object.entries(WIKIDATA_LANGUAGES) as [AppLanguage, string[]][]) {
    const hit = codes.map((c) => l[c]?.value).find(Boolean);
    if (hit) out[lang] = hit;
  }
  return out;
}

type Claim = { rank: string; mainsnak: { datavalue?: { value: { amount: string; unit: string } } } };

/**
 * 山頂の標高（Wikidata の P2044）。優先（preferred）の値、無ければ非推奨でない値が 1 つだけのとき、その値。単位は m だけ
 */
export function summitElevationOf(qid: string): number {
  if (!existsSync(ELEVATION_FILE)) throw new Error(`${ELEVATION_FILE} がない（npx tsx scripts/fetch-wikidata.ts）`);
  const claims = (JSON.parse(readFileSync(ELEVATION_FILE, 'utf8')) as Record<string, Claim[]>)[qid] ?? [];
  const meters = claims.filter((c) => c.mainsnak.datavalue?.value.unit.endsWith('/Q11573') && c.rank !== 'deprecated');
  const preferred = meters.filter((c) => c.rank === 'preferred');
  const pick = preferred.length === 1 ? preferred[0] : meters.length === 1 ? meters[0] : null;
  if (!pick) throw new Error(`${qid} の標高（P2044）が 1 つに決まらない`);
  return Number(pick.mainsnak.datavalue!.value.amount);
}

type Names = Partial<Record<AppLanguage, string>>;

/**
 * Wikidata のラベルを表示の形にそろえる: 区別のための末尾のかっこ書きを外し（Grand Couloir (Mont Blanc) → Grand Couloir）、
 * ラテン文字の言語は先頭を大文字にする（Wikidata は mont Fuji のように小文字で始める言語がある）
 */
export function tidy(names: Names): Names {
  const out: Names = {};
  for (const [lang, v] of Object.entries(names) as [AppLanguage, string][]) {
    let s = v.replace(/\s*[（(][^()（）]*[)）]$/, '').trim();
    if (LATIN_LANGUAGES.includes(lang)) s = s.charAt(0).toLocaleUpperCase() + s.slice(1);
    out[lang] = s;
  }
  return out;
}
