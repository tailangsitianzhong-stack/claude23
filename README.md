# 京都ドライブ

京都市を、PC・スマホのブラウザで**運転席視点（一人称）で運転**できる個人／友達向けWEBゲーム（プロトタイプ）。描画の違う2つの版が入っています。

| | 開き方 | 見た目 | 費用 |
|---|---|---|---|
| **自作ワールド版** | `/world.html` | 国土地理院の標高で作った地形、OSMの道路、PLATEAUの建物。ゲーム風（建物の実写テクスチャも選べる） | **完全無料・APIキー不要** |
| **Google 3D版** | `/`（index.html） | Google の写真のような3D街並み | 月の無料枠内（APIキー必要） |

どちらも同じ運転ロジック・車・道路データを共有します。

- 背景: Google Maps JavaScript API の 3D マップ（フォトリアルな京都市街）
- 道路: OpenStreetMap（Overpass API・無料）。道路の幅の内側にだけ走れる
- 標高: 国土地理院 標高API（無料）。カメラの高さ合わせに使用
- 視点: **運転席(既定)** / 三人称・近 / 三人称・遠 / 俯瞰（Cキー or メニューで切替）。運転席ではハンドルが舵に合わせて回り、加減速で視線が前後に傾き、速いほど視野が広がる
- 運転: ペダルは踏み込み／戻しに時間がかかり、エンジンブレーキ・空気抵抗あり。AT(D/R)で、**停止中にブレーキを踏み続けるとバック(R)**、Rで↑を踏み続けるとDに戻る。エンジン音(Web Audio)つき
- 車種: コンパクト／軽自動車／スポーツ／ミニバン／市バス（加速・最高速・ブレーキ・回頭性・目の高さ・エンジン音が車ごとに違う）

## 操作

| | PC | スマホ |
|---|---|---|
| アクセル | ↑ / W | 画面右の GAS |
| ブレーキ（バック） | ↓ / S | 画面右の BRAKE |
| ハンドル | ← → / A D | 画面左の ◀ ▶ |
| ハンドブレーキ | Space | — |
| 視点 / 道路に戻る / 音 | C / R / M | ☰ メニュー |
| 道路の外を走る/走らない（自作ワールド版） | F | ☰ メニュー |
| 建物の実写テクスチャ ON/OFF（自作ワールド版・PC向け） | T | ☰ メニュー |
| 視点の高さ補正 | [ ] | ☰ メニュー |

ゲームパッドも使えます（左スティック=ハンドル、RT/A=アクセル、LT/B=ブレーキ）。

## 自作ワールド版の仕組み（world.html）

- **地形**: 国土地理院「標高タイル(dem_png, ズーム14≒8m)」を読み込み、512m四方のチャンクに分けて地面メッシュを生成。車の周囲だけ生成し、遠いものは破棄。色は標高と傾斜で変化（低地=田畑、高地=森、急斜面=岩）。
- **道路**: OSM から取得した道路を、幅つきの帯(リボン)として地形に貼り付けて描画。幅は `width` > `lanes` > 道路種別の標準値で推定。大きい道路ほど手前に描き、2車線以上の双方向道路には中央線(破線)。
- **橋・高架**: `bridge=yes`／`layer>0` の道路は、両端の地面を結んで中央を持ち上げ、その高さを当たり判定にも登録。橋の上と下の道路は現在の高さで見分ける。
- **坂**: 車の4隅の路面高さから高さ・ピッチ・ロールを計算して車体が傾く。上り坂は減速、下り坂は加速。
- **道路データは同梱済み**: 京都市域（lat 34.88–35.32, lng 135.42–135.88）の道路72,201本と信号2,760か所を `public/roads/`（0.04°四方のパック163個、合計約2.7MB）に収録。読み込み待ちなし・Overpass不要。範囲外は従来どおりOverpassから取得。
- **建物**: 国交省の3D都市モデル **PLATEAU**（京都市・2025年度）の51.4万棟を主に、PLATEAU の範囲外（市外・未整備の場所）は OSM の16.7万棟で補完。合計68.2万棟を `public/buildings/`（0.008°のタイルごとのバイナリ1,238個・約35MB）に同梱。
  - **LOD2 の9.5万棟は屋根・壁の実形状**（切妻・寄棟・段差など）。残りは外形を実測の高さまで押し出す（PLATEAU は全棟に実測の高さあり）。
  - 当たり判定は PLATEAU の地面の外形（LOD2 の GroundSurface > LOD1 の底面）。
  - 種別は PLATEAU の用途コード（業務・商業・住宅・官公庁・文教・工場など）。寺社は OSM の寺社の建物と重なるものを寺社にする。
  - 車の周り約0.9km（スマホは約0.55km）のタイルだけメッシュ化し、遠いものはメッシュもデータも破棄。
- **実写テクスチャ（PC向け・既定OFF、`T` キー）**: PLATEAU の「LOD2 テクスチャ付き」3D Tiles を、車の周り350m・最大4タイルだけ PLATEAU の配信サーバーから直接読む（同梱しない）。
  - 1タイル約3〜16MB、テクスチャは 8192² を 4096² に縮小して GPU メモリを抑える（1タイル約85MB）。
  - 建物ごとに自前の建物と同じ高さに置き直し、テクスチャのある建物だけ自前の建物と差し替える（テクスチャのない建物は自前の色付きのまま）。
  - タイルの一覧は `public/plateau/bldg-tex.json`（9区・952タイル）。
- **衝突**: 車体を前後に並べた円で近似し、建物の外形から押し出す。正面衝突は止まって少し跳ね返り、斜めにかすると壁に沿って向きを変えながら減速。高速でもすり抜けないよう1フレームを最大8分割。衝突音と画面の揺れつき。三人称カメラは建物に埋まらないよう車に寄る。
- **自由走行（既定）**: 道路の外も走れて、建物が壁になる（道路の外は抵抗が大きい）。`F` キー／メニューで「道路の幅からはみ出さない」モードに切替。
- **川・池・水路**: 京都市域の水面ポリゴン1,530と水路(川・運河・小川)5,360本を `public/water/`（約4.7MB）に同梱。水面は地形の高さに貼り付けて描画（川は堤防の高さの平らな面）。水面の外形は当たり判定になり、川・池には入れない。ただし**道路の上（橋・浅瀬）と、橋の上は通れる**。小川(幅の細い水路)は描画のみで通れる。
- **信号**: 同梱の信号2,760か所を、接する道路の向きから「2方向を交互に青(60秒周期: 青25秒→黄3秒→全赤2秒→交差方向…)」で制御。歩行者用など1方向のみの信号は青40秒→黄3秒→赤17秒。信号ごとに周期をずらしてある。支柱と灯器(左=緑/中=黄/右=赤)を車の周り450mだけ描画。
- **交通ルール違反**: 赤信号で停止線(交差点の中心の6.5m手前)を越える、一方通行を1.5秒以上逆走すると、警告音・画面メッセージ・「違反」カウンタが増える（衝突のように物理的には止めない）。黄色・停止線の手前で止まった場合・曲がる車は対象外。逆走は周りの道路が全て一方通行で逆向きの時だけ（双方向の道路との交差点では出ない）。
- **一方通行**: 路面に矢印（24mごと）。`oneway=-1` は点の並びを反転して扱う。ロータリーは一方通行扱い。
- **未実装（次の候補）**: 他の車・歩行者（交通）、一方通行や信号を物理的に強制するモード、夜間・天候。

## 道路データの再生成（OSM → public/roads/）

OSM の更新を取り込みたい時だけ実行（普段は不要）。

```bash
pip install osmium
curl -o kansai.osm.pbf https://download.openstreetmap.fr/extracts/asia/japan/kansai-latest.osm.pbf   # 約400MB
python3 scripts/build-roads.py kansai.osm.pbf public/roads                                           # 約30秒
```

建物は PLATEAU の CityGML と同じPBFから生成（約10分・メモリ約4GB）:

```bash
pip install lxml mapbox-earcut numpy
python3 scripts/fetch-plateau.py plateau-bldg            # PLATEAU 建物の CityGML だけ取得（約370MB。ZIP 2.7GB 全体は落とさない）
python3 scripts/build-buildings.py kansai.osm.pbf public/buildings plateau-bldg
python3 scripts/build-plateau-tex.py public/plateau/bldg-tex.json   # 実写テクスチャのタイル一覧（PLATEAU のカタログから）
```

`plateau-bldg` を省略すると OSM だけで作る。

水面も同様（約40秒）:

```bash
python3 scripts/build-water.py kansai.osm.pbf public/water
```

- 対象範囲は `scripts/build-roads.py` / `scripts/build-buildings.py` / `scripts/build-water.py` の `BBOX`。タイル格子は `src/roads.ts` の `TILE_DEG` と一致させること。
- 道路の種別・取得条件（private/駐車場通路を除外）は従来のOverpassクエリと同じ。
- データ: © OpenStreetMap contributors（ODbL）、3D都市モデル（Project PLATEAU）京都市（国土交通省、商用含め無償・出典表示）。

## 動かし方

```bash
npm install --include=dev
npm run dev        # http://localhost:5173 （同じWi-Fiのスマホからも開ける）
npm test           # 道路スナップ・車の物理の単体テスト
npm run build      # dist/ に静的ファイルを出力
```

APIキーは `.env` の `VITE_GOOGLE_MAPS_API_KEY=...` に書くか、未設定なら起動時の入力欄に貼る（そのブラウザの localStorage にのみ保存）。

## APIキーの取得と「無料で収める」設定

1. [Google Cloud Console](https://console.cloud.google.com/) でプロジェクトを作成し、請求先アカウントを紐づける（3D マップは請求先の登録が必要）。
2. 「APIとサービス」→「ライブラリ」で **Maps JavaScript API だけ**を有効化（他は不要。Places/Geocoding/Elevation は使っていない）。
3. 「認証情報」→ APIキーを作成し、**制限**を設定:
   - アプリケーションの制限: HTTP リファラー（`http://localhost:5173/*` と公開URL `https://あなたのドメイン/*`）
   - API の制限: Maps JavaScript API
4. **上限を設定**（誤課金防止）:
   - 「割り当て(Quotas)」→ Maps JavaScript API の **Map loads の1日あたり上限**を小さく（例: 100/日 ≒ 月3,000回）
   - 「お支払い」→「予算とアラート」で予算を ¥1 などに設定し、通知を有効化

### 課金の仕組み
- 3D マップは SKU「Immersive Maps」（Pro）で、**ページを読み込んで3Dマップを表示するたびに1回**カウント。走行・視点移動では増えない。
- Pro カテゴリは月5,000回まで無料（[公式の料金表](https://developers.google.com/maps/billing-and-pricing/pricing)で最新を確認）。個人＋友達数人で遊ぶ範囲ならまず収まる。
- 節約のコツ: ページをむやみに再読み込みしない／ゲーム内の地点切替は再読み込みせず `startAt()` で行う（実装済み）。

## 構成

| ファイル | 役割 |
|---|---|
| `src/main.ts` | （Google版）Maps 読み込み、追従カメラ、車モデル更新、HUD、メインループ |
| `src/world-main.ts` | （自作ワールド版）three.js のゲームループ、カメラ、車の傾き |
| `src/world.ts` | 地形チャンク・道路メッシュ・空の生成 |
| `src/terrain.ts` | 国土地理院の標高タイル読み込みと標高取得 |
| `src/bridge.ts` | 橋・高架の路面高さ |
| `src/buildings.ts` | 建物データのデコード、当たり判定（空間グリッド＋円と多角形） |
| `src/world-buildings.ts` | 建物メッシュの生成（LOD2 の実形状／外形の押し出し）・読み込み/破棄 |
| `src/world-plateau-tex.ts` | 実写テクスチャの建物（PLATEAU 3D Tiles の読み込み・座標変換・差し替え） |
| `src/packs.ts` | 同梱データ(パック)の共通読み込み |
| `scripts/build-buildings.py` | PLATEAU の CityGML ＋ OSM の PBF から `public/buildings/` を生成 |
| `scripts/fetch-plateau.py` | PLATEAU の CityGML から建物ファイルだけ取得 |
| `scripts/build-plateau-tex.py` | 実写テクスチャのタイル一覧を生成 |
| `scripts/survey-osm.py` / `docs/survey-realism.md` | 街のリアル化に向けたデータ調査 |
| `scripts/build-water.py` | OSMのPBFから `public/water/` を生成 |
| `src/water.ts` / `src/world-water.ts` | 水面データのデコード／水面・水路メッシュと当たり判定 |
| `src/signals.ts` | 信号の周期・向きの決定・赤信号の通過判定・逆走判定 |
| `src/world-signals.ts` | 信号機（支柱・灯器・ランプ）の描画 |
| `src/ribbon.ts` | 道路・水路・路面標示の帯メッシュ |
| `src/roads.ts` | 同梱の道路データ(優先)／Overpass(範囲外)から3x3タイル先読み、空間グリッドで最近傍道路検索 |
| `scripts/build-roads.py` | OSMのPBFから `public/roads/` を生成 |
| `src/vehicle.ts` | 運転物理（ペダル・AT・ステアリング）＋道路幅への押し戻し |
| `src/cars.ts` | **車種の定義**（性能・視点位置・音）。ここに足せば車が増える |
| `src/audio.ts` | エンジン音 |
| `src/input.ts` | キーボード／タッチ／ゲームパッド |
| `src/elevation.ts` | 国土地理院の標高取得（25m移動ごと） |
| `src/spots.ts` | 京都のスタート地点 |

## 車を増やす方法
1. 車の 3D モデルを `public/cars/xxx.glb` に置く（glTF 2.0・拡張機能なしのPBRのみ・Y-up・前方=+Z・単位m。Maps 3D の制約）。
   仮の箱型の車なら `scripts/make-car-glb.mjs` の `DEFS` に寸法・色を足して `npm run make-car`。
2. `src/cars.ts` の `CARS` に1件追加（`model` にパス、性能値、`eye`＝運転席の目の位置、`engine`＝音）。
3. 画面の「車種」メニューに自動で出る。

## 実機で確認が必要な点（未検証）
実際の Google 3D マップは API キーがないと自動テストできず、擬似マップでのみ動作確認済み。

- **車の向き**: `Model3DElement` の座標系に合わせ、画面の「車の向き調整」ボタンで 1/8〜8/8 を切り替え、車が地面に立って進行方向を向く組を選ぶ（選択は保存される。`?o=3` のようにURLでも指定可）。
- 標高オフセット: カメラが地面に埋まる/浮く場合は `src/main.ts` の `groundSmooth + 1.5` を調整。
- 京都市の境界（市域外に出られない制限）は未実装。
- **建物の描画の重さ（スマホ）**: LOD2 で三角形が増えた（市役所周辺で画面内約80万）。スマホ実機で重ければ、範囲(0.55km)を狭めるか、遠くの LOD2 を箱に戻す軽量化が必要。
- **実写テクスチャ**: GPU メモリを約350MB使う。内蔵GPUのPCやスマホでは重い・落ちる可能性がある（既定OFF）。PLATEAU の配信サーバーのURLが変わったら `scripts/build-plateau-tex.py` で一覧を作り直す。
- 京都市域外は、公開のOverpassサーバーから走りながら取得する（複数ミラーを順に試す。混雑時は遅い）。

## 次の候補
友達との同時プレイ（PartyKit 等で位置を同期）、タイムアタック／チェックポイント、公開（GitHub Pages / Cloudflare Pages）。
