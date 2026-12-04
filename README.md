# 京都ドライブ

京都市を、PC・スマホのブラウザで**運転席視点（一人称）で運転**できる個人／友達向けWEBゲーム（プロトタイプ）。描画の違う2つの版が入っています。

| | 開き方 | 見た目 | 費用 |
|---|---|---|---|
| **自作ワールド版**（地形＋道路） | `/world.html` | 国土地理院の標高で作った地形と、OSMの道路。ゲーム風 | **完全無料・APIキー不要** |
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
| 視点の高さ補正 | [ ] | ☰ メニュー |

ゲームパッドも使えます（左スティック=ハンドル、RT/A=アクセル、LT/B=ブレーキ）。

## 自作ワールド版の仕組み（world.html）

- **地形**: 国土地理院「標高タイル(dem_png, ズーム14≒8m)」を読み込み、512m四方のチャンクに分けて地面メッシュを生成。車の周囲だけ生成し、遠いものは破棄。色は標高と傾斜で変化（低地=田畑、高地=森、急斜面=岩）。
- **道路**: OSM から取得した道路を、幅つきの帯(リボン)として地形に貼り付けて描画。幅は `width` > `lanes` > 道路種別の標準値で推定。大きい道路ほど手前に描き、2車線以上の双方向道路には中央線(破線)。
- **橋・高架**: `bridge=yes`／`layer>0` の道路は、両端の地面を結んで中央を持ち上げ、その高さを当たり判定にも登録。橋の上と下の道路は現在の高さで見分ける。
- **坂**: 車の4隅の路面高さから高さ・ピッチ・ロールを計算して車体が傾く。上り坂は減速、下り坂は加速。
- **道路データは同梱済み**: 京都市域（lat 34.88–35.32, lng 135.42–135.88）の道路72,201本と信号2,760か所を `public/roads/`（0.04°四方のパック163個、合計約2.7MB）に収録。読み込み待ちなし・Overpass不要。範囲外は従来どおりOverpassから取得。
- **建物**: 京都市域の建物68.2万棟（OSM）を `public/buildings/`（バイナリ、パック119個・約10MB）に同梱。車の周り約0.9km（スマホは約0.55km）のタイルだけメッシュ化し、遠いものは破棄。窓のテクスチャと種別ごとの色（住宅・商業・寺社・工場・小屋・公共）。高さは `height` > `building:levels` > 種別と床面積からの推定（タグ付きは約5%）。
- **衝突**: 車体を前後に並べた円で近似し、建物の外形から押し出す。正面衝突は止まって少し跳ね返り、斜めにかすると壁に沿って向きを変えながら減速。高速でもすり抜けないよう1フレームを最大8分割。衝突音と画面の揺れつき。三人称カメラは建物に埋まらないよう車に寄る。
- **自由走行（既定）**: 道路の外も走れて、建物が壁になる（道路の外は抵抗が大きい）。`F` キー／メニューで「道路の幅からはみ出さない」モードに切替。
- **未実装（次の候補）**: 川・水面、信号・一方通行の強制、屋根の形（今は平ら）。

## 道路データの再生成（OSM → public/roads/）

OSM の更新を取り込みたい時だけ実行（普段は不要）。

```bash
pip install osmium
curl -o kansai.osm.pbf https://download.openstreetmap.fr/extracts/asia/japan/kansai-latest.osm.pbf   # 約400MB
python3 scripts/build-roads.py kansai.osm.pbf public/roads                                           # 約30秒
```

建物も同じPBFから生成（約2分）:

```bash
python3 scripts/build-buildings.py kansai.osm.pbf public/buildings
```

- 対象範囲は `scripts/build-roads.py` / `scripts/build-buildings.py` の `BBOX`。タイル格子は `src/roads.ts` の `TILE_DEG` と一致させること。
- 道路の種別・取得条件（private/駐車場通路を除外）は従来のOverpassクエリと同じ。
- データ: © OpenStreetMap contributors（ODbL）。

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
| `src/world-buildings.ts` | 建物メッシュの生成・読み込み/破棄 |
| `src/packs.ts` | 同梱データ(パック)の共通読み込み |
| `scripts/build-buildings.py` | OSMのPBFから `public/buildings/` を生成 |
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
- 京都市域外は、公開のOverpassサーバーから走りながら取得する（複数ミラーを順に試す。混雑時は遅い）。

## 次の候補
友達との同時プレイ（PartyKit 等で位置を同期）、タイムアタック／チェックポイント、公開（GitHub Pages / Cloudflare Pages）。
