// ==========================================
// 🏃 避難情報 (都道府県防災ポータル) の取り込み
// ==========================================
// 📌 避難情報は市区町村長が発令し、気象庁防災情報XML には含まれ
// ない。Lアラート (FMMC) は承認制で公開 API が無いため、第1期は
// 公式の都道府県防災ポータルから現在状態を取得する (判断記録 10)。
// 第3期は公式未対応県の受け皿として Yahoo!天気・災害も巡回する
// (非公式フォールバック、判断記録 12)。変換は
// convert/evacuation.ts が担い、本ファイルは巡回だけを行う。
// 📌 ポータルは「現在の状態」しか出さない電文ストリームではない
// ため、作法は有効集合型 (warning / heat と同じ):
// - 県ごとに一覧を取得し、市区町村ごとの最新発表だけを残す
// - 最新発表が発令の市区町村は詳細ページを取り、地区別内訳を付ける
//   (詳細は発表単位でキャッシュし、同じ発表を取り直さない)
// - 一覧の取得に失敗した県は fetchedScopes から外し、前回状態を
//   保持する (障害で全解除に見せないため)。詳細の取得に失敗した
//   場合はキャッシュ済みの詳細か、一覧だけの情報で下書きを作る
// - 発令一覧から消えた市区町村の解除化はストア側
//   (applyEvacuationSnapshot) が担う
import { USER_AGENT, describeError, logWarn } from "aegis-lib-core";
import {
  collapseLatestByCity,
  parseEvacDetailA,
  parseEvacDetailB,
  parseEvacDetailC,
  parseMiyagiHistoryList,
  parseSaitamaAreaJson,
  parseSalesforceHistoryList,
  parseYahooEvacuationList,
  type EvacDetail,
  type EvacListEntry,
} from "./convert.js";
import type { EvacuationDraft } from "./types.js";

// 🌐 ページをテキストで取得する
async function fetchTextDefault(url: string): Promise<string> {
  const res = await fetch(url, {
    headers: { "User-Agent": USER_AGENT },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`防災ポータルが ${res.status} を返しました (${url})`);
  return new TextDecoder("utf-8").decode(await res.arrayBuffer());
}

// 🗾 対象県の設定。listKind が一覧の形式、detailKind が詳細ページの
// 形式 (convert/evacuation.ts の各パーサに対応)
export interface EvacPrefectureConfig {
  // 🔖 識別子 (ログ・キャッシュキー用)
  slug: string;
  // 📍 都道府県コード (JIS X 0401 の2桁)
  prefCode: string;
  // 📍 都道府県名
  prefName: string;
  // 🌐 ポータルのベース URL
  baseUrl: string;
  listKind: "salesforce-history" | "miyagi-history" | "saitama-json";
  detailKind: "A" | "B" | "C" | null;
}

// 🗾 第1期の対象県 (公式ポータルで機械可読な現在状態が取れる県)
export const EVAC_PREFECTURES: readonly EvacPrefectureConfig[] = [
  {
    slug: "gunma",
    prefCode: "10",
    prefName: "群馬県",
    baseUrl: "https://pref-gunma-bousai.my.salesforce-sites.com",
    listKind: "salesforce-history",
    detailKind: "A",
  },
  {
    slug: "saitama",
    prefCode: "11",
    prefName: "埼玉県",
    baseUrl: "https://www.pref.saitama.lg.jp",
    listKind: "saitama-json",
    detailKind: null,
  },
  {
    slug: "miyagi",
    prefCode: "04",
    prefName: "宮城県",
    baseUrl: "https://miyagi-bousai.my.salesforce-sites.com",
    listKind: "miyagi-history",
    detailKind: "B",
  },
  {
    slug: "chiba",
    prefCode: "12",
    prefName: "千葉県",
    baseUrl: "https://www.bousai.pref.chiba.lg.jp",
    listKind: "salesforce-history",
    detailKind: "A",
  },
  {
    slug: "kanagawa",
    prefCode: "14",
    prefName: "神奈川県",
    baseUrl: "https://www.bousai.pref.kanagawa.jp",
    listKind: "salesforce-history",
    detailKind: "A",
  },
  {
    slug: "nagano",
    prefCode: "20",
    prefName: "長野県",
    baseUrl: "https://nagano-pref-bousai.my.salesforce-sites.com",
    listKind: "salesforce-history",
    detailKind: "C",
  },
];

// 🗾 埼玉の地域別 JSON の地域キー (県ポータルの area.js が定義する
// 10地域。ファイル名は evacuation_<地域>_area.json)
const SAITAMA_AREAS: readonly string[] = [
  "saitama",
  "nanbu",
  "nanseibu",
  "tobu",
  "kenou",
  "kawagoehiki",
  "seibu",
  "tone",
  "hokubu",
  "chichibu",
];

// 🗾 埼玉の市区町村コード (6桁) → 市区町村名。県ポータルの
// 避難情報欄が持つ全63市区町村の一覧 (2026-11-30 取得) から起こした
// 対応表で、JSON ビューが名前を返さない場合の補完に使う
const SAITAMA_CITY_NAMES: Readonly<Record<string, string>> = {
  "111007": "さいたま市",
  "112011": "川越市",
  "112020": "熊谷市",
  "112038": "川口市",
  "112062": "行田市",
  "112071": "秩父市",
  "112089": "所沢市",
  "112097": "飯能市",
  "112101": "加須市",
  "112119": "本庄市",
  "112127": "東松山市",
  "112143": "春日部市",
  "112151": "狭山市",
  "112160": "羽生市",
  "112178": "鴻巣市",
  "112186": "深谷市",
  "112194": "上尾市",
  "112216": "草加市",
  "112224": "越谷市",
  "112232": "蕨市",
  "112241": "戸田市",
  "112259": "入間市",
  "112275": "朝霞市",
  "112283": "志木市",
  "112291": "和光市",
  "112305": "新座市",
  "112313": "桶川市",
  "112321": "久喜市",
  "112330": "北本市",
  "112348": "八潮市",
  "112356": "富士見市",
  "112372": "三郷市",
  "112381": "蓮田市",
  "112399": "坂戸市",
  "112402": "幸手市",
  "112411": "鶴ヶ島市",
  "112429": "日高市",
  "112437": "吉川市",
  "112453": "ふじみ野市",
  "112461": "白岡市",
  "113018": "伊奈町",
  "113247": "三芳町",
  "113263": "毛呂山町",
  "113271": "越生町",
  "113417": "滑川町",
  "113425": "嵐山町",
  "113433": "小川町",
  "113468": "川島町",
  "113476": "吉見町",
  "113484": "鳩山町",
  "113492": "ときがわ町",
  "113611": "横瀬町",
  "113620": "皆野町",
  "113638": "長瀞町",
  "113654": "小鹿野町",
  "113697": "東秩父村",
  "113816": "美里町",
  "113832": "神川町",
  "113859": "上里町",
  "114081": "寄居町",
  "114421": "宮代町",
  "114642": "杉戸町",
  "114651": "松伏町",
};

// 📸 避難情報スナップショット (下書き + 取得に成功した県スコープ)
export interface EvacSnapshot {
  drafts: EvacuationDraft[];
  // 📍 取得に成功した都道府県コード。ここに無い県は差分対象外
  fetchedScopes: string[];
}

// 🕐 JST の年月 (期間またぎ判定用)
function jstYearMonth(now: Date): { year: number; month: number } {
  const jst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  return { year: jst.getUTCFullYear(), month: jst.getUTCMonth() + 1 };
}

// 📋 Salesforce 一覧の対象年度 (年度 = 4月始まり)。年度が切り替わった
// 直後の4月は、前年度の一覧も併せて取る (3月末の発令が年度一覧から
// 消えて誤って解除扱いになるのを防ぐ)
export function salesforceListYears(now: Date): number[] {
  const { year, month } = jstYearMonth(now);
  const fy = month < 4 ? year - 1 : year;
  return month === 4 ? [fy, fy - 1] : [fy];
}

// 📋 宮城一覧の対象暦年。年が切り替わった直後の1月は前年も併せて取る
export function miyagiListYears(now: Date): number[] {
  const { year, month } = jstYearMonth(now);
  return month === 1 ? [year, year - 1] : [year];
}

// 🏃 避難情報ソース。詳細ページのキャッシュ (発表単位) を保持する
export class EvacuationSource {
  private readonly fetchText: (url: string) => Promise<string>;
  private readonly prefectures: readonly EvacPrefectureConfig[];
  private readonly now: () => Date;
  // 🗂️ 詳細ページのキャッシュ (キー: 県 slug + 詳細パス)
  private readonly detailCache = new Map<string, EvacDetail>();

  constructor(options: {
    fetchText?: (url: string) => Promise<string>;
    prefectures?: readonly EvacPrefectureConfig[];
    now?: () => Date;
  } = {}) {
    this.fetchText = options.fetchText ?? fetchTextDefault;
    this.prefectures = options.prefectures ?? EVAC_PREFECTURES;
    this.now = options.now ?? (() => new Date());
  }

  // 📸 全県を巡回してスナップショットを作る。県単位の失敗は
  // fetchedScopes から外すだけで、例外にはしない
  async fetchSnapshot(): Promise<EvacSnapshot> {
    const drafts: EvacuationDraft[] = [];
    const fetchedScopes: string[] = [];
    for (const pref of this.prefectures) {
      try {
        const prefDrafts =
          pref.listKind === "saitama-json"
            ? await this.fetchSaitama(pref)
            : await this.fetchSalesforcePref(pref);
        drafts.push(...prefDrafts);
        fetchedScopes.push(pref.prefCode);
      } catch (err) {
        logWarn(
          `避難情報 (${pref.prefName}) の取得に失敗しました。前回状態を保持します: ${describeError(err)}`,
          "evacuation",
        );
      }
    }
    return { drafts, fetchedScopes };
  }

  // 📋 Salesforce 系 (群馬・千葉・神奈川・長野・宮城) の1県分
  private async fetchSalesforcePref(pref: EvacPrefectureConfig): Promise<EvacuationDraft[]> {
    const now = this.now();
    const entries: EvacListEntry[] = [];
    if (pref.listKind === "miyagi-history") {
      for (const year of miyagiListYears(now)) {
        const url = `${pref.baseUrl}/P_PUB_VF_HinanList?searchyear=${year}&kind=hinankankoku`;
        entries.push(...parseMiyagiHistoryList(await this.fetchText(url)));
      }
    } else {
      for (const fy of salesforceListYears(now)) {
        const url = `${pref.baseUrl}/K_PUB_VF_HinanKankokuList?searchyear=${fy}`;
        entries.push(...parseSalesforceHistoryList(await this.fetchText(url)));
      }
    }
    const drafts: EvacuationDraft[] = [];
    for (const entry of collapseLatestByCity(entries)) {
      if (entry.status !== "issued") continue; // 最新が解除なら発令なし
      drafts.push(await this.buildDraft(pref, entry));
    }
    return drafts;
  }

  // 📄 発令中の1市区町村分の下書きを作る。詳細ページは発表単位で
  // キャッシュし、取得に失敗したらキャッシュか一覧情報だけで作る
  private async buildDraft(
    pref: EvacPrefectureConfig,
    entry: EvacListEntry,
  ): Promise<EvacuationDraft> {
    const detailUrl = new URL(entry.detailPath, pref.baseUrl).toString();
    const cacheKey = `${pref.slug}:${entry.detailPath}`;
    let detail = this.detailCache.get(cacheKey) ?? null;
    if (!detail && pref.detailKind !== null) {
      try {
        const html = await this.fetchText(detailUrl);
        detail =
          pref.detailKind === "A"
            ? parseEvacDetailA(html)
            : pref.detailKind === "B"
              ? parseEvacDetailB(html)
              : parseEvacDetailC(html);
        if (detail) this.detailCache.set(cacheKey, detail);
      } catch {
        // 📌 詳細が取れなくても市区町村の発令自体は一覧で確定して
        // いるため、一覧情報だけの下書きに倒す (解除にはしない)
        detail = null;
      }
    }
    const districts = detail?.districts ?? [];
    const issuedLevels = districts
      .filter((d) => d.status === "issued")
      .map((d) => d.level)
      .filter((l): l is number => l !== null);
    return {
      kind: "evacuation",
      key: `evacuation:${pref.prefCode}:${entry.cityName}`,
      prefCode: pref.prefCode,
      prefName: pref.prefName,
      cityCode: "",
      cityName: entry.cityName,
      status: "issued",
      maxLevel: issuedLevels.length > 0 ? Math.max(...issuedLevels) : null,
      headline: detail?.headline || entry.headline,
      announcedAt: detail?.announcedAt ?? entry.announcedAt,
      time: detail?.announcedAt ?? entry.announcedAt,
      districts,
      totalHouseholds: detail?.totalHouseholds ?? null,
      totalPeople: detail?.totalPeople ?? null,
      official: true,
      sourceUrl: detailUrl,
    };
  }

  // 🗾 埼玉県分。地域別 JSON を全て取得できた場合だけ県として成立
  // させる (一部地域の失敗で、その地域の発令中市区町村を誤って
  // 解除扱いにしないため)
  private async fetchSaitama(pref: EvacPrefectureConfig): Promise<EvacuationDraft[]> {
    // 📍 市区町村コード6桁 → 最新の発表 (地域をまたいで集約する)
    const latestByCity = new Map<string, { segment: string; issuedAt: string | null; cityName: string | null }>();
    for (const area of SAITAMA_AREAS) {
      const url = `${pref.baseUrl}/json-files/bousai_view/evacuation_${area}_area.json`;
      const issuances = parseSaitamaAreaJson(await this.fetchText(url));
      for (const iss of issuances) {
        const cur = latestByCity.get(iss.cityCode6);
        if (!cur || (iss.issuedAt ?? "") >= (cur.issuedAt ?? "")) {
          latestByCity.set(iss.cityCode6, {
            segment: iss.segment,
            issuedAt: iss.issuedAt,
            cityName: iss.cityName,
          });
        }
      }
    }
    const drafts: EvacuationDraft[] = [];
    for (const [code6, latest] of latestByCity) {
      // 📌 最新の区分が発令系 (発令 / 発令、一部解除) の市区町村だけ
      // が発令中。解除が最新なら発令なし
      if (latest.segment !== "発令" && latest.segment !== "発令、一部解除") continue;
      const cityCode = code6.slice(0, 5);
      const cityName = latest.cityName ?? SAITAMA_CITY_NAMES[code6] ?? code6;
      drafts.push({
        kind: "evacuation",
        key: `evacuation:${pref.prefCode}:${cityCode}`,
        prefCode: pref.prefCode,
        prefName: pref.prefName,
        cityCode,
        cityName,
        status: "issued",
        // 📌 JSON ビューには警戒レベル・地区別内訳が含まれない
        maxLevel: null,
        headline: "",
        announcedAt: latest.issuedAt,
        time: latest.issuedAt ?? "",
        districts: [],
        totalHouseholds: null,
        totalPeople: null,
        official: true,
        // 🔗 JSON ビュー自体は表示用データのため、参照先は県ポータル
        // の避難情報一覧 (トップの避難情報欄) を指す
        sourceUrl: `${pref.baseUrl}/theme/anzen/index.html`,
      });
    }
    return drafts;
  }
}

// ------------------------------------------
// 🌐 Yahoo!天気・災害 (第3期の非公式フォールバック)
// ------------------------------------------

// 🗾 全都道府県 (JIS X 0401 のコード順)
export const ALL_PREFECTURES: readonly { prefCode: string; prefName: string }[] = [
  { prefCode: "01", prefName: "北海道" },
  { prefCode: "02", prefName: "青森県" },
  { prefCode: "03", prefName: "岩手県" },
  { prefCode: "04", prefName: "宮城県" },
  { prefCode: "05", prefName: "秋田県" },
  { prefCode: "06", prefName: "山形県" },
  { prefCode: "07", prefName: "福島県" },
  { prefCode: "08", prefName: "茨城県" },
  { prefCode: "09", prefName: "栃木県" },
  { prefCode: "10", prefName: "群馬県" },
  { prefCode: "11", prefName: "埼玉県" },
  { prefCode: "12", prefName: "千葉県" },
  { prefCode: "13", prefName: "東京都" },
  { prefCode: "14", prefName: "神奈川県" },
  { prefCode: "15", prefName: "新潟県" },
  { prefCode: "16", prefName: "富山県" },
  { prefCode: "17", prefName: "石川県" },
  { prefCode: "18", prefName: "福井県" },
  { prefCode: "19", prefName: "山梨県" },
  { prefCode: "20", prefName: "長野県" },
  { prefCode: "21", prefName: "岐阜県" },
  { prefCode: "22", prefName: "静岡県" },
  { prefCode: "23", prefName: "愛知県" },
  { prefCode: "24", prefName: "三重県" },
  { prefCode: "25", prefName: "滋賀県" },
  { prefCode: "26", prefName: "京都府" },
  { prefCode: "27", prefName: "大阪府" },
  { prefCode: "28", prefName: "兵庫県" },
  { prefCode: "29", prefName: "奈良県" },
  { prefCode: "30", prefName: "和歌山県" },
  { prefCode: "31", prefName: "鳥取県" },
  { prefCode: "32", prefName: "島根県" },
  { prefCode: "33", prefName: "岡山県" },
  { prefCode: "34", prefName: "広島県" },
  { prefCode: "35", prefName: "山口県" },
  { prefCode: "36", prefName: "徳島県" },
  { prefCode: "37", prefName: "香川県" },
  { prefCode: "38", prefName: "愛媛県" },
  { prefCode: "39", prefName: "高知県" },
  { prefCode: "40", prefName: "福岡県" },
  { prefCode: "41", prefName: "佐賀県" },
  { prefCode: "42", prefName: "長崎県" },
  { prefCode: "43", prefName: "熊本県" },
  { prefCode: "44", prefName: "大分県" },
  { prefCode: "45", prefName: "宮崎県" },
  { prefCode: "46", prefName: "鹿児島県" },
  { prefCode: "47", prefName: "沖縄県" },
];

// 🚫 Yahoo フォールバックから除外する県 = 公式ポータル対応県。
// 除外の定義はここ一箇所だけに置き、EVAC_PREFECTURES (公式側の
// 対応表) から導出する。公式対応県が増えたら EVAC_PREFECTURES に
// 足すだけで Yahoo 側の対象からも自動で外れる (判断記録 12)
export const YAHOO_EVAC_EXCLUDED_PREF_CODES: readonly string[] = EVAC_PREFECTURES.map(
  (p) => p.prefCode,
);

// 🌐 Yahoo フォールバックの対象県 (公式未対応の都道府県)
export const YAHOO_EVAC_PREFECTURES: readonly { prefCode: string; prefName: string }[] =
  ALL_PREFECTURES.filter((p) => !YAHOO_EVAC_EXCLUDED_PREF_CODES.includes(p.prefCode));

// 🌐 Yahoo!天気・災害の県別ページ URL
export function yahooEvacuationUrl(prefCode: string): string {
  return `https://crisis.yahoo.co.jp/evacuation/${prefCode}/`;
}

// 🌐 Yahoo 巡回の同時実行数。41県分を直列に引くと遅延が積み上がる
// ため小さなプールで回す (先方負荷を考え控えめな数にする)
const YAHOO_CONCURRENCY = 4;

// 🌐 Yahoo!天気・災害ソース。県別ページの一覧だけを読み、発令
// バッジ (警戒レベルの区分名) を持つ市区町村を下書きにする。
// 避難所開設だけの市区町村は発令ではないため下書きにしない。
// 県単位の失敗 (取得失敗・形式認識失敗) は公式側と同様に
// fetchedScopes から外し、前回状態を保持する
export class YahooEvacuationSource {
  private readonly fetchText: (url: string) => Promise<string>;
  private readonly prefectures: readonly { prefCode: string; prefName: string }[];

  constructor(options: {
    fetchText?: (url: string) => Promise<string>;
    prefectures?: readonly { prefCode: string; prefName: string }[];
  } = {}) {
    this.fetchText = options.fetchText ?? fetchTextDefault;
    this.prefectures = options.prefectures ?? YAHOO_EVAC_PREFECTURES;
  }

  // 📸 全対象県を巡回してスナップショットを作る
  async fetchSnapshot(): Promise<EvacSnapshot> {
    const drafts: EvacuationDraft[] = [];
    const fetchedScopes: string[] = [];
    let next = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const i = next;
        next += 1;
        if (i >= this.prefectures.length) return;
        const pref = this.prefectures[i];
        try {
          const entries = parseYahooEvacuationList(
            await this.fetchText(yahooEvacuationUrl(pref.prefCode)),
          );
          for (const entry of entries) {
            // 📌 避難所開設のみの市区町村は発令ではない
            if (entry.maxLevel === null) continue;
            drafts.push({
              kind: "evacuation",
              key: `evacuation:${pref.prefCode}:${entry.cityName}`,
              prefCode: pref.prefCode,
              prefName: pref.prefName,
              cityCode: "",
              cityName: entry.cityName,
              status: "issued",
              maxLevel: entry.maxLevel,
              // 📌 県別ページには災害名・発令日時・地区内訳は載らない
              headline: "",
              announcedAt: null,
              time: "",
              districts: [],
              totalHouseholds: null,
              totalPeople: null,
              official: false,
              sourceUrl: yahooEvacuationUrl(pref.prefCode),
            });
          }
          fetchedScopes.push(pref.prefCode);
        } catch (err) {
          logWarn(
            `避難情報 (Yahoo: ${pref.prefName}) の取得に失敗しました。前回状態を保持します: ${describeError(err)}`,
            "evacuation",
          );
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(YAHOO_CONCURRENCY, this.prefectures.length) }, () => worker()),
    );
    return { drafts, fetchedScopes };
  }
}

// 📸 避難情報の取得結果一式 (公式ポータル分 + Yahoo 分)。経路
// ごとにストアへの適用時の SourceId が違うため分けて保持する
export interface EvacuationSnapshots {
  portal: EvacSnapshot;
  yahoo: EvacSnapshot;
}

// 📸 共有インスタンス経由の取得 (hub.ts の既定取得関数)
const sharedSource = new EvacuationSource();
const sharedYahooSource = new YahooEvacuationSource();
export async function fetchEvacuationSnapshots(): Promise<EvacuationSnapshots> {
  const [portal, yahoo] = await Promise.all([
    sharedSource.fetchSnapshot(),
    sharedYahooSource.fetchSnapshot(),
  ]);
  return { portal, yahoo };
}
