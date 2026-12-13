/**
 * OSM のまわりのデータから、登山口〜山頂の 1 本のルートを自動で作る（docs/design/scale-300、玲央の決定）。
 *  1. 山頂: Wikidata の座標の近く（2km 以内）の natural=peak/volcano。無ければ Wikidata の座標
 *  2. ゴール: 山頂から 150m 以内の道の点。無ければ、山頂にいちばん近い道の終わり（山小屋など。goal = 'trailEnd'）
 *  3. 道の網（道・小道・林道・車道）を、道の種類・難しさ（sac_scale）・登山のルートに入っているかで重みを付けて、ゴールからの最短経路を求める
 *  4. 登山口: highway=trailhead → バス停・駅・ロープウェイ → 駐車場 → 山小屋 → 車道と小道の交わる所 の順に探し、
 *     いちばん良い種類の中で、道のりが 1.5〜30km でいちばん重みの少ないもの
 *  5. 確かめが要る印（flags）を付ける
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
  | 'summitFar'; // ゴールが山頂から 80m 以上離れている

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
  const goals = [...bestOfIsland.values()].sort((a, b) => a.d - b.d);
  if (!goals.length || goals[0].d > maxGoalM)
    return {
      status: 'failed',
      reason: `山頂から ${Math.round(goals[0]?.d ?? Infinity)}m 以内に道が無い`,
      summit,
      flags: [],
    };
  let last: AutoRoute | null = null;
  for (const g of goals.filter((x) => x.d <= maxGoalM).slice(0, GOAL_TRIES)) {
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
    for (const kind of chosen ? [] : START_ORDER) {
      const ok = cands
        .filter((c) => c.kind === kind)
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
        .map((id) => ({ id, len: pathLen(id) }))
        .filter((c) => c.len >= (noTrail ? NO_TRAIL_MIN_M : 1000) && c.len <= 30_000)
        .sort((a, b) => b.len - a.len)[0];
      if (far) chosen = { id: far.id, kind: 'networkEnd', at: nodes.get(far.id)!, len: far.len };
    }
    if (!chosen) return { status: 'failed', reason: '1〜30km の所に登山口も道の端も無い', summit, flags: [] };

    // 経路（登山口 → ゴール）
    const line: LatLon[] = [];
    const wayIds: number[] = [];
    let roadLen = 0;
    for (let cur = chosen.id; ; ) {
      line.push(nodes.get(cur)!);
      const p = prev.get(cur);
      if (!p) break;
      if (wayIds[wayIds.length - 1] !== p.edge.way) wayIds.push(p.edge.way);
      if (p.edge.road) roadLen += p.edge.len;
      cur = p.from;
    }
    // ★ 道の無い山で決めたスタートが道の網から離れているときは、決めたスタートから歩き始める（ヴィリンギリ島: 船着き場と山頂側の道の点が同じで、線が 1 点になった）
    let lengthM = chosen.len;
    if (noTrail && fixedStart && meters(fixedStart, chosen.at) > 20) {
      line.unshift({ lat: fixedStart.lat, lon: fixedStart.lon });
      lengthM += meters(fixedStart, chosen.at);
    }
    const usedRelations = [...new Set(wayIds.flatMap((w) => relWays.get(w) ?? []))];

    // 5. 確かめが要る印
    const flags: RouteFlag[] = [];
    if (goalKind === 'trailEnd') flags.push('trailEnd');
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
    if (goalKind === 'summit' && goalD > 80) flags.push('summitFar');

    const goalNode = nodes.get(goalId)!;
    return {
      status: flags.some((f) => f !== 'alpine') ? 'review' : 'ok',
      summit,
      goal: { ...goalNode, kind: goalKind, metersToSummit: Math.round(goalD) },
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
