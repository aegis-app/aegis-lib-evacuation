// ==========================================
// 🔀 避難情報の変換 (都道府県防災ポータル)
// ==========================================
// 📌 避難情報は市区町村長が発令し、気象庁防災情報XML には含まれない。
// 公式の受け口は都道府県防災ポータルで、第1期は Salesforce 共通基盤
// (Visualforce 公開ページ) の5県と、独自 CMS の埼玉県を対象にする
// (判断記録 10)。第3期は公式未対応県の受け皿として Yahoo!天気・
// 災害の県別ページも読む (判断記録 12)。取得は
// sources/evacuation.ts が担い、ここは純粋な変換だけを行う。
// 🔍 形式 (いずれも 2026-11-30 に実ページを取得して確認。テストの
// フィクスチャはその実ページの抜粋):
// - 一覧 (群馬・千葉・神奈川・長野): K_PUB_VF_HinanKankokuList が
//   年度内の発表を新しい順に <dl> で列挙する。各要素は詳細ページ
//   へのリンクで、吹き出し (解除/指示/勧告/準備/警戒)、発表日時、
//   「<市区町村> 避難情報 {発令|解除}:<災害名>」を持つ
// - 一覧 (宮城): P_PUB_VF_HinanList?searchyear=<暦年>&kind=hinankankoku
//   が年内の発表を表形式で列挙する (ann_date + 詳細リンク)
// - 詳細A (群馬・千葉・神奈川): PUB_VF_Detail_Hinan。<h2> に市区
//   町村・災害名・発表日時、本文 <p> に地区行が <br/> 区切りで並ぶ:
//   「<地区>：<区分> 警戒レベル<N> 発令( <日時>) 対象世帯数:<n>世帯
//   対象人数:<n>人」。警戒レベルの括弧書きや全角数字、世帯数・人数
//   の「－」(不明) など県ごとの表記ゆれがある
// - 詳細B (宮城): P_PUB_VF_EvaInfoDetails。地区ごとに
//   <dl class="table1"> があり、<dt> に地区名と区分・状態・日時、
//   <dd> の表に対象世帯数・対象人数。警戒レベルの明記は無い
// - 詳細C (長野): PUB_VF_Detail_Hinan だが表形式。<h2> は
//   「避難情報(<日時>発表)」、地区は listViewTable の行 (発令区域 /
//   発令種別 / 発令・解除 / 発令・解除日時 / 対象世帯数 / 対象人数)
// - 埼玉: 地域別 JSON ビュー /json-files/bousai_view/
//   evacuation_<地域>_area.json。県の表示用 JS (area.js) が読む形で、
//   EvacuationInfo[] の各要素が IssueInfo.municipality.code (JIS
//   5桁+検査数字の6桁) と process.segment (発令 / 発令、一部解除 /
//   解除) と process.IssueDatetime を持つ。地区別内訳は含まれない。
//   発令が無いときは {} (空オブジェクト) が返る
// 📌 HTML は日本語が数値文字参照 (&#xxxxx;) で書かれているため、
// パース前に実体参照を復号する
import type { EvacuationDistrict } from "./types.js";

// 🔤 HTML 実体参照の復号 (数値参照10進/16進 + 基本的な名前付き)
const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

export function decodeHtmlEntities(html: string): string {
  return html.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    if (body.startsWith("#")) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[body] ?? whole;
  });
}

// 🔤 全角数字・コロンを半角へそろえる
function normalizeDigits(text: string): string {
  return text
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/：/g, ":");
}

// 🏷️ タグを取り除いてテキスト化する (<br> は改行として残す)
function htmlToText(fragment: string): string {
  return fragment
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/[ \t]+/g, " ");
}

// 👥 世帯数・人数のパース。"－" や空は不明 (null)、カンマは除く
function parseCount(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const t = normalizeDigits(raw).replace(/,/g, "").trim();
  if (t === "" || t === "－" || t === "-") return null;
  const n = Number.parseInt(t, 10);
  return Number.isFinite(n) ? n : null;
}

// ⚠️ 区分名から警戒レベルを導出する (災害対策基本法で対応が固定:
// 緊急安全確保=5 / 避難指示=4 / 高齢者等避難=3。旧称の避難準備・
// 高齢者等避難開始と避難勧告 (2021年廃止) も読み替える)
export function levelFromCategory(category: string): number | null {
  if (category.includes("緊急安全確保")) return 5;
  if (category.includes("避難指示")) return 4;
  if (category.includes("高齢者等避難")) return 3;
  if (category.includes("避難準備")) return 3;
  if (category.includes("避難勧告")) return 4;
  return null;
}

// 📍 地区名の先頭に付いた市区町村名を取り除く (群馬・長野の詳細は
// 地区名に市区町村名が前置される)
function stripCityPrefix(district: string, cityName: string): string {
  if (cityName !== "" && district.startsWith(cityName) && district.length > cityName.length) {
    return district.slice(cityName.length);
  }
  return district;
}

// ------------------------------------------
// 📋 一覧ページ
// ------------------------------------------

// 📋 一覧の1発表分 (市区町村・状態・発表日時・見出し・詳細リンク)
export interface EvacListEntry {
  cityName: string;
  status: "issued" | "lifted";
  // 🕐 発表日時 (JST 表記 "2026/11/05 08:00")
  announcedAt: string;
  // 📰 災害名・見出し
  headline: string;
  // 🔗 詳細ページへのパス (一覧ページからの相対/絶対パス)
  detailPath: string;
}

// 📋 「<市区町村> 避難情報 {発令|解除}:<見出し>」の分解。
// 市区町村名の前に [訂正] / [取消] の前置標記が付くことがある:
// - [訂正] は内容の訂正で、発表自体は有効 (同一視は標記を除いた
//   市区町村名で行う)
// - [取消] はその発表の取消で、効果が反転する (発令の取消 = 発令
//   が無かったことになる / 解除の取消 = 発令が続く)。複数発表の
//   うち直近以外が取り消された場合までは復元できない (判断記録 10)
function parseAnnouncementText(
  text: string,
): { cityName: string; status: "issued" | "lifted"; headline: string } | null {
  const flat = normalizeDigits(text).replace(/\s+/g, " ").trim();
  const m = /^((?:\[[^\]]*\]\s*|【[^】]*】\s*)*)(.+?)\s*避難情報\s*(発令|解除)\s*[:：]\s*(.*)$/.exec(flat);
  if (!m) return null;
  const cancelled = m[1].includes("取消");
  const verbIssued = m[3] === "発令";
  return {
    cityName: m[2].trim(),
    // 📌 発令×取消なし / 解除×取消あり → 発令中、それ以外は解除扱い
    status: verbIssued !== cancelled ? "issued" : "lifted",
    headline: m[4].trim(),
  };
}

// 📋 Salesforce 共通の一覧 (K_PUB_VF_HinanKankokuList) をパースする。
// 群馬・千葉・神奈川・長野で共通の <dl> 形式
// 🛡️ 構造の番人 (判断記録 37): 1件も読み取れず、発表なしの目印
// (nullResult = 「避難発令情報はありません」) も無いページは形式変更
// として例外にする (Yahoo 経路と同じ作法。その県を差分対象から外し、
// 発令中市区町村を誤って解除扱いにしないため)
export function parseSalesforceHistoryList(html: string): EvacListEntry[] {
  const decoded = decodeHtmlEntities(html);
  const entries: EvacListEntry[] = [];
  const re =
    /<dl><a href="([^"]*Detail_Hinan[^"]*)"[^>]*>\s*<dt>.*?<\/dt>\s*<dd><p class="day">\s*([0-9]{4}\/[0-9]{2}\/[0-9]{2} [0-9]{2}:[0-9]{2})\s*<\/p><p>([\s\S]*?)<\/p><\/dd><\/a>\s*<\/dl>/g;
  for (const m of decoded.matchAll(re)) {
    const parsed = parseAnnouncementText(htmlToText(m[3]));
    if (!parsed) continue;
    entries.push({ ...parsed, announcedAt: m[2], detailPath: m[1] });
  }
  if (entries.length === 0 && !decoded.includes("nullResult")) {
    throw new Error("避難情報 (Salesforce) の一覧ページの形式を認識できませんでした");
  }
  return entries;
}

// 📋 宮城県の一覧 (P_PUB_VF_HinanList) をパースする。発表日時は
// 「2025年12月08日 15時52分」表記で ann_date に入り、状態と見出しは
// 詳細リンクのテキストが持つ
// 🛡️ 構造の番人 (判断記録 37): 発表の断片 (ann_date / 詳細リンク) が
// あるのに1件も読み取れない場合と、宮城ポータルのページ自体を認識
// できない場合は形式変更として例外にする。ページの枠組みだけが
// 認識できて発表が無い場合は正当な0件として扱う
export function parseMiyagiHistoryList(html: string): EvacListEntry[] {
  const decoded = decodeHtmlEntities(html);
  const entries: EvacListEntry[] = [];
  const re =
    /<span class="ann_date">\s*([0-9]{4})年([0-9]{2})月([0-9]{2})日 ([0-9]{2})時([0-9]{2})分\s*<\/span>\s*<\/p>\s*<a href="([^"]*EvaInfoDetails[^"]*)"[^>]*>([\s\S]*?)<\/a>/g;
  for (const m of decoded.matchAll(re)) {
    const parsed = parseAnnouncementText(htmlToText(m[7]));
    if (!parsed) continue;
    entries.push({
      ...parsed,
      announcedAt: `${m[1]}/${m[2]}/${m[3]} ${m[4]}:${m[5]}`,
      detailPath: m[6],
    });
  }
  if (entries.length === 0) {
    if (decoded.includes("ann_date") || decoded.includes("EvaInfoDetails")) {
      throw new Error("避難情報 (宮城県) の一覧ページの形式を認識できませんでした");
    }
    if (!decoded.includes("PUB_VF_PageTemplate") && !decoded.includes("HinanList")) {
      throw new Error("避難情報 (宮城県) の一覧ページの形式を認識できませんでした");
    }
  }
  return entries;
}

// 📋 市区町村ごとに最新の発表だけを残す。一覧は新しい順だが、複数
// 期間 (年度またぎ) を結合した場合は発表日時で判定する。同日時は
// 先に現れた方 (新しい期間・新しい順の前方) を正とする
export function collapseLatestByCity(entries: EvacListEntry[]): EvacListEntry[] {
  const byCity = new Map<string, EvacListEntry>();
  for (const e of entries) {
    const cur = byCity.get(e.cityName);
    if (!cur || e.announcedAt > cur.announcedAt) byCity.set(e.cityName, e);
  }
  return [...byCity.values()];
}

// ------------------------------------------
// 📄 詳細ページ
// ------------------------------------------

// 📄 詳細ページのパース結果 (市区町村単位の現在状態)
export interface EvacDetail {
  cityName: string;
  headline: string;
  // 🕐 この発表の日時 (JST 表記)。読み取れない場合は null
  announcedAt: string | null;
  districts: EvacuationDistrict[];
  totalHouseholds: number | null;
  totalPeople: number | null;
}

// 📄 詳細A (群馬・千葉・神奈川の PUB_VF_Detail_Hinan 本文形式)
export function parseEvacDetailA(html: string): EvacDetail | null {
  const decoded = decodeHtmlEntities(html);
  const h2 = /<h2>\s*([^<]*?)\s*避難情報\s*(?:発令|解除)\s*[:：]\s*(.*?)\s*\(\s*([0-9]{4}\/[0-9]{2}\/[0-9]{2} [0-9]{2}:[0-9]{2})\s*発表\s*\)\s*<\/h2>/.exec(decoded);
  if (!h2) return null;
  const cityName = h2[1].trim();
  const headline = h2[2].trim();
  const announcedAt = h2[3];
  // 📌 見出しの直後にある本文 <p> 群 (地区行が <br/> 区切りで並び、
  // 総数は後続の <p> に分かれることがある)。地区行の途中に生の
  // 改行が入ることがあるため、<br/> を区切りにしてから断片内の
  // 空白を畳んで1行化する。走査範囲は発表ブロックの直後まで
  // (フッター等の別ブロックを拾わないため)
  const afterH2 = decoded.slice(h2.index + h2[0].length);
  const blockEnd = (() => {
    const marks = [
      afterH2.indexOf('<span id="j_id0:PUB_VF_PageTemplate:j_id3'),
      afterH2.indexOf('<div id="footer'),
    ].filter((n) => n >= 0);
    return marks.length > 0 ? Math.min(...marks) : Math.min(afterH2.length, 30000);
  })();
  const bodyBlocks = [...afterH2.slice(0, blockEnd).matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g)];
  if (bodyBlocks.length === 0) return { cityName, headline, announcedAt, districts: [], totalHouseholds: null, totalPeople: null };
  const segments = bodyBlocks
    .flatMap((b) => b[1].split(/<br\s*\/?>/gi))
    .map((s) => s.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim());
  const districts: EvacuationDistrict[] = [];
  let totalHouseholds: number | null = null;
  let totalPeople: number | null = null;
  // 📌 世帯数・人数が不明な行は「対象世帯数:－ 対象人数:－」と
  // 単位の接尾辞自体が省略される
  const rowRe =
    /^(.+?)[:：](緊急安全確保|避難指示|高齢者等避難|避難準備・高齢者等避難開始|避難準備|避難勧告)\s*(?:（?警戒レベル\s*([0-9]+)）?)?\s*(発令|解除)\s*\(\s*([0-9]{4}\/[0-9]{2}\/[0-9]{2} [0-9]{2}:[0-9]{2})\s*\)\s*対象世帯数[:：]\s*([0-9,]+|－|-)(?:世帯)?\s+対象人数[:：]\s*([0-9,]+|－|-)(?:人)?\s*$/;
  for (const rawLine of segments) {
    const line = normalizeDigits(rawLine);
    if (line === "") continue;
    const totalH = /^対象世帯数\s+([0-9,]+)$/.exec(line);
    if (totalH) {
      totalHouseholds = parseCount(totalH[1]);
      continue;
    }
    const totalP = /^対象人数\s+([0-9,]+)$/.exec(line);
    if (totalP) {
      totalPeople = parseCount(totalP[1]);
      continue;
    }
    const m = rowRe.exec(line);
    if (!m) continue;
    const category = m[2];
    const explicitLevel = m[3] ? Number.parseInt(m[3], 10) : null;
    districts.push({
      name: stripCityPrefix(m[1].trim(), cityName),
      category,
      level: explicitLevel ?? levelFromCategory(category),
      status: m[4] === "解除" ? "lifted" : "issued",
      issuedAt: m[5],
      households: parseCount(m[6]),
      people: parseCount(m[7]),
    });
  }
  return { cityName, headline, announcedAt, districts, totalHouseholds, totalPeople };
}

// 📄 詳細B (宮城の P_PUB_VF_EvaInfoDetails)。地区ごとの
// <dl class="table1"> を読み、警戒レベルは区分名から導出する
export function parseEvacDetailB(html: string): EvacDetail | null {
  const decoded = decodeHtmlEntities(html);
  const h3 = /<h3>\s*([^<]*?)\s*避難情報\s*(?:発令|解除)\s*[:：]\s*(.*?)\s*<br\s*\/?>\s*\(\s*([0-9]{4}\/[0-9]{2}\/[0-9]{2} [0-9]{2}:[0-9]{2})\s*発表\s*\)\s*<\/h3>/.exec(decoded);
  if (!h3) return null;
  const cityName = h3[1].trim();
  const headline = h3[2].trim();
  const announcedAt = h3[3];
  const districts: EvacuationDistrict[] = [];
  for (const block of decoded.matchAll(/<dl class="table1[^"]*">([\s\S]*?)<\/dl>/g)) {
    const inner = block[1];
    const dt = /<dt[^>]*>([\s\S]*?)<\/dt>/.exec(inner);
    if (!dt) continue;
    const small = /<span[^>]*>([^<]*?)\s+(発令|解除)\s*<\/span>\s*([0-9]{4})年([0-9]{2})月([0-9]{2})日 ([0-9]{2})時([0-9]{2})分/.exec(dt[1]);
    if (!small) continue;
    const category = small[1].trim();
    // 📍 地区名は <dt> からバッジ (tag span) と <small> を除いた残り
    const nameText = htmlToText(
      dt[1].replace(/<span class="tag[^"]*"[^>]*>[\s\S]*?<\/span>/, "").replace(/<small>[\s\S]*?<\/small>/, ""),
    )
      .replace(/\s+/g, " ")
      .trim();
    const ddText = htmlToText(inner);
    const households = /対象世帯数\s*(\S+?)世帯/.exec(ddText);
    const people = /対象人数\s*(\S+?)人/.exec(ddText);
    districts.push({
      name: stripCityPrefix(nameText, cityName),
      category,
      level: levelFromCategory(category),
      status: small[2] === "解除" ? "lifted" : "issued",
      issuedAt: `${small[3]}/${small[4]}/${small[5]} ${small[6]}:${small[7]}`,
      households: parseCount(households?.[1]),
      people: parseCount(people?.[1]),
    });
  }
  const totalsText = htmlToText(decoded);
  const totalH = /総対象世帯数\s*([0-9,]+)世帯/.exec(totalsText);
  const totalP = /総対象人数\s*([0-9,]+)人/.exec(totalsText);
  return {
    cityName,
    headline,
    announcedAt,
    districts,
    totalHouseholds: totalH ? parseCount(totalH[1]) : null,
    totalPeople: totalP ? parseCount(totalP[1]) : null,
  };
}

// 📄 詳細C (長野の PUB_VF_Detail_Hinan 表形式)。地区は
// listViewTable の行で、世帯数セルが空のことがある
export function parseEvacDetailC(html: string): EvacDetail | null {
  const decoded = decodeHtmlEntities(html);
  const h2 = /<h2>避難情報\(([0-9]{4}\/[0-9]{2}\/[0-9]{2} [0-9]{2}:[0-9]{2})発表\)<\/h2>/.exec(decoded);
  if (!h2) return null;
  const announcedAt = h2[1];
  // 📌 直後の <p> (white-space:pre-line) に「<市区町村> 避難情報
  // {発令|解除}:<見出し>」が入る
  const pStart = decoded.indexOf("<p", h2.index);
  const pEnd = pStart >= 0 ? decoded.indexOf("</p>", pStart) : -1;
  if (pStart < 0 || pEnd < 0) return null;
  const pText = htmlToText(decoded.slice(pStart, pEnd));
  let cityName = "";
  let headline = "";
  for (const rawLine of pText.split("\n")) {
    const parsed = parseAnnouncementText(rawLine);
    if (parsed) {
      cityName = parsed.cityName;
      headline = parsed.headline;
      break;
    }
  }
  if (cityName === "") return null;
  const districts: EvacuationDistrict[] = [];
  const table = /<table class="listViewTable">([\s\S]*?)<\/table>/.exec(decoded);
  if (table) {
    for (const row of table[1].matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)) {
      const cells = [...row[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((c) =>
        normalizeDigits(htmlToText(c[1])).trim(),
      );
      if (cells.length < 6) continue;
      const [name, category, statusText, at, households, people] = cells;
      if (name === "" || category === "") continue;
      districts.push({
        name: stripCityPrefix(name, cityName),
        category,
        level: levelFromCategory(category),
        status: statusText === "解除" ? "lifted" : "issued",
        issuedAt: /^[0-9]{4}\/[0-9]{2}\/[0-9]{2} [0-9]{2}:[0-9]{2}$/.test(at) ? at : null,
        households: parseCount(households.replace(/世帯$/, "")),
        people: parseCount(people.replace(/人$/, "")),
      });
    }
  }
  return { cityName, headline, announcedAt, districts, totalHouseholds: null, totalPeople: null };
}

// ------------------------------------------
// 🗾 埼玉県 (JSON ビュー)
// ------------------------------------------

// 🗾 埼玉の1発表分 (地域別 JSON の EvacuationInfo の要素)
export interface SaitamaIssuance {
  // 📍 市区町村コード6桁 (JIS 5桁 + 検査数字)
  cityCode6: string;
  // 📍 市区町村名 (JSON に名前があれば。無ければ null)
  cityName: string | null;
  // 📌 発令区分 (発令 / 発令、一部解除 / 解除 / "")
  segment: string;
  // 🕐 発令日時 (JST 表記へ正規化済み)。解釈できない場合は null
  issuedAt: string | null;
}

// 🕐 埼玉 JSON の日時表記を JST 表記へ正規化する。area.js は文字列
// 比較しかしないため実表記は未確認で、想定される表記 (YYYY/MM/DD
// HH:MM / ISO 8601 / 年月日表記) をすべて受ける
export function normalizeSaitamaDatetime(raw: string): string | null {
  const t = normalizeDigits(raw).trim();
  const slash = /^([0-9]{4})\/([0-9]{2})\/([0-9]{2})[ T]([0-9]{2}):([0-9]{2})/.exec(t);
  if (slash) return `${slash[1]}/${slash[2]}/${slash[3]} ${slash[4]}:${slash[5]}`;
  const jp = /^([0-9]{4})年([0-9]{2})月([0-9]{2})日\s*([0-9]{2})時([0-9]{2})分/.exec(t);
  if (jp) return `${jp[1]}/${jp[2]}/${jp[3]} ${jp[4]}:${jp[5]}`;
  const parsed = Date.parse(t);
  if (Number.isFinite(parsed)) {
    const jst = new Date(parsed + 9 * 60 * 60 * 1000);
    const pad = (n: number): string => String(n).padStart(2, "0");
    return `${jst.getUTCFullYear()}/${pad(jst.getUTCMonth() + 1)}/${pad(jst.getUTCDate())} ${pad(jst.getUTCHours())}:${pad(jst.getUTCMinutes())}`;
  }
  return null;
}

// ------------------------------------------
// 🌐 Yahoo!天気・災害 (第3期の非公式フォールバック)
// ------------------------------------------
// 📌 公式ポータル未対応県の受け皿として Yahoo!天気・災害の県別
// ページ (https://crisis.yahoo.co.jp/evacuation/<県コード>/) を
// 読む (判断記録 12)。2026-11-30 に全47県の実ページを取得して
// 確認した形式:
// - 発令・開設のいずれも無い県: 一覧セクション自体が無く、
//   <div class="msgEvac"> に「現在、避難情報はありません」と出る
// - 何かある県: <section id="citylist"> に市区町村が五十音順で
//   並ぶ。各要素は市区町村ページへのリンク
//   (/evacuation/<県コード>/<市区町村コード5桁>/) で、
//   <span class="area"> に市区町村名、続くバッジ <span> に状態の
//   表記 (避難所開設 / 警戒レベルの区分名) が入る
// 📌 一覧に載るのは避難情報だけではない。「避難所開設」は避難所の
// 開設情報であり避難の発令ではないため、警戒レベルの区分名
// (緊急安全確保 / 避難指示 / 高齢者等避難) のバッジを持つ要素だけ
// を発令として扱う。2026-11-30 の取得時点では全国で発令中の
// 市区町村は無く、一覧に載っていたのは避難所開設のみだった。
// 発令バッジの実物は取得できていないため、パースはバッジの
// クラス名ではなく表示テキストで照合する (クラス名は確認できた
// 避難所開設バッジ icoEvacOpen と同じ ico* 系に一般化してある)。
// 📌 県別ページに載るのは市区町村名・バッジだけで、発令日時・
// 対象地区・災害名は載らない (市区町村ページ側の情報)。そのため
// Yahoo 経由のイベントは announcedAt: null / districts: [] /
// headline: "" になる。一覧のリンクには市区町村コード (JIS
// 5桁) が含まれるが、キーは公式ポータル他県とそろえて市区町村名
// とする (Issue #23 の指定。コードをキーにする移行は可能)

// 🌐 Yahoo 県別ページの1市区町村分
export interface YahooEvacEntry {
  // 📍 市区町村名 (例 "島本町")
  cityName: string;
  // 🏷️ ページが表示していたバッジ表記すべて (避難所開設を含む)
  badges: string[];
  // ⚠️ 発令バッジから導出した最大警戒レベル。発令バッジが
  // 無ければ null (= 避難の発令ではない)
  maxLevel: number | null;
}

// 🌐 Yahoo!天気・災害の県別ページをパースする。空状態と一覧の
// どちらの目印も無いページ (形式変更・エラー応答など) は例外に
// する (取得失敗として扱い、その県を差分対象から外すため)。
// 一覧セクションがあるのに市区町村リンクが1件も読み取れない
// 場合も同様に例外にする (形式変更を「全解除」と誤認しないため)
export function parseYahooEvacuationList(html: string): YahooEvacEntry[] {
  const decoded = decodeHtmlEntities(html);
  const hasList = decoded.includes('id="citylist"');
  const hasEmptyMarker = decoded.includes("現在、避難情報はありません");
  if (!hasList && !hasEmptyMarker) {
    throw new Error("Yahoo!天気・災害の避難情報ページの形式を認識できませんでした");
  }
  if (!hasList) return [];
  const byCity = new Map<string, YahooEvacEntry>();
  const re = /<a href="\/evacuation\/[0-9]{2}\/[0-9]{5}\/"[^>]*>([\s\S]*?)<\/a>/g;
  let anchors = 0;
  for (const m of decoded.matchAll(re)) {
    const inner = m[1];
    const area = /<span class="area">([^<]+)<\/span>/.exec(inner);
    if (!area) continue;
    anchors += 1;
    const cityName = area[1].trim();
    // 🏷️ バッジは入れ子の <span> の最内テキスト。一覧要素内の
    // span テキストから市区町村名自身を除いた残りがバッジ表記
    const badges: string[] = [];
    for (const b of inner.matchAll(/<span[^>]*>([^<>]+)<\/span>/g)) {
      const label = b[1].trim();
      if (label !== "" && label !== cityName && !badges.includes(label)) badges.push(label);
    }
    const levels = badges
      .map((b) => levelFromCategory(b))
      .filter((l): l is number => l !== null);
    const maxLevel = levels.length > 0 ? Math.max(...levels) : null;
    const cur = byCity.get(cityName);
    if (!cur) {
      byCity.set(cityName, { cityName, badges, maxLevel });
    } else {
      // 📌 同一市区町村が複数行に現れた場合は高い方のレベルを採る
      cur.maxLevel =
        cur.maxLevel === null ? maxLevel : maxLevel === null ? cur.maxLevel : Math.max(cur.maxLevel, maxLevel);
      for (const b of badges) if (!cur.badges.includes(b)) cur.badges.push(b);
    }
  }
  if (anchors === 0) {
    throw new Error("Yahoo!天気・災害の避難情報ページから市区町村リンクを読み取れませんでした");
  }
  return [...byCity.values()];
}

// 🗾 埼玉の地域別 JSON をパースする。発令が無いときは {} で、
// EvacuationInfo が無い/空なら空配列を返す。JSON として壊れて
// いる場合は例外にする (取得失敗として扱わせるため)
// 🛡️ 構造の番人 (判断記録 37): EvacuationInfo が配列でない場合と、
// 空オブジェクトでも EvacuationInfo でもない応答 (エラー応答など)
// は形式変更として例外にする。正当な0件は {} の形でのみ生じる
export function parseSaitamaAreaJson(text: string): SaitamaIssuance[] {
  const data = JSON.parse(text) as Record<string, unknown>;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("避難情報 (埼玉県) の JSON の形式を認識できませんでした");
  }
  const list = data?.EvacuationInfo;
  if (list === undefined) {
    if (Object.keys(data).length > 0) {
      throw new Error("避難情報 (埼玉県) の JSON に EvacuationInfo がありません (形式変更の疑い)");
    }
    return [];
  }
  if (!Array.isArray(list)) {
    throw new Error("避難情報 (埼玉県) の JSON の EvacuationInfo が配列ではありません (形式変更の疑い)");
  }
  const out: SaitamaIssuance[] = [];
  for (const item of list) {
    const rec = item as Record<string, unknown>;
    const issueInfo = (rec?.IssueInfo ?? {}) as Record<string, unknown>;
    const municipality = (issueInfo?.municipality ?? {}) as Record<string, unknown>;
    const process = (rec?.process ?? {}) as Record<string, unknown>;
    const code = typeof municipality.code === "string" ? municipality.code : "";
    if (code === "") continue;
    out.push({
      cityCode6: code,
      cityName: typeof municipality.name === "string" ? municipality.name : null,
      segment: typeof process.segment === "string" ? process.segment : "",
      issuedAt:
        typeof process.IssueDatetime === "string"
          ? normalizeSaitamaDatetime(process.IssueDatetime)
          : null,
    });
  }
  return out;
}
