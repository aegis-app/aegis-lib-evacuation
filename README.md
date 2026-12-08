# aegis-lib-evacuation

避難情報 (都道府県防災ポータル + Yahoo!天気・災害フォールバック) の
取り込みライブラリ。Aegis ハブ (aegis-alert-system) の
`src/sources/evacuation.ts` / `src/convert/evacuation.ts` から分離した
種別ライブラリ (判断記録 10 / 12 の種別)。

- 変換 (`convert`): 公式ポータルの一覧 (Salesforce 共通基盤 /
  宮城県)・詳細 (本文形式 / dl 形式 / 表形式)・埼玉県の地域別
  JSON・Yahoo!天気・災害の県別ページの構造化解釈
- 巡回 (`source`): `EvacuationSource` (公式ポータル6県) と
  `YahooEvacuationSource` (公式未対応41県) が市区町村ごとの下書き
  (EvacuationDraft) と、健全に取得できた県の集合 (fetchedScopes)
  を返す。取得に失敗した県・形式を認識できない県は fetchedScopes
  から外し、前回状態を保持させる (障害や形式変更を「全解除」と
  誤認しない)
- 🛡️ 構造の番人 (判断記録 37): 一覧・JSON の形式を認識できない
  応答は変換器が例外にする。「成功・0件」に倒して発令中の
  市区町村を誤って解除扱いにすることはない
- 型 (`types`): `EvacuationEvent` / `EvacuationDraft` /
  `EvacuationDistrict` (封筒 `A2sEventBase` は aegis-lib-core が正)

依存: `aegis-lib-core` (ログ・エラー展開・User-Agent)

Python 版: 兄弟リポジトリ `aegis-lib-evacuation-py` (同じ
フィクスチャを契約として、出力の一致を契約テストで固定している。
二言語方針は `https://github.com/aegis-app/aegis-lib-core/blob/main/SPLIT-PLAN.md` 参照)

## 使い方

```ts
import { EvacuationSource, YahooEvacuationSource } from "aegis-lib-evacuation";

const portal = await new EvacuationSource().fetchSnapshot();
const yahoo = await new YahooEvacuationSource().fetchSnapshot();
for (const draft of [...portal.drafts, ...yahoo.drafts]) {
  console.log(draft.prefName, draft.cityName, draft.maxLevel);
}
```

```python
# Python 版 (aegis-lib-evacuation-py)
from aegis_lib_evacuation import EvacuationSource, YahooEvacuationSource

portal = EvacuationSource().fetch_snapshot()
yahoo = YahooEvacuationSource().fetch_snapshot()
for draft in portal.drafts + yahoo.drafts:
    print(draft.pref_name, draft.city_name, draft.max_level)
```

## テスト

```sh
npm test   # tsc ビルド + node --test (38件、実フィクスチャ使用)
```

📌 ハブ側の `applyEvacuationSnapshot` (ストアの有効集合
セマンティクス) のテストはハブに残る (SPLIT-PLAN §5)。
