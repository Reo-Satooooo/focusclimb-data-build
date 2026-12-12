/**
 * 同梱する山の設定。取得（scripts/fetch-osm.ts・scripts/fetch-dem.ts）と前処理（scripts/build-mountain-data.ts）で共有する。
 * 地形: 日本の山は国土地理院の標高タイル、海外の山は Copernicus DEM GLO-30（ADR-0003）。登山道は OpenStreetMap。
 */
export type LatLon = { lat: number; lon: number };

/** 区切りの一般的な言葉（固有名でないもの）。訳は src/i18n/strings/terms.ts */
export type CheckpointTerm =
  | 'summit'
  | 'station5'
  | 'station7'
  | 'station8'
  | 'station8Upper'
  | 'camp1'
  | 'camp2'
  /** 自動で作ったルート（一覧の山）の始まりと、山頂まで道の無い山の終わり */
  | 'trailhead'
  | 'trailEnd';

export type MountainConfig = {
  id: string;
  name: string;
  nameEn: string;
  /** 山頂の標高（m）。表示は Wikidata の値（P2044）を使い、これは確かめ用（1m 以上違えば止める） */
  summitElevation: number;
  /** Wikidata の値を使わず、この値を表示する（Wikidata の値が公表値と違うとき。理由を書く） */
  summitElevationOverride?: { value: number; reason: string };
  /**
   * ルートの終点が山頂か。true なら、地形データの終点が山頂の標高より低くても、表示（標高・断面図）は
   * 終わりの近くで山頂の標高に届くようにする。終点が最高点でない（富士山の吉田ルートは火口の縁まで）なら false
   */
  endsAtSummit: boolean;
  /**
   * 上りの実際の歩行時間（分）。集中 1 分 = 歩行 1 分で登る（玲央の決定、案 A。docs/design/peaks/speed.md）。
   * 省略した山は、1 回の集中でルートの終わりまで登る（今は無い）
   */
  walkMinutes?: number;
  /**
   * 3D のカメラ（省略は自動: 山頂から始点の向きの外側から、高さは後ろの距離の 0.42 倍）。
   * fromDeg は登山者から見てカメラのいる方角（北 0・東 90・南 180・西 270）、upRatio は高さ / 後ろの距離
   */
  camera?: { fromDeg?: number; upRatio?: number };
  /** 山の Wikidata の ID（各言語の山名はそのラベル。ADR-0004） */
  wikidata: string;
  routeName: string;
  routeNameEn: string;
  source: 'gsi' | 'copernicus';
  /** 地形の範囲（一辺 km の正方形。中心はルートの外接の四角の中心） */
  areaKm: number;
  /** 等高線の間隔（m）: 主曲線・計曲線 */
  contour: [number, number];
  /**
   * ルート: OSM の way の id を始点から終点の順に。向きは前処理がそろえる。
   * {lat, lon} は way の無い区間を直線でつなぐ点（OSM に道が無い所）
   */
  ways: (number | LatLon)[];
  /** OSM の relation（way を relation から取るとき。記録のため） */
  relation?: number;
  /** ルートの始点・終点（ここより外を切り落とす）。省略は線の端 */
  start?: LatLon;
  end?: LatLon;
  /**
   * 区切り。始点側から順。osm を省略したものは、最初ならルートの始点、最後なら終点。
   * 各言語の名前: wikidata があればそのラベル、term（「山頂」などの一般的な言葉）は翻訳ファイル（src/i18n/strings/terms.ts）、
   * どちらも無いものは nameEn（ADR-0004。name は日本語の覚え書きで、表示には使わない）
   */
  checkpoints: { name: string; nameEn: string; osm?: string; wikidata?: string; term?: CheckpointTerm }[];
};

export const MOUNTAINS: MountainConfig[] = [
  {
    id: 'fuji',
    walkMinutes: 370, // 約 6 時間 10 分（富士登山オフィシャルサイト）
    endsAtSummit: false, // 吉田ルートは火口の縁（久須志神社のあたり）まで。最高点の剣ヶ峰には行かない
    summitElevationOverride: { value: 3776, reason: 'Wikidata は 3,777.24m。国土地理院の公表値 3,776m を使う' },
    wikidata: 'Q39231',
    name: '富士山',
    nameEn: 'Mt. Fuji',
    summitElevation: 3776,
    routeName: '吉田ルート',
    routeNameEn: 'Yoshida Trail',
    source: 'gsi',
    areaKm: 24,
    contour: [50, 250],
    relation: 19354640, // 吉田ルート「上り」
    ways: [
      99192575, 972861915, 975391106, 110252481, 439446097, 439103155, 110253503, 110253377, 110252897, 202947799,
      202947800, 109404416, 110252219, 110253167, 110252232, 110251951, 110253657, 110252981, 110253342, 586267497,
      1414868715, 586267498, 110252436, 1211178268, 1211178269, 298921122, 732303351, 110253454, 110252291, 110253205,
      110252943, 110252371, 1211178272, 1312810017, 1312810018, 73808601, 300186487, 676447041, 1414868714, 676447040,
    ],
    start: { lat: 35.3891963, lon: 138.7482633 }, // 吉田口五合目の五合目標識（node 2441323950）
    checkpoints: [
      { name: '五合目', nameEn: '5th Station', osm: 'node/2441323950', term: 'station5' },
      { name: '七合目', nameEn: '7th Station', osm: 'way/298973133', term: 'station7' }, // 花小屋
      { name: '八合目', nameEn: '8th Station', osm: 'way/503100102', term: 'station8' }, // 太子館
      { name: '本八合目', nameEn: 'Upper 8th Station', osm: 'way/300186480', term: 'station8Upper' }, // 本八合目トモエ館
      { name: '山頂', nameEn: 'Summit', term: 'summit' },
    ],
  },
  {
    id: 'takao',
    walkMinutes: 85, // 約 70〜100 分の真ん中
    endsAtSummit: true,
    wikidata: 'Q1329959',
    name: '高尾山',
    nameEn: 'Mt. Takao',
    summitElevation: 599,
    routeName: '1号路',
    routeNameEn: 'Trail No. 1',
    source: 'gsi',
    areaKm: 8,
    contour: [10, 50],
    relation: 1216428, // 自然研究路1号路（女坂を通る。薬王院の手前に relation に無い短い footway 2 本を足した）
    ways: [
      81083081, 27219610, 53436217, 1352515450, 55946313, 81088275, 81058825, 81084072, 238461937, 1455231591,
      1358495226, 238461938, 566033046, 81058826, 566033050, 566033051, 81058828, 180825399, 1158302022, 1350892721,
      1350892722, 1158302023, 180825401,
    ],
    start: { lat: 35.6313196, lon: 139.2678625 }, // 1号路の入口付近（清滝駅の約 65m 手前）
    end: { lat: 35.6251723, lon: 139.243724 }, // 山頂（node 675449030）にいちばん近いルート上の点
    checkpoints: [
      { name: '清滝駅', nameEn: 'Kiyotaki Station', osm: 'node/675449217', wikidata: 'Q11669253' },
      { name: '金比羅台', nameEn: 'Kompira Viewpoint', osm: 'node/702326976' },
      { name: '高尾山駅', nameEn: 'Takaosan Station', osm: 'node/676637945', wikidata: 'Q80164450' },
      { name: '浄心門', nameEn: 'Joshin-mon Gate', osm: 'node/9187097305' },
      { name: '薬王院', nameEn: 'Yakuo-in Temple', osm: 'way/180186057', wikidata: 'Q8194732' },
      { name: '山頂', nameEn: 'Summit', osm: 'node/675449030', term: 'summit' },
    ],
  },
  {
    id: 'yari',
    walkMinutes: 615, // 上高地〜槍沢ロッヂ 4 時間 45 分 + 槍沢ロッヂ〜山頂〜山荘 5 時間 30 分
    // 向きは自動（始点から山頂の向き。山頂が画面の上に来る）。長い谷沿いのルートが尾根に隠れないよう、高めから見下ろす
    camera: { upRatio: 0.7 },
    endsAtSummit: true,
    wikidata: 'Q2592686',
    name: '槍ヶ岳',
    nameEn: 'Mt. Yari',
    summitElevation: 3180,
    routeName: '槍沢ルート',
    routeNameEn: 'Yarisawa Route',
    source: 'gsi',
    areaKm: 28,
    contour: [50, 250],
    // relation は無い。道の way から、区切りを順に通る経路を選んだ（徳沢〜横尾は左岸の奥上高地自然探勝路）
    ways: [
      150718167, 504125829, 697546555, 1213766345, 446746694, 150717843, 446746692, 446746691, 150718526, 1213746991,
      150718068, 721590734, 721590733, 722311189, 150718403, 722311191, 150718050, 720922481, 150718047, 720922479,
      150718195, 150718142, 150718036, 432825714, 432825715, 446757235, 150718081, 446757241, 446757239, 150718522,
      446757234, 150718264, 727208769, 727208770, 446757236, 150718390, 150718096, 150718121, 150718091, 150718133,
      150718455, 150718510, 446839505, 477223459, 150718456, 150718082, 150718059, 150718514, 718125691, 150718545,
      446651565, 150718544, 446651564,
    ],
    start: { lat: 36.2462754, lon: 137.6351942 }, // 上高地バスターミナル付近
    end: { lat: 36.3419802, lon: 137.6476305 }, // 山頂
    checkpoints: [
      { name: '上高地', nameEn: 'Kamikochi', osm: 'node/2293340109', wikidata: 'Q1048234' }, // 上高地バスターミナル
      { name: '明神館', nameEn: 'Myojinkan', osm: 'way/720922478' },
      { name: '徳沢園', nameEn: 'Tokusawaen', osm: 'node/1281064799' },
      { name: '横尾山荘', nameEn: 'Yokoo Sanso', osm: 'way/727208774', wikidata: 'Q11542448' },
      { name: '槍沢ロッヂ', nameEn: 'Yarisawa Lodge', osm: 'node/2483164386' },
      { name: '天狗原分岐', nameEn: 'Tengubara Junction', osm: 'node/2483169135' },
      { name: '槍ヶ岳山荘', nameEn: 'Yarigatake Sanso', osm: 'way/527596134', wikidata: 'Q11541986' },
      { name: '山頂', nameEn: 'Summit', osm: 'node/582994395', term: 'summit' },
    ],
  },
  {
    id: 'kilimanjaro',
    walkMinutes: 1590, // 約 23〜30 時間の真ん中
    endsAtSummit: true,
    wikidata: 'Q7296',
    name: 'キリマンジャロ',
    nameEn: 'Kilimanjaro',
    summitElevation: 5895,
    routeName: 'マラングルート',
    routeNameEn: 'Marangu Route',
    source: 'copernicus',
    areaKm: 40,
    contour: [100, 500],
    relation: 8737292, // Marangu（way の順は Marangu Gate から node をたどり直した）
    ways: [
      528142406, 202619414, 971585009, 971556719, 971426556, 971556717, 202619432, 941463839, 971561476, 202619411,
      202619435, 202619424, 202619418, 202619415, 202619417, 202619428, 202619419, 202619413, 202619416, 202619412,
      202619420, 1306454325, 971585014, 628029838, 971585010, 1306454326, 971585011, 1306454327, 971585012, 1306454328,
      971585013, 627818539, 239393550, 5116849, 627773024, 628020733,
    ],
    start: { lat: -3.2436469, lon: 37.5176549 }, // Marangu Gate
    end: { lat: -3.0764084, lon: 37.3539987 }, // Uhuru Peak
    checkpoints: [
      { name: 'マラングゲート', nameEn: 'Marangu Gate', osm: 'node/2142573962' },
      { name: 'マンダラハット', nameEn: 'Mandara Hut', osm: 'way/971175027' },
      { name: 'ホロンボハット', nameEn: 'Horombo Hut', osm: 'node/2125844166' },
      { name: 'キボハット', nameEn: 'Kibo Hut', osm: 'way/971426557' },
      { name: 'ギルマンズポイント', nameEn: "Gillman's Point", osm: 'node/652427765' },
      { name: 'ステラポイント', nameEn: 'Stella Point', osm: 'node/1925292955' },
      { name: 'ウフルピーク', nameEn: 'Uhuru Peak', osm: 'node/32059197', wikidata: 'Q20727403' },
    ],
  },
  {
    id: 'montblanc',
    walkMinutes: 570, // 約 9〜10 時間の真ん中
    endsAtSummit: true,
    wikidata: 'Q583',
    name: 'モンブラン',
    nameEn: 'Mont Blanc',
    summitElevation: 4806,
    routeName: 'グーテルート',
    routeNameEn: 'Goûter Route',
    source: 'copernicus',
    areaKm: 24,
    contour: [50, 250],
    // relation は無い。道の網の上で、トラムの終点 Nid d'Aigle から山頂への経路を選んだ
    ways: [
      1443639247, 1427953477, 231098152, 827318919, 1563511216, 1563511215, 1428262945, 1428262943, 1428262946,
      72128532, 440611963, 72128537, 130671113, 25798474, 130574559, 117544153,
    ],
    start: { lat: 45.8566187, lon: 6.799465 }, // Nid d'Aigle（トラムの終点の近く）
    end: { lat: 45.8327057, lon: 6.8651706 }, // 山頂
    checkpoints: [
      { name: 'ニデーグル', nameEn: "Nid d'Aigle", osm: 'node/14320444273', wikidata: 'Q1536406' },
      { name: 'テートルース小屋', nameEn: 'Refuge de Tête Rousse', osm: 'way/246399018', wikidata: 'Q1152206' },
      { name: 'グランクーロワール', nameEn: 'Grand Couloir', osm: 'node/858029428', wikidata: 'Q11701266' },
      { name: 'グーテ小屋', nameEn: 'Refuge du Goûter', osm: 'way/246399016', wikidata: 'Q843853' },
      { name: 'ドーム・デュ・グーテ', nameEn: 'Dôme du Goûter', osm: 'node/3559071817', wikidata: 'Q30434' },
      { name: 'ヴァロ避難小屋', nameEn: 'Refuge Vallot', osm: 'way/117546967', wikidata: 'Q1610145' },
      { name: '山頂', nameEn: 'Summit', osm: 'node/281399025', term: 'summit' },
    ],
  },
  {
    id: 'everest',
    // BC→C1 3〜6・C1→C2 2〜3・C2→C3 3〜7・C3→C4 3〜6・C4→山頂 6〜12 時間の合計 17〜34 時間の真ん中（25.5 時間。案 E2、玲央の決定）
    walkMinutes: 1530,
    endsAtSummit: true,
    wikidata: 'Q513',
    name: 'エベレスト',
    nameEn: 'Mount Everest',
    summitElevation: 8849,
    routeName: '南東稜ルート',
    routeNameEn: 'Southeast Ridge Route',
    source: 'copernicus',
    areaKm: 30,
    contour: [100, 500],
    // relation 17822898（Everest South Col）に、ベースキャンプからの way 759644765 を先頭に足した。
    // way の多くは実際の道ではなく、登攀の線（OSM の note: Strava heatmap 2022-2023 から）
    relation: 17822898,
    ways: [759644765, 1274622141, 1380301536, 1576804925, 1576804926, 518618562],
    start: { lat: 27.9971206, lon: 86.8470401 }, // Everest Base Camp Monument の近く
    end: { lat: 27.9880614, lon: 86.92521 }, // 山頂
    checkpoints: [
      { name: 'ベースキャンプ', nameEn: 'Base Camp', osm: 'node/5225912921', wikidata: 'Q99671286' },
      { name: 'キャンプ1', nameEn: 'Camp 1', osm: 'node/4880806686', term: 'camp1' },
      { name: 'キャンプ2', nameEn: 'Camp 2', osm: 'node/4880806685', term: 'camp2' },
      { name: 'サウスコル', nameEn: 'South Col', osm: 'node/576713400', wikidata: 'Q2598195' }, // Camp 4S
      { name: '南峰', nameEn: 'South Summit', osm: 'node/1326607409', wikidata: 'Q21298740' },
      { name: '山頂', nameEn: 'Summit', osm: 'node/164979149', term: 'summit' },
    ],
  },
];

export function mountainById(id: string): MountainConfig {
  const m = MOUNTAINS.find((x) => x.id === id);
  if (!m) throw new Error(`山 ${id} が scripts/mountains.ts にない`);
  return m;
}

/** コマンドの引数の山（無ければ全部） */
export function mountainsFromArgs(argv: string[]): MountainConfig[] {
  const ids = argv.slice(2);
  return ids.length ? ids.map(mountainById) : MOUNTAINS;
}

export const RAW = 'data-raw';
export const osmDir = (id: string) => `${RAW}/osm/${id}`;
