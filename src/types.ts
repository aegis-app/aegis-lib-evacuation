// ==========================================
// 🏃 避難情報のイベント型
// ==========================================
// 📌 ハブの types.ts から分離 (判断記録 10 / 12 の種別)。封筒
// (A2sEventBase) は aegis-lib-core が正で、本ファイルは避難情報
// 固有の形だけを持つ
import type { A2sEventBase } from "aegis-lib-core";

// ------------------------------------------
// 🏃 避難情報 (都道府県防災ポータル)
// ------------------------------------------
// 📌 避難情報は市区町村長が発令するもので、気象庁防災情報XML には
// 含まれず、Lアラート (FMMC) も承認制で公開 API が無い。そのため
// 公式の都道府県防災ポータルから現在状態を取得する (判断記録 10)。
// 第1期の対象は Salesforce 共通基盤の5県 (群馬・宮城・千葉・神奈川・
// 長野) と、独自 CMS で JSON ビューを公開する埼玉県。第3期は公式
// 未対応県を受け皿として Yahoo!天気・災害から取り込む (official:
// false で区別。判断記録 12)。
// 📌 同一視キーは "evacuation:<都道府県コード2桁>:<市区町村コード
// または市区町村名>"。JIS コードは埼玉県 (JSON がコードを持つ) のみ
// 付き、他県のポータルはコードを出さないため市区町村名で同一視する。
// 📌 warning / heat と同じ有効集合型で、ストアは発令中の市区町村だけ
// を保持する (保持モデルは store.ts の applyEvacuationSnapshot を
// 参照)。スコープは都道府県コード。ポータルは「現在の状態」しか
// 出さないため、発令一覧から消えた市区町村は解除として1回だけ配信
// される (status: "lifted" の配信専用イベント)。
export interface EvacuationDistrict {
  // 📍 地区名 (ポータル表記。市区町村名の接頭辞は取り除いてある)
  name: string;
  // 📌 区分名 (緊急安全確保 / 避難指示 / 高齢者等避難 など原表記)
  category: string;
  // ⚠️ 警戒レベル (3=高齢者等避難 / 4=避難指示 / 5=緊急安全確保)。
  // ページに明記があればその値、無ければ区分名から導出する。どちら
  // でも決まらない場合は null
  level: number | null;
  // 📌 この地区の状態 (発令中 / 解除済み)
  status: "issued" | "lifted";
  // 🕐 この地区の発令・解除日時 (JST 表記 "2026/11/05 08:00")。
  // ポータルに無い場合は null
  issuedAt: string | null;
  // 👥 対象世帯数。ポータルが数値を出さない場合は null
  households: number | null;
  // 👥 対象人数。ポータルが数値を出さない場合は null
  people: number | null;
}

export interface EvacuationEvent extends A2sEventBase {
  kind: "evacuation";
  // 📍 都道府県コード (JIS X 0401 の2桁、例 "12")
  prefCode: string;
  // 📍 都道府県名 (例 "千葉県")
  prefName: string;
  // 📍 市区町村コード (JIS X 0402 の5桁)。ポータルがコードを出さ
  // ない県では "" (同一視キーは市区町村名になる)
  cityCode: string;
  // 📍 市区町村名 (例 "市原市"。宮城県は区単位 "仙台市宮城野区")
  cityName: string;
  // 📌 全体状態。ストアに保持されるのは常に "issued" で、"lifted"
  // は applyEvacuationSnapshot が配信専用に生成する
  status: "issued" | "lifted";
  // ⚠️ 発令中の地区の最大警戒レベル。レベルが読み取れない場合は
  // null (解除イベントでも null)
  maxLevel: number | null;
  // 📰 災害名・見出し (例 "令和8年台風第25号")。ポータルに無い
  // 場合は ""
  headline: string;
  // 🕐 最新の発表日時 (JST 表記)。代表時刻 time と同じ値
  announcedAt: string | null;
  // 🕐 代表時刻 (= announcedAt)。不明な場合は ""
  time: string;
  // 📋 地区別の内訳。埼玉県 (JSON ビューには地区情報が無い) では
  // 空配列になる
  districts: EvacuationDistrict[];
  // 👥 対象世帯数の合計 (詳細ページの総数)。読み取れない場合は null
  totalHouseholds: number | null;
  // 👥 対象人数の合計 (詳細ページの総数)。読み取れない場合は null
  totalPeople: number | null;
  // ✅ 公式ポータル由来であることの標識。公式ポータル経由
  // (evac-portal) は true、Yahoo!天気・災害経由 (evac-yahoo) は
  // false。クライアントは false の場合に非公式である旨を表示する
  official: boolean;
  // 🔗 参照した詳細ページ (埼玉県は JSON ビュー) の URL。Yahoo
  // 経由では県別一覧ページの URL
  sourceUrl: string;
}

export type EvacuationDraft = Omit<EvacuationEvent, "id" | "source" | "sources" | "receivedAt" | "updatedAt">;
