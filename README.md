# 京都ドライブ

Google Maps 3D（`Map3DElement`）の京都市を、PC・スマホのブラウザで運転できる個人／友達向けWEBゲーム（プロトタイプ）。

- 背景: Google Maps JavaScript API の 3D マップ（フォトリアルな京都市街）
- 道路: OpenStreetMap（Overpass API・無料）。道路の幅の内側にだけ走れる
- 標高: 国土地理院 標高API（無料）。カメラの高さ合わせに使用
- 車: `public/car.glb`（`npm run make-car` で再生成できる低ポリ車）
- 操作: PC = 矢印/WASD・Space(ハンドブレーキ)・C(視点)・R(道路に戻る) ／ スマホ = 画面の ◀ ▶ GO B ボタン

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
| `src/main.ts` | Maps 読み込み、追従カメラ、車モデル更新、HUD、メインループ |
| `src/roads.ts` | Overpass から3x3タイル先読み、Cache API に保存、空間グリッドで最近傍道路検索 |
| `src/vehicle.ts` | 自転車モデルの運転物理＋道路幅への押し戻し |
| `src/input.ts` | キーボード／タッチ／ゲームパッド |
| `src/elevation.ts` | 国土地理院の標高取得（25m移動ごと） |
| `src/spots.ts` | 京都のスタート地点 |

## 実機で確認が必要な点（未検証）
実際の Google 3D マップは API キーがないと自動テストできず、擬似マップでのみ動作確認済み。

- **車の向き**: `Model3DElement` の座標系に合わせ、画面の「車の向き調整」ボタンで 1/8〜8/8 を切り替え、車が地面に立って進行方向を向く組を選ぶ（選択は保存される。`?o=3` のようにURLでも指定可）。
- 標高オフセット: カメラが地面に埋まる/浮く場合は `src/main.ts` の `groundSmooth + 1.5` を調整。
- 京都市の境界（市域外に出られない制限）は未実装。

## 次の候補
友達との同時プレイ（PartyKit 等で位置を同期）、タイムアタック／チェックポイント、公開（GitHub Pages / Cloudflare Pages）。
