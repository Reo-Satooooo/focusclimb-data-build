/**
 * OSM のまわりのデータから、登山口〜山頂の 1 本のルートを自動で作る（docs/design/scale-300、玲央の決定）。
 *  1. 山頂: Wikidata の座標の近く（2km 以内）の natural=peak/volcano。無ければ Wikidata の座標
 *  2. ゴール: 山頂から 150m 以内の道の点。無ければ、山頂にいちばん近い道の終わり（山小屋など。goal = 'trailEnd'）
 *  3. 道の網（道・小道・林道・車道）を、道の種類・難しさ（sac_scale）・登山のルートに入っているかで重みを付けて、ゴールからの最短経路を求める
 *  4. 登山口: highway=trailhead → バス停・駅・ロープウェイ → 駐車場 → 山小屋 → 車道と小道の交わる所 の順に探し、
 *     いちばん良い種類の中で、道のりが 1.5〜30km でいちばん重みの少ないもの
 *  5. 確かめが要る印（flags）を付ける
 * 標高（elevAt）を渡すと、道の終わりのゴールは「山頂までの残りの登りと距離」のいちばん少ない点にし、出発点はゴールより低い所から選ぶ。
 * ゴールが山頂の近く（1km 以内・高さの差 150m 未満）なら山頂まで線をのばし、車道の分かれ目からの車道の多いルートは登山道の入口から始める
 * （round11: 谷の道で終わる・下るルートと、山頂の少し手前で切れるルートを直す）
 * 純粋な関数だけ（取得は fetch-osm-areas.ts、実行は auto-route.ts）
 */
export type LatLon = { lat: number; lon: number };

type OsmNode = { type: 'node'; id: number; lat: number; lon: number; tags?: Record<string, string> };
type OsmWay = {
  type: 'way';
  id: number;
  nodes: number[];
  geometry?: (LatLon | null)[];
  tags?: Record<string, string>;
  center?: LatLon;
  bounds?: { minlat: number; minlon: number; maxlat: number; maxlon: number };
};
type OsmRelation = {
  type: 'relation';
  id: number;
  members: { type: string; ref: number; role: string }[];
  tags?: Record<string, string>;
};
export type OsmElement = OsmNode | OsmWay | OsmRelation;

export type StartKind = 'trailhead' | 'transit' | 'parking' | 'hut' | 'roadJunction' | 'networkEnd' | 'fixed';
/** 決めたスタート（低い国の主な出発地。lists.json の start）。道の網のいちばん近い点から始める */
export type FixedStart = LatLon & { name: string };
/** 決めたスタートから道の網までこの距離まで（町の中心が道から少し離れていても使う） */
const FIXED_START_MAX_M = 2000;
export type RouteFlag =
  | 'trailEnd' // 山頂の近くに道が無く、道の終わりをゴールにした
  | 'startNotTrailhead' // 登山口のタグの無い所から始まる
  | 'long' // 30km に近い・長い
  | 'short' // 2km より短い
  | 'alpine' // 難しい道（sac_scale が alpine_hiking 以上・via_ferrata）を通る
  | 'roadHeavy' // 車道が 3 割以上
  | 'summitFar' // ゴールが山頂から 80m 以上離れている
  | 'summitLink' // 道の終わりから山頂まで、道の無い所を線でつないだ
  | 'offTrail'; // 道の無い山: 決めたスタート（ベースキャンプなど）から山頂まで、道を探さずに道なしの線を引いた

export type AutoRoute = {
  status: 'ok' | 'review' | 'failed';
  reason?: string;
  summit: LatLon & { source: 'osm' | 'wikidata'; name?: string };
  goal?: LatLon & { kind: 'summit' | 'trailEnd'; metersToSummit: number; name?: string };
  start?: LatLon & { kind: StartKind; name?: string };
  line?: LatLon[];
  wayIds?: number[];
  lengthM?: number;
  roadShare?: number;
  relationIds?: number[];
  flags: RouteFlag[];
};

/**
 * 道の無い山（review.json の wideRoute の direct、玲央の決定: ローガン山・ギュンビョルン山・ジュリアナトップ山）:
 * 決めたスタートから山頂まで、道を探さずに線を引く（通過点 via があればそれを順に通る。無ければまっすぐ。山頂は Wikidata の座標。地形の高さは線を打ち直すときに読む）
 */
export function directRoute(wikidata: LatLon, start: FixedStart, via: LatLon[] = []): AutoRoute {
  const summit = { lat: wikidata.lat, lon: wikidata.lon, source: 'wikidata' as const };
  // 通過点があれば順につなぐ（ローガン山: まっすぐでは尾根を越え、登りの合計が約 7,000m になった）
  const line = [start, ...via, summit].map((p) => ({ lat: p.lat, lon: p.lon }));
  let lengthM = 0;
  for (let i = 1; i < line.length; i++) lengthM += meters(line[i - 1], line[i]);
  lengthM = Math.round(lengthM);
  return {
    status: 'review',
    summit,
    goal: { lat: summit.lat, lon: summit.lon, kind: 'summit', metersToSummit: 0 },
    start: { lat: start.lat, lon: start.lon, kind: 'fixed', name: start.name },
    line,
    wayIds: [],
    lengthM,
    roadShare: 0,
    relationIds: [],
    flags: ['offTrail', ...(lengthM > 25_000 ? (['long'] as const) : [])],
  };
}

const R = 6371008.8;
export function meters(a: LatLon, b: LatLon): number {
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLon = ((b.lon - a.lon) * Math.PI) / 180;
  return R * Math.hypot(dLat, dLon * Math.cos((((a.lat + b.lat) / 2) * Math.PI) / 180));
}

const TRAIL = new Set(['path', 'footway', 'steps', 'bridleway', 'pedestrian']);
const ROAD = new Set(['unclassified', 'tertiary', 'service', 'secondary', 'living_street']);
/**
 * ★ 道の無い山（review.json の wideRoute の noTrail）だけ、大きな車道・住宅地の道も歩ける車道として使う
 * （ふつうの山の OSM にはこれらの道を取っていない。いちばん近い道まで届かせるため）
 */
const NO_TRAIL_ROAD = new Set([
  'primary',
  'primary_link',
  'secondary_link',
  'tertiary_link',
  'trunk',
  'residential',
  'road',
]);
const SAC: Record<string, number> = {
  hiking: 1,
  mountain_hiking: 1.1,
  demanding_mountain_hiking: 1.4,
  alpine_hiking: 2,
  demanding_alpine_hiking: 3,
  difficult_alpine_hiking: 4,
};
const ALPINE = new Set(['alpine_hiking', 'demanding_alpine_hiking', 'difficult_alpine_hiking']);

/** 道の重み（1 m あたり）。歩けない道は null */
function wayFactor(tags: Record<string, string>, inRelation: boolean, noTrail = false): number | null {
  const hw = tags.highway;
  if (!hw) return null;
  const access = tags.foot ?? tags.access;
  if (access === 'no' || access === 'private') return null;
  let f = TRAIL.has(hw) ? 1 : hw === 'track' ? 1.3 : ROAD.has(hw) || (noTrail && NO_TRAIL_ROAD.has(hw)) ? 3 : null;
  if (f === null) return null;
  f *= SAC[tags.sac_scale] ?? 1;
  if (tags.via_ferrata_scale || tags.climbing) f *= 3;
  if (inRelation) f *= 0.6;
  return f;
}

const START_ORDER: StartKind[] = ['trailhead', 'transit', 'parking', 'hut', 'roadJunction'];

function startKind(tags: Record<string, string> = {}): StartKind | null {
  if (tags.highway === 'trailhead') return 'trailhead';
  if (
    tags.highway === 'bus_stop' ||
    tags.railway === 'station' ||
    tags.railway === 'halt' ||
    tags.aerialway === 'station'
  )
    return 'transit';
  if (tags.amenity === 'parking') return 'parking';
  if (tags.tourism === 'alpine_hut' || tags.tourism === 'wilderness_hut') return 'hut';
  return null;
}

/** 道の無い山で、いちばん遠い端から始めるときの道のりのいちばん短い長さ */
const NO_TRAIL_MIN_M = 100;

/** ゴールを試す道の網の島の数 */
const GOAL_TRIES = 6;
/** ★ 道の終わりのゴールの選び方: 山頂までの残りの登り 1m を水平の何 m と見るか（DIN の式: 1 時間で 300m 登る・4km 歩く） */
const CLIMB_AS_M = 13;
/** ★ そのゴールを探す範囲: いちばん近い道の点の距離のこの倍まで */
const GOAL_SEARCH_RATIO = 1.5;
/** ★ 出発点はゴールよりこれだけ低い所から（標高の分かる所だけ。谷の道で終わる・下るルートを作らない） */
const START_BELOW_GOAL_M = 50;
/** ★ 山頂まで線をのばす: 道の終わりから山頂までこの距離・高さの差まで（道の無い所を線でつなぐ） */
const LINK_MAX_M = 1000;
const LINK_MAX_CLIMB_M = 150;
/** 山頂の点が道の終わりよりこれ以上低ければ、山頂の座標が怪しいので線をのばさない（下ってつなぐことになる） */
const LINK_MAX_DROP_M = 30;
/** ★ 車道の分かれ目から始まる車道の多いルートは、始めの車道を切って登山道の入口から（残りがこの長さ以上・切る所の 7 割以上が車道のとき） */
const TRIM_MIN_LEFT_M = 1000;
const TRIM_ROAD_SHARE = 0.7;

/**
 * maxGoalM: ゴールにしてよい山頂からの距離（ふつう 10km。道の無い山は広く取ったデータで 30〜50km）。fixedStart: 決めたスタート。
 * noTrail: 道の無い山（玲央の決定: 国の最高地点なので外さず、道の終わりで止める）。大きな車道も使い、短い道の網でもよい
 */
export function findRoute(
  elements: OsmElement[],
  wikidata: LatLon,
  maxGoalM = 10_000,
  fixedStart?: FixedStart,
  noTrail = false,
  elevAt?: (p: LatLon) => number,
): AutoRoute {
  const nodes = new Map<number, LatLon>();
  const ways = elements.filter((e): e is OsmWay => e.type === 'way');
  const relations = elements.filter((e): e is OsmRelation => e.type === 'relation');
  const relWays = new Map<number, number[]>();
  for (const r of relations)
    for (const m of r.members)
      if (m.type === 'way') (relWays.get(m.ref) ?? relWays.set(m.ref, []).get(m.ref)!).push(r.id);
  for (const w of ways) w.nodes.forEach((id, i) => w.geometry?.[i] && nodes.set(id, w.geometry[i]!));
  for (const e of elements) if (e.type === 'node') nodes.set(e.id, { lat: e.lat, lon: e.lon });

  // 1. 山頂
  const peaks = elements.filter(
    (e): e is OsmNode => e.type === 'node' && (e.tags?.natural === 'peak' || e.tags?.natural === 'volcano'),
  );
  // 名前があって高い峰を優先し、Wikidata の座標に近いもの
  const peak = peaks
    .map((p) => ({ p, d: meters(p, wikidata), ele: Number(p.tags?.ele) || 0 }))
    .filter((x) => x.d < 2000)
    .sort((a, b) => b.ele - a.ele || a.d - b.d)[0];
  const summit = peak
    ? { lat: peak.p.lat, lon: peak.p.lon, source: 'osm' as const, name: peak.p.tags?.name }
    : { ...wikidata, source: 'wikidata' as const };
  // 標高（分からない点は NaN）
  const elev = (p: LatLon) => (elevAt ? elevAt(p) : NaN);
  const summitE = elev(summit);
  // 山頂の点に線をのばせないときに代わりにのばす先: Wikidata の座標と 2km 以内の峰を、標高の高い順に（標高の分かる点だけ）。
  // OSM の山の名前の点が火口の真ん中・山の別の所にあり、道の終わりより低い・遠いとのびなかった（羊蹄山・乗鞍岳・ネバド・デル・ルイス）
  const linkAlternatives = [
    { ...wikidata, source: 'wikidata' as const, name: undefined as string | undefined },
    ...peaks
      .filter((p) => meters(p, wikidata) < 2000)
      .map((p) => ({ lat: p.lat, lon: p.lon, source: 'osm' as const, name: p.tags?.name })),
  ]
    .filter((p) => meters(p, summit) > 1)
    .map((p) => ({ p, e: elev(p) }))
    .filter((x) => Number.isFinite(x.e))
    .sort((a, b) => b.e - a.e);

  // 道の網
  type Edge = { to: number; len: number; cost: number; way: number; road: boolean };
  const adj = new Map<number, Edge[]>();
  const add = (a: number, b: number, e: Omit<Edge, 'to'>) =>
    (adj.get(a) ?? adj.set(a, []).get(a)!).push({ ...e, to: b });
  const roadNodes = new Set<number>();
  const trailNodes = new Set<number>();
  for (const w of ways) {
    const f = wayFactor(w.tags ?? {}, relWays.has(w.id), noTrail);
    if (f === null) continue;
    const road = ROAD.has(w.tags!.highway) || NO_TRAIL_ROAD.has(w.tags!.highway);
    for (let i = 1; i < w.nodes.length; i++) {
      const a = w.nodes[i - 1];
      const b = w.nodes[i];
      const pa = nodes.get(a);
      const pb = nodes.get(b);
      if (!pa || !pb) continue;
      const len = meters(pa, pb);
      add(a, b, { len, cost: len * f, way: w.id, road });
      add(b, a, { len, cost: len * f, way: w.id, road });
      for (const n of [a, b]) (road ? roadNodes : trailNodes).add(n);
    }
  }
  if (adj.size === 0) return { status: 'failed', reason: 'まわりに道が無い', summit, flags: [] };

  // 2. ゴール: 山頂にいちばん近い道の点。その道が登山口までつながらない切れ端なら（桜島・アイガーなど）、
  //    次に近い別のつながり（道の網の島）の点を試す（玲央の決定: 作れない山は山小屋・道の終わりをゴールにする）
  const pool = trailNodes.size ? trailNodes : new Set(adj.keys());
  const island = new Map<number, number>();
  let islands = 0;
  for (const startId of adj.keys()) {
    if (island.has(startId)) continue;
    const stack = [startId];
    island.set(startId, islands);
    while (stack.length) {
      const cur = stack.pop()!;
      for (const e of adj.get(cur) ?? [])
        if (!island.has(e.to)) {
          island.set(e.to, islands);
          stack.push(e.to);
        }
    }
    islands++;
  }
  const bestOfIsland = new Map<number, { id: number; d: number }>();
  for (const id of pool) {
    const d = meters(nodes.get(id)!, summit);
    const k = island.get(id)!;
    if (d < (bestOfIsland.get(k)?.d ?? Infinity)) bestOfIsland.set(k, { id, d });
  }
  let goals = [...bestOfIsland.values()].sort((a, b) => a.d - b.d);
  // 山頂の近く（150m 以内）に道が無ければ、残りの登りと距離のいちばん少ない点をゴールにする（いちばん近い点は谷の道のことがある）
  if (goals.length && goals[0].d > 150 && Number.isFinite(summitE)) {
    const effort = (id: number, d: number) => {
      const e = elev(nodes.get(id)!);
      return d + CLIMB_AS_M * Math.max(0, summitE - (Number.isFinite(e) ? e : -Infinity));
    };
    const bestEffort = new Map<number, { id: number; d: number; effort: number }>();
    // 探すのは、いちばん近い道の点の 1.5 倍（少なくとも +500m）まで（遠くの高い道は隣の山のことがある: アイガーでメンヒの側の道を選んだ）
    const near = Math.min(maxGoalM, Math.max(goals[0].d * GOAL_SEARCH_RATIO, goals[0].d + 500));
    for (const id of pool) {
      const d = meters(nodes.get(id)!, summit);
      if (d > near) continue;
      const x = effort(id, d);
      const k = island.get(id)!;
      if (x < (bestEffort.get(k)?.effort ?? Infinity)) bestEffort.set(k, { id, d, effort: x });
    }
    // 標高で選んだゴールから作れなければ、前と同じく近い順のゴールも試す（箱根山）
    if (bestEffort.size)
      goals = [...[...bestEffort.values()].sort((a, b) => a.effort - b.effort).slice(0, GOAL_TRIES), ...goals];
  }
  if (!goals.length || Math.min(...goals.map((g) => g.d)) > maxGoalM)
    return {
      status: 'failed',
      reason: `山頂から ${Math.round(goals[0]?.d ?? Infinity)}m 以内に道が無い`,
      summit,
      flags: [],
    };
  let last: AutoRoute | null = null;
  for (const g of goals.filter((x) => x.d <= maxGoalM).slice(0, 2 * GOAL_TRIES)) {
    const r = routeFrom(g.id, g.d);
    if (r.status !== 'failed') return r;
    last = r;
  }
  return last!;

  function routeFrom(goalId: number, goalD: number): AutoRoute {
    const goalKind = goalD <= 150 ? 'summit' : 'trailEnd';

    // 3. ゴールからの最短経路（ダイクストラ）
    const dist = new Map<number, number>([[goalId, 0]]);
    const prev = new Map<number, { from: number; edge: Edge }>();
    const heap: [number, number][] = [[0, goalId]];
    const push = (c: number, id: number) => {
      heap.push([c, id]);
      let i = heap.length - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (heap[p][0] <= heap[i][0]) break;
        [heap[p], heap[i]] = [heap[i], heap[p]];
        i = p;
      }
    };
    const pop = () => {
      const top = heap[0];
      const last = heap.pop()!;
      if (heap.length) {
        heap[0] = last;
        let i = 0;
        for (;;) {
          const l = 2 * i + 1;
          const r = l + 1;
          let m = i;
          if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
          if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
          if (m === i) break;
          [heap[m], heap[i]] = [heap[i], heap[m]];
          i = m;
        }
      }
      return top;
    };
    push(0, goalId);
    while (heap.length) {
      const [c, id] = pop();
      if (c > (dist.get(id) ?? Infinity)) continue;
      for (const e of adj.get(id) ?? []) {
        const nc = c + e.cost;
        if (nc < (dist.get(e.to) ?? Infinity)) {
          dist.set(e.to, nc);
          prev.set(e.to, { from: id, edge: e });
          push(nc, e.to);
        }
      }
    }
    const pathLen = (id: number) => {
      let len = 0;
      for (let cur = id; prev.has(cur); cur = prev.get(cur)!.from) len += prev.get(cur)!.edge.len;
      return len;
    };

    // 4. 登山口の候補（道の網の点から 60m 以内）
    const reached = [...dist.keys()];
    const nearestReached = (p: LatLon) => {
      let best = -1;
      let bd = 60;
      for (const id of reached) {
        const d = meters(nodes.get(id)!, p);
        if (d < bd) {
          bd = d;
          best = id;
        }
      }
      return best;
    };
    type Cand = { id: number; kind: StartKind; name?: string; at: LatLon };
    const cands: Cand[] = [];
    for (const e of elements) {
      const kind = startKind(e.tags);
      if (!kind) continue;
      const at =
        e.type === 'node'
          ? { lat: e.lat, lon: e.lon }
          : e.type === 'way'
            ? (e.center ?? e.geometry?.find(Boolean) ?? null)
            : null;
      if (!at) continue;
      if (kind === 'hut' && meters(at, nodes.get(goalId)!) < 300) continue; // ゴールの山小屋は登山口にしない
      const id = nearestReached(at);
      if (id >= 0) cands.push({ id, kind, name: e.tags?.name, at });
    }
    for (const id of reached)
      if (roadNodes.has(id) && trailNodes.has(id)) cands.push({ id, kind: 'roadJunction', at: nodes.get(id)! });

    // 出発点はゴールより低い所（標高の分からない点は外さない）
    const goalE = elev(nodes.get(goalId)!);
    const below = (p: LatLon) => {
      const e = elev(p);
      return !Number.isFinite(e) || !Number.isFinite(goalE) || e <= goalE - START_BELOW_GOAL_M;
    };
    let chosen: (Cand & { len: number }) | null = null;
    if (fixedStart) {
      // 決めたスタート: 道のりの長さの決まり（1.5km 以上）は使わない（低い国は短くてよい）
      let best = -1;
      let bd = FIXED_START_MAX_M;
      for (const id of reached) {
        const d = meters(nodes.get(id)!, fixedStart);
        if (d < bd) [bd, best] = [d, id];
      }
      if (best < 0)
        return {
          status: 'failed',
          reason: `決めたスタートから ${FIXED_START_MAX_M}m 以内に道が無い`,
          summit,
          flags: [],
        };
      chosen = { id: best, kind: 'fixed', name: fixedStart.name, at: nodes.get(best)!, len: pathLen(best) };
    }
    // ゴールより低い出発点が無ければ、前と同じく標高を見ずに選ぶ
    for (const low of [true, false]) {
      for (const kind of chosen ? [] : START_ORDER) {
        const ok = cands
          .filter((c) => c.kind === kind && (!low || below(nodes.get(c.id)!)))
          .map((c) => ({ ...c, len: pathLen(c.id) }))
          .filter((c) => c.len >= 1500 && c.len <= 30_000 && meters(c.at, summit) >= 1000)
          .sort((a, b) => dist.get(a.id)! - dist.get(b.id)!);
        if (ok.length) {
          chosen = ok[0];
          break;
        }
      }
      // 最後の手段: 道の網のいちばん遠い端（30km まで）から始める（登山口のタグが無い。確かめが要る）
      // ★ 道の無い山は、ゴールの道が短くても（100m から）その端から始める
      if (!chosen && !fixedStart) {
        const far = reached
          .filter((id) => !low || below(nodes.get(id)!))
          .map((id) => ({ id, len: pathLen(id) }))
          .filter((c) => c.len >= (noTrail ? NO_TRAIL_MIN_M : 1000) && c.len <= 30_000)
          .sort((a, b) => b.len - a.len)[0];
        if (far) chosen = { id: far.id, kind: 'networkEnd', at: nodes.get(far.id)!, len: far.len };
      }
      if (chosen) break;
    }
    if (!chosen) return { status: 'failed', reason: '1〜30km の所に登山口も道の端も無い', summit, flags: [] };

    // 経路（登山口 → ゴール）
    let ids: number[] = [chosen.id];
    for (let cur = chosen.id; prev.has(cur); ) ids.push((cur = prev.get(cur)!.from));
    const edgeTo = (i: number) => prev.get(ids[i])!.edge; // ids[i] → ids[i + 1]
    // 車道の分かれ目からの車道の多いルートは、始めの車道を切って、その後（登山道の入口）から始める。
    // 切るのは、残りが 1km 以上で、切る所の 7 割以上が車道の、いちばん先の車道の終わりまで
    if (chosen.kind === 'roadJunction') {
      const lens = ids.slice(0, -1).map((_, i) => edgeTo(i).len);
      const total = lens.reduce((a, b) => a + b, 0);
      const roadTotal = lens.reduce((a, l, i) => a + (edgeTo(i).road ? l : 0), 0);
      if (total > 0 && roadTotal / total > 0.3) {
        let cut = 0;
        for (let i = 0, at = 0, road = 0; i < lens.length; at += lens[i], i++) {
          if (edgeTo(i).road) road += lens[i];
          const next = i + 1 < lens.length ? !edgeTo(i + 1).road : true;
          if (
            edgeTo(i).road &&
            next &&
            total - at - lens[i] >= TRIM_MIN_LEFT_M &&
            road >= TRIM_ROAD_SHARE * (at + lens[i])
          )
            cut = i + 1;
        }
        if (cut > 0) {
          const id = ids[cut];
          chosen = { id, kind: 'roadJunction', at: nodes.get(id)!, len: pathLen(id) };
          ids = ids.slice(cut);
        }
      }
    }
    const line: LatLon[] = ids.map((id) => nodes.get(id)!);
    const wayIds: number[] = [];
    let roadLen = 0;
    for (let i = 0; i < ids.length - 1; i++) {
      const e = edgeTo(i);
      if (wayIds[wayIds.length - 1] !== e.way) wayIds.push(e.way);
      if (e.road) roadLen += e.len;
    }
    // ★ 道の無い山で決めたスタートが道の網から離れているときは、決めたスタートから歩き始める（ヴィリンギリ島: 船着き場と山頂側の道の点が同じで、線が 1 点になった）
    let lengthM = chosen.len;
    if (noTrail && fixedStart && meters(fixedStart, chosen.at) > 20) {
      line.unshift({ lat: fixedStart.lat, lon: fixedStart.lon });
      lengthM += meters(fixedStart, chosen.at);
    }
    const usedRelations = [...new Set(wayIds.flatMap((w) => relWays.get(w) ?? []))];

    // 道の終わりが山頂の近く（1km 以内・高さの差 150m 未満）なら、山頂まで線をのばす（道の無い山は道の終わりで止める。山頂の方が低ければのばさない）
    let kind: 'summit' | 'trailEnd' = goalKind;
    let linked = false;
    let routeSummit: AutoRoute['summit'] = summit;
    const climbLeft = summitE - goalE;
    const linkable = (climb: number) => climb < LINK_MAX_CLIMB_M && climb > -LINK_MAX_DROP_M;
    if (
      !noTrail &&
      goalD > 80 &&
      goalD <= LINK_MAX_M &&
      (Number.isFinite(climbLeft) ? linkable(climbLeft) : goalD <= 150)
    ) {
      line.push({ lat: summit.lat, lon: summit.lon });
      lengthM += goalD;
      kind = 'summit';
      linked = true;
    } else if (!noTrail && goalKind === 'trailEnd' && Number.isFinite(goalE)) {
      // 山頂の点にのばせないときは、ほかの山頂の候補で同じ条件に合う、いちばん高い点へ（標高の分かる点だけ）。
      // 山頂の点より低い点にはのばさない（フィッツ・ロイで隣の低い岩峰 Aguja Mermoz を山頂にしかけた）
      const goalP = nodes.get(goalId)!;
      const alt = linkAlternatives.find(
        (x) =>
          meters(goalP, x.p) <= LINK_MAX_M && linkable(x.e - goalE) && (!Number.isFinite(summitE) || x.e >= summitE),
      );
      if (alt) {
        line.push({ lat: alt.p.lat, lon: alt.p.lon });
        lengthM += meters(goalP, alt.p);
        routeSummit = alt.p;
        kind = 'summit';
        linked = true;
      }
    }

    // 5. 確かめが要る印
    const flags: RouteFlag[] = [];
    if (kind === 'trailEnd') flags.push('trailEnd');
    if (linked) flags.push('summitLink');
    if (chosen.kind !== 'trailhead' && chosen.kind !== 'transit' && chosen.kind !== 'fixed')
      flags.push('startNotTrailhead');
    if (lengthM > 25_000) flags.push('long');
    if (lengthM < 2000 && chosen.kind !== 'fixed') flags.push('short');
    const wayById = new Map(ways.map((w) => [w.id, w]));
    if (
      wayIds.some((w) => ALPINE.has(wayById.get(w)?.tags?.sac_scale ?? '') || wayById.get(w)?.tags?.via_ferrata_scale)
    )
      flags.push('alpine');
    if (roadLen / lengthM > 0.3) flags.push('roadHeavy');
    if (kind === 'summit' && !linked && goalD > 80) flags.push('summitFar');

    const goalNode = linked ? routeSummit : nodes.get(goalId)!;
    return {
      status: flags.some((f) => f !== 'alpine') ? 'review' : 'ok',
      summit: routeSummit,
      goal: { lat: goalNode.lat, lon: goalNode.lon, kind, metersToSummit: linked ? 0 : Math.round(goalD) },
      start: { ...line[0], kind: chosen.kind, name: chosen.name },
      line,
      wayIds,
      lengthM: Math.round(lengthM),
      roadShare: Math.round((roadLen / lengthM) * 100) / 100,
      relationIds: usedRelations,
      flags,
    };
  }
}
