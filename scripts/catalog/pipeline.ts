/// <reference types="node" />
/**
 * 山のデータ（ルート・地形・衛星写真）を GitHub Actions（.github/workflows/mountain-data.yml）で作る（玲央の決定: データ作りはクラウド。ADR-0008）。
 * 依頼: data-build/request.json（どの山を・R2 に送るか・何分まで）
 * 流れ: 山ごとに、まわりの OSM を Overpass の公開サーバーから 1 座ずつ取り（玲央の決定 C。大きな地域のファイルは落とさない）、
 *       その山のルート（auto-route.ts）→ 地形とルートの JSON（build-r2.ts）→ 衛星写真（fetch-satellite.ts）
 * 続きから: 作り終えた山は data-raw/pipeline/state.json に残す（Actions の cache で次の回へ渡す）。何分までかを過ぎたら止まる
 * 出力: data-raw/r2/mountains/v<版>/<Q>/（R2 に置く形）・index.json（r2-manifest.ts）・data-raw/pipeline/（記録）
 * 使い方: npx tsx scripts/catalog/pipeline.ts（依頼のファイルを読む）
 * 通信に個人の情報を入れない。
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';

import { makeSatellite, type SatelliteOptions } from '../fetch-satellite';
import { readWideRoutes, routeMountain } from './auto-route';
import type { CatalogMountain } from './build-catalog';
import { copyBundled } from './bundled-r2';
import { R2_DIR, R2_VERSION, buildR2Mountain, r2MountainDir } from './build-r2';
import { CATALOG_JSON } from './catalog-files';
import { OVERPASS_GAP_MS, fetchArea } from './fetch-osm-areas';
import { OSM_GEOFABRIK, radiusReader } from './fetch-osm-geofabrik';
import { SATELLITE_META_DIR, writeManifest } from './r2-manifest';
import { readWalkSections, routeWalk, type WalkParts } from './walk-override';

export const REQUEST_JSON = 'data-build/request.json';
export const PIPELINE_DIR = 'data-raw/pipeline';
export const STATE_JSON = `${PIPELINE_DIR}/state.json`;

export type Request = {
  /** 作る山（Wikidata の Q）。"all" は一覧の山すべて（同梱の 6 座を除く） */
  mountains: 'all' | string[];
  /**
   * 同梱の 6 座も入れる。R2 に送る回（upload）は、アプリの手作りのデータをそのまま写して送る（玲央の決定 A、bundled-r2.ts）。
   * 送らない回は、試しで自動のルートを作る（手で作ったルートと比べるため）
   */
  includeBundled: boolean;
  /** 作り終えたら R2 に送る（玲央の「進めて」の後だけ true にする） */
  upload: boolean;
  /** この分を過ぎたら次の山に進まずに止まる（Actions の 1 回は 6 時間まで） */
  maxMinutes: number;
  /** 作り終えた山でも作り直す山（Wikidata の Q。直したあとに出力を作り直すとき） */
  redo?: string[];
  /**
   * 作り終えた山の歩く時間だけを、今の決まり（walk-override.ts）で直す。ルート・地形・衛星写真は作り直さない
   * （玲央の決定 2026-12-17: 道の終わりから山頂までの残りを足す・区間の和で上書き）
   */
  retime?: boolean;
};

type MountainState = {
  status: 'done' | 'failed';
  /** 失敗した段（route・terrain）。衛星写真が作れないときは done のまま satellite: false（アプリは地形の模様） */
  step?: string;
  reason?: string;
  satellite?: boolean;
  regions: string[];
  seconds: { osm: number; route: number; terrain: number; satellite: number };
  bytes?: number;
  at: string;
};
type State = {
  mountains: Record<string, MountainState>;
  regions: Record<string, { seconds: number; mountains: number; at: string }>;
  runs: { at: string; minutes: number; done: number; regions: number }[];
};

/**
 * ★ 衛星写真を探す時期: 北半球は 6〜10 月、南半球は 11〜3 月、熱帯（南北 23.5 度の中）は 1 年中（雲の少ない日を点数で選ぶ）。
 * 雪の重み: 日本の山は 3（同梱の山と同じ）、4000m 以上は 0.1（雪が当たり前）、ほかは 1。年は出典の表示（2024–2025）に合わせる
 */
export function satelliteOptions(m: CatalogMountain): SatelliteOptions {
  const lat = m.coord.lat;
  const months =
    Math.abs(lat) < 23.5 ? [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] : lat > 0 ? [6, 7, 8, 9, 10] : [11, 12, 1, 2, 3];
  const snowWeight = m.region === 'Japan' ? 3 : m.elevationM >= 4000 ? 0.1 : 1;
  return { months, years: [2024, 2025], snowWeight };
}

/**
 * R2 に送る回は、作り終えた山をその都度 R2 に送り、記録（data-raw/pipeline）も R2 の pipeline/ に置く。
 * 回が途中で止められても（2 回あった。そのときは cache が残らない）、次の回は R2 から続ける。
 * 鍵は Actions の Secrets から環境変数で受け取る（R2 に送る回だけ）。一覧（index.json）はワークフローの最後の段で送る
 */
function r2Sync() {
  const { R2_ACCOUNT_ID, R2_BUCKET } = process.env;
  if (!R2_ACCOUNT_ID || !R2_BUCKET) throw new Error('R2 に送る回なのに R2 の Secrets が無い');
  const aws = (args: string[]) =>
    execFileSync(
      'aws',
      [...args, '--endpoint-url', `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`, '--only-show-errors'],
      {
        stdio: 'inherit',
      },
    );
  const mountains = `${R2_DIR}/mountains/v${R2_VERSION}`;
  return {
    /** 前の回までに R2 に送った山と記録を受け取る */
    pull() {
      aws(['s3', 'sync', `s3://${R2_BUCKET}/mountains/v${R2_VERSION}`, mountains, '--exclude', 'index.json']);
      aws(['s3', 'sync', `s3://${R2_BUCKET}/pipeline`, PIPELINE_DIR]);
    },
    /** 手元にある山をまとめて送る（cache から受け取って、まだ送っていない山） */
    pushAll() {
      aws([
        's3',
        'sync',
        mountains,
        `s3://${R2_BUCKET}/mountains/v${R2_VERSION}`,
        '--exclude',
        'index.json',
        '--cache-control',
        'public, max-age=86400',
      ]);
    },
    /** 作り終えた 1 座と記録を送る */
    push(q: string) {
      if (existsSync(r2MountainDir(q)))
        aws([
          's3',
          'sync',
          r2MountainDir(q),
          `s3://${R2_BUCKET}/mountains/v${R2_VERSION}/${q}`,
          '--cache-control',
          'public, max-age=86400',
        ]);
      aws(['s3', 'sync', PIPELINE_DIR, `s3://${R2_BUCKET}/pipeline`, '--cache-control', 'no-store']);
    },
  };
}

/**
 * 自動で作る山（"all" は同梱の 6 座を除く。同梱の山は includeBundled の試しの回だけ。
 * R2 に送る回の同梱の山は、作らずにアプリのデータを写す）
 */
export const targetsOf = (req: Request, catalog: CatalogMountain[]) =>
  catalog.filter(
    (m) =>
      (req.mountains === 'all' ? !m.existing : req.mountains.includes(m.q)) &&
      (!m.existing || (req.includeBundled && !req.upload)),
  );

export const readJson = <T>(file: string, fallback: T): T =>
  existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as T) : fallback;
const seconds = (t0: number) => Math.round((Date.now() - t0) / 100) / 10;

/**
 * 作り終えた 1 座の route.json の歩く時間だけを直す。式の時間は前に書いた内わけ（walk.base）、無ければ今の walkMinutes を使う
 * （何回直しても残りを 2 回足さない）。直したら true
 */
export function retimeMountain(m: CatalogMountain, sections = readWalkSections()): boolean {
  const file = `${r2MountainDir(m.q)}/route.json`;
  if (m.existing || !existsSync(file)) return false;
  const route = JSON.parse(readFileSync(file, 'utf8')) as {
    endsAtSummit: boolean;
    walkMinutes: number | null;
    walk?: WalkParts;
    points: number[][];
  };
  const base = route.walk ? route.walk.base : route.walkMinutes;
  const topM = Math.max(...route.points.map((p) => p[2]));
  const timed = routeWalk(m.q, base, topM, m.elevationM, route.endsAtSummit, sections);
  if (timed.walkMinutes === route.walkMinutes && JSON.stringify(timed.walk) === JSON.stringify(route.walk))
    return false;
  // 並びを保つ（walkMinutes の次に walk）
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(route)) {
    if (k === 'walk') continue;
    out[k] = k === 'walkMinutes' ? timed.walkMinutes : v;
    if (k === 'walkMinutes') out.walk = timed.walk;
  }
  writeFileSync(file, JSON.stringify(out));
  return true;
}

async function processMountain(m: CatalogMountain, regions: string[], osmSeconds: number): Promise<MountainState> {
  const s: MountainState = {
    status: 'done',
    regions,
    seconds: { osm: osmSeconds, route: 0, terrain: 0, satellite: 0 },
    at: new Date().toISOString(),
  };
  let t = Date.now();
  try {
    const { route } = await routeMountain(m, `${OSM_GEOFABRIK}/${m.q}.json`, readWideRoutes());
    s.seconds.route = seconds(t);
    if (route.status === 'failed') return { ...s, status: 'failed', step: 'route', reason: route.reason };
    t = Date.now();
    // 作る山の古い出力は消してから作る。R2 から受け取った古い route.json があると buildR2Mountain が作らずに済ませる
    // （redo で消しても次の回が R2 から古いものを受け取り、round11 の 35 座が地形・ルートとも古いままだった）
    rmSync(r2MountainDir(m.q), { recursive: true, force: true });
    const res = await buildR2Mountain(m, m.walkMinutesOverride ?? null);
    s.seconds.terrain = seconds(t);
    // ルートの線が作れていない（2 点より少ない）のはルートの段の失敗（ヴィリンギリ島が地形の段の失敗と記録されていた）
    if (res === 'no-route')
      return { ...s, status: 'failed', step: 'route', reason: `ルートの線が 2 点より少ない（${route.lengthM ?? 0}m）` };
    if (res !== 'built' && res !== 'skip') return { ...s, status: 'failed', step: 'terrain', reason: res };
  } catch (e) {
    return { ...s, status: 'failed', step: s.seconds.route ? 'terrain' : 'route', reason: (e as Error).message };
  }
  const dir = r2MountainDir(m.q);
  t = Date.now();
  try {
    const { bbox } = JSON.parse(readFileSync(`${dir}/terrain.json`, 'utf8')) as {
      bbox: { west: number; east: number; south: number; north: number };
    };
    const meta = await makeSatellite(m.q, bbox, `${dir}/satellite.jpg`, satelliteOptions(m));
    mkdirSync(SATELLITE_META_DIR, { recursive: true });
    writeFileSync(`${SATELLITE_META_DIR}/${m.q}.json`, JSON.stringify(meta));
    s.satellite = true;
  } catch (e) {
    s.satellite = false;
    s.reason = `衛星写真: ${(e as Error).message}`;
  }
  s.seconds.satellite = seconds(t);
  s.bytes = ['terrain.json', 'route.json', 'satellite.jpg']
    .map((f) => `${dir}/${f}`)
    .filter((f) => existsSync(f))
    .reduce((a, f) => a + statSync(f).size, 0);
  return s;
}

function summary(state: State, targets: CatalogMountain[], minutes: number) {
  const ms = targets.map((m) => ({ m, s: state.mountains[m.q] }));
  const done = ms.filter((x) => x.s);
  const sum = (f: (s: MountainState) => number) => done.reduce((a, x) => a + f(x.s!), 0);
  const per = done.length
    ? sum((s) => s.seconds.route + s.seconds.terrain + s.seconds.satellite) / done.length / 60
    : 0;
  const regionMin = Object.values(state.regions).reduce((a, r) => a + r.seconds, 0) / 60;
  const lines = [
    `## 山のデータ作り`,
    ``,
    `この回 ${minutes.toFixed(1)} 分。対象 ${targets.length} 座のうち 作り終えた ${done.filter((x) => x.s!.status === 'done').length}・失敗 ${done.filter((x) => x.s!.status === 'failed').length}・残り ${targets.length - done.length}`,
    `地域の落とし・切り出し 計 ${regionMin.toFixed(1)} 分（${Object.keys(state.regions).length} 地域）。1 座あたり（ルート＋地形＋衛星写真）平均 ${per.toFixed(1)} 分`,
    ``,
    `| 山 | 結果 | 地域 | ルート 秒 | 地形 秒 | 衛星写真 秒 | 大きさ KB | メモ |`,
    `| --- | --- | --- | --- | --- | --- | --- | --- |`,
    ...done.map(
      ({ m, s }) =>
        `| ${m.names.ja ?? m.names.en}（${m.q}） | ${s!.status}${s!.step ? `（${s!.step}）` : ''}${s!.satellite === false ? '・衛星写真なし' : ''} | ${s!.regions.join('+')} | ${s!.seconds.route} | ${s!.seconds.terrain} | ${s!.seconds.satellite} | ${s!.bytes ? Math.round(s!.bytes / 1024) : ''} | ${(s!.reason ?? '').replace(/\|/g, '/')} |`,
    ),
    ``,
    `| 地域 | 秒 | 山 |`,
    `| --- | --- | --- |`,
    ...Object.entries(state.regions).map(([id, r]) => `| ${id} | ${r.seconds} | ${r.mountains} |`),
  ];
  writeFileSync(`${PIPELINE_DIR}/summary.md`, lines.join('\n') + '\n');
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n');
}

async function main() {
  const t0 = Date.now();
  const req = JSON.parse(readFileSync(REQUEST_JSON, 'utf8')) as Request;
  const catalog = JSON.parse(readFileSync(CATALOG_JSON, 'utf8')) as CatalogMountain[];
  const targets = targetsOf(req, catalog);
  mkdirSync(PIPELINE_DIR, { recursive: true });
  const r2 = req.upload ? r2Sync() : null;
  // cache より R2 の方が進んでいたら（前の回が止められて cache が残らなかったとき）、R2 の記録から続ける
  const cached = readJson<State>(STATE_JSON, { mountains: {}, regions: {}, runs: [] });
  if (r2) {
    r2.pull();
    const pulled = readJson<State>(STATE_JSON, cached);
    if (Object.keys(cached.mountains).length > Object.keys(pulled.mountains).length)
      writeFileSync(STATE_JSON, JSON.stringify(cached, null, 1));
  }
  const state = readJson<State>(STATE_JSON, { mountains: {}, regions: {}, runs: [] });
  const save = () => writeFileSync(STATE_JSON, JSON.stringify(state, null, 1));
  // 同梱の 6 座はアプリの手作りのルートを使う（玲央の決定）。試しで作ったものが続きに残っていたら消す。
  // R2 に送る回は includeBundled を true にする（false だと写した 6 座も消え、一覧から落ちる。verify-pipeline が確かめる）
  if (!req.includeBundled)
    for (const m of catalog.filter((x) => x.existing)) {
      rmSync(r2MountainDir(m.q), { recursive: true, force: true });
      delete state.mountains[m.q];
    }
  // 作り直す山は、OSM も取り直す（道の無い山は取る範囲・道の種類を変えた）
  for (const q of req.redo ?? []) {
    rmSync(r2MountainDir(q), { recursive: true, force: true });
    rmSync(`${OSM_GEOFABRIK}/${q}.json`, { force: true });
    delete state.mountains[q];
  }
  // 同梱の 6 座を R2 に送る回は、アプリの手作りのデータをそのまま写す（玲央の決定 A。自動では作らない・記録 state には入れない）
  if (req.includeBundled && req.upload)
    for (const m of catalog.filter((x) => x.existing)) {
      delete state.mountains[m.q];
      console.log(`${m.q} ${m.names.en}: 同梱のデータを写した（${copyBundled(m).join('・')}）`);
    }
  if (r2) {
    // 作り終えたと記録してあるのに出力が手元にも R2 にも無い山は、作り直す（試しで作って cache にだけあった山の記録が R2 に入った）
    for (const [q, st] of Object.entries(state.mountains))
      if (st.status === 'done' && !existsSync(`${r2MountainDir(q)}/route.json`)) delete state.mountains[q];
    r2.pushAll();
    save();
  }
  // 取れなかった・地形の取得に失敗した山は、回ごとに取り直す（公開サーバーの混み・一時的な失敗）。ルートが無い山は取り直さない
  if (req.retime) {
    const sections = readWalkSections();
    const changed = catalog.filter((m) => !(req.redo ?? []).includes(m.q) && retimeMountain(m, sections));
    console.log(`歩く時間を直した: ${changed.length} 座（${changed.map((m) => m.q).join(' ')}）`);
    r2?.pushAll();
  }
  for (const [q, st] of Object.entries(state.mountains))
    if (st.status === 'failed' && (st.step === 'osm' || st.step === 'terrain')) delete state.mountains[q];
  const todo = targets.filter((m) => !state.mountains[m.q]);
  console.log(`対象 ${targets.length} 座（作り終えた ${targets.length - todo.length}・残り ${todo.length}）`);

  const deadline = t0 + req.maxMinutes * 60_000;
  const over = () => {
    if (Date.now() <= deadline) return false;
    console.log(`${req.maxMinutes} 分を過ぎたので止まる（続きは次の回）`);
    return true;
  };
  const make = async (m: CatalogMountain, rs: string[], osmSeconds: number) => {
    const s = await processMountain(m, rs, Math.round(osmSeconds * 10) / 10);
    state.mountains[m.q] = s;
    console.log(
      `${m.q} ${m.names.en}: ${s.status}${s.step ? `（${s.step}: ${s.reason}）` : ''}${s.satellite === false ? `（${s.reason}）` : ''}`,
    );
    save();
    r2?.push(m.q);
  };

  // 山ごとに Overpass から取る（同時に 1 つ。取ったら間をあける）。前の回で取れている山（osm-geofabrik/<Q>.json）は取り直さない
  const radiusOf = radiusReader();
  const noTrail = new Set(
    readWideRoutes()
      .filter((w) => w.noTrail)
      .map((w) => w.q),
  );
  // 道なしの線の山（direct）は OSM を使わない。取らずに空にする（ローガン山の 50km の取得が失敗し、作り直せなかった）
  const direct = new Set(
    readWideRoutes()
      .filter((w) => w.direct)
      .map((w) => w.q),
  );
  mkdirSync(OSM_GEOFABRIK, { recursive: true });
  for (const m of todo) {
    if (over()) break;
    const file = `${OSM_GEOFABRIK}/${m.q}.json`;
    let source = 'cache';
    const t = Date.now();
    if (direct.has(m.q)) {
      writeFileSync(file, JSON.stringify({ elements: [] }));
      source = 'none';
    } else if (!existsSync(file)) {
      try {
        source = await fetchArea(m.coord.lat, m.coord.lon, radiusOf(m.q), file, noTrail.has(m.q));
      } catch (e) {
        state.mountains[m.q] = {
          status: 'failed',
          step: 'osm',
          reason: (e as Error).message,
          regions: [],
          seconds: { osm: seconds(t), route: 0, terrain: 0, satellite: 0 },
          at: new Date().toISOString(),
        };
        console.log(`${m.q} ${m.names.en}: failed（osm: ${(e as Error).message}）`);
        save();
        r2?.push(m.q);
        continue;
      }
    }
    const osmSeconds = seconds(t);
    await make(m, [source], osmSeconds);
    // 公開サーバーに負担をかけすぎない（取った山のあと、作る時間とは別に間をあける）
    if (source !== 'cache') await new Promise((r) => setTimeout(r, OVERPASS_GAP_MS));
  }
  const minutes = (Date.now() - t0) / 60_000;
  state.runs.push({
    at: new Date().toISOString(),
    minutes: Math.round(minutes * 10) / 10,
    done: Object.keys(state.mountains).length,
    regions: 0,
  });
  save();
  const manifest = writeManifest();
  console.log(`index.json: ${Object.keys(manifest.mountains).length} 座`);
  summary(state, targets, minutes);
  const left = targets.filter((m) => !state.mountains[m.q]).length;
  // 残りがあれば、次の回を動かすかを Actions に知らせる
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `left=${left}\n`);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
