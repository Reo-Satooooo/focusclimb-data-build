# focusclimb-data-build

FocusClimb（登山 × 集中タイマーのアプリ）の山のデータ（ルート・地形・衛星写真）を GitHub Actions で作り、Cloudflare R2（`data.focusclimb.net`）に置くためのリポジトリです。

- ここのファイルは、アプリのリポジトリ（非公開）から `scripts/data-build/export.ts` で書き出したものです。ここで直接直さないでください
- 置いてあるのは、データ作りのスクリプト・ワークフロー・山の一覧（`scripts/catalog/catalog.json`）だけです。アプリのコード・鍵は置きません
- 外の人のプルリクエストでは Actions は動きません

## 動かし方

`data-build/request.json`（どの山を作るか・R2 に送るか・何分で止めるか）を直して `main` に push するか、Actions の画面から `mountain-data` を手で動かします。

## データの出所

| データ | 出所 | 条件 |
| --- | --- | --- |
| 登山道・山小屋など | © OpenStreetMap contributors（Geofabrik の地域ごとのファイル） | ODbL |
| 地形（海外） | Copernicus DEM GLO-30（Copernicus WorldDEM-30 © DLR e.V. 2010-2014 and © Airbus Defence and Space GmbH 2014-2018） | Copernicus DEM GLO-30 のライセンス |
| 地形（GLO-30 の無い所） | Copernicus DEM GLO-90（Copernicus WorldDEM™-90 © DLR e.V. 2010-2014 and © Airbus Defence and Space GmbH 2014-2018） | Copernicus DEM GLO-90 のライセンス |
| 地形（日本） | 国土地理院「地理院タイル（標高タイル）」を加工 | 公共データ利用規約 第1.0版 |
| 衛星写真 | Copernicus Sentinel-2（Contains modified Copernicus Sentinel data 2024–2025） | Copernicus のデータ利用条件 |
| 山の基本情報 | Wikidata | CC0 |

スクリプトのコードには、まだライセンスを付けていません（すべての権利を留保）。
