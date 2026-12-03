// ==========================================
// 🧪 テスト: 避難情報の変換 (都道府県防災ポータル)
// ==========================================
// 📌 フィクスチャはすべて 2026-11-30 に実ポータルから取得した実
// ページの抜粋 (HTML は数値文字参照のまま保持してある):
// - evac-list-salesforce.html: 神奈川県 K_PUB_VF_HinanKankokuList
//   (2026年度) の先頭16件。台風第25号の発表が新しい順に並ぶ
// - evac-list-empty.html: 同一覧の2010年度 (発表ゼロの実ページ)
// - evac-list-miyagi.html: 宮城県 P_PUB_VF_HinanList (2025年) の
//   先頭部分。2025/12/12 の解除と同日の発令が混在する
// - evac-detail-a-chiba.html: 千葉県 市原市 (令和8年台風第25号、
//   避難指示レベル4・8地区・総数つき)
// - evac-detail-a-kanagawa.html: 神奈川県 綾瀬市 (避難指示+高齢者等
//   避難、世帯数「－」の行つき)
// - evac-detail-a-gunma.html: 群馬県 太田市 (地区名に市区町村名が
//   前置される形式、35地区)
// - evac-detail-b-miyagi.html: 宮城県 仙台市宮城野区 (警戒レベルの
//   明記が無く区分名から導出する形式)
// - evac-detail-c-nagano.html: 長野県 木曽町 (表形式の詳細)
// - evac-saitama-empty.json: 埼玉県の地域別 JSON (発令なし時の
//   実物 = {})
// - evac-yahoo-list-empty.html: Yahoo!天気・災害 東京都ページの
//   空状態 (msgEvac ブロックの実物)
// - evac-yahoo-list-shelter.html: 同 大阪府ページの一覧 (避難所
//   開設のみが載った実物。発令中の市区町村は全国でゼロだった)
// - evac-yahoo-list-issued.html: 大阪府の実キャプチャから構築した
//   発令状態 (バッジを避難指示へ差し替え。経緯はフィクスチャ冒頭
//   の注記と判断記録 12 を参照)
// 📌 埼玉県の発令中 JSON は、発令が無い時期には実物を取得できない
// ため、県の表示用 JS (area.js) が読む形式どおりに組み立てた入力で
// 検証する (実物が取れた時点でフィクスチャに差し替えること)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import {
  collapseLatestByCity,
  decodeHtmlEntities,
  levelFromCategory,
  normalizeSaitamaDatetime,
  parseEvacDetailA,
  parseEvacDetailB,
  parseEvacDetailC,
  parseMiyagiHistoryList,
  parseSaitamaAreaJson,
  parseSalesforceHistoryList,
  parseYahooEvacuationList,
} from "../src/convert.js";

function fixtureText(name: string): string {
  return readFileSync(new URL(`../../tests/fixtures/${name}`, import.meta.url), "utf-8");
}

describe("entity decoding", () => {
  test("decodes numeric character references used by the portals", () => {
    assert.equal(decodeHtmlEntities("&#36991;&#x96e3;"), "避難");
    assert.equal(decodeHtmlEntities("a &amp; b"), "a & b");
  });
});

describe("alert level derivation", () => {
  test("maps categories to the statutory alert levels", () => {
    assert.equal(levelFromCategory("緊急安全確保"), 5);
    assert.equal(levelFromCategory("避難指示"), 4);
    assert.equal(levelFromCategory("高齢者等避難"), 3);
    assert.equal(levelFromCategory("避難準備・高齢者等避難開始"), 3);
    assert.equal(levelFromCategory("避難勧告"), 4);
    assert.equal(levelFromCategory("その他"), null);
  });
});

describe("Salesforce history list (real fixture)", () => {
  test("parses announcements newest-first with status and detail links", () => {
    const entries = parseSalesforceHistoryList(fixtureText("evac-list-salesforce.html"));
    assert.equal(entries.length, 16);
    assert.deepEqual(entries[0], {
      cityName: "横須賀市",
      status: "lifted",
      announcedAt: "2026/10/05 10:00",
      headline: "令和8年台風第25号",
      detailPath: "/PUB_VF_Detail_Hinan?pid=a3ihA00000018oLQAQ",
    });
    assert.ok(entries.some((e) => e.status === "issued"));
  });

  test("an empty year page yields no entries", () => {
    assert.deepEqual(parseSalesforceHistoryList(fixtureText("evac-list-empty.html")), []);
  });

  test("collapse keeps only the latest announcement per municipality", () => {
    const latest = collapseLatestByCity(parseSalesforceHistoryList(fixtureText("evac-list-salesforce.html")));
    const yokosuka = latest.find((e) => e.cityName === "横須賀市");
    assert.equal(yokosuka?.status, "lifted"); // 最新 (10/05) は解除
    const naka = latest.find((e) => e.cityName === "横浜市中区");
    assert.equal(naka?.status, "issued");
  });
});

describe("Salesforce history list (Chiba corrections/cancellations, real fixture)", () => {
  test("[訂正] collapses onto the plain city name and [取消] inverts the effect", () => {
    const entries = parseSalesforceHistoryList(fixtureText("evac-list-chiba.html"));
    // 📌 [訂正]南房総市 の発令は 南房総市 の発表として同一視される
    assert.ok(entries.every((e) => !e.cityName.includes("[")));
    const corrected = entries.find((e) => e.cityName === "南房総市" && e.announcedAt === "2026/11/05 01:05");
    assert.equal(corrected?.status, "issued");
    // 📌 [取消]八千代市 の「発令」は取消により解除扱いになる
    const cancelled = entries.find((e) => e.cityName === "八千代市");
    assert.equal(cancelled?.status, "lifted");
    // 📌 全市区町村とも最新の発表が解除側 (この抜粋の範囲)
    const latest = collapseLatestByCity(entries);
    assert.ok(latest.every((e) => e.status === "lifted"));
  });
});

describe("Miyagi history list (real fixture)", () => {
  test("parses the table list with Japanese date format", () => {
    const entries = parseMiyagiHistoryList(fixtureText("evac-list-miyagi.html"));
    assert.ok(entries.length >= 4);
    assert.deepEqual(entries[0], {
      cityName: "山元町",
      status: "lifted",
      announcedAt: "2025/12/12 14:35",
      headline: "2025年12月12日_震度4",
      detailPath: "/P_PUB_VF_EvaInfoDetails?pid=a55RA000018cl0oYAA&type=&year=2025&city=",
    });
    // 📌 この抜粋の範囲では全市区町村の最新が解除 (発令は同日の早い発表)
    const latest = collapseLatestByCity(entries);
    assert.ok(latest.every((e) => e.status === "lifted"));
  });
});

describe("detail A (Chiba, real fixture)", () => {
  test("parses districts with explicit levels and totals", () => {
    const d = parseEvacDetailA(fixtureText("evac-detail-a-chiba.html"));
    assert.ok(d);
    assert.equal(d.cityName, "市原市");
    assert.equal(d.headline, "令和8年台風第25号");
    assert.equal(d.announcedAt, "2026/09/21 06:49");
    assert.equal(d.districts.length, 8);
    assert.deepEqual(d.districts[0], {
      name: "南総地区の土砂災害警戒区域及び土砂災害のおそれのある箇所",
      category: "避難指示",
      level: 4, // 全角数字の「レベル４」を読む
      status: "issued",
      issuedAt: "2026/09/21 00:20",
      households: 963,
      people: 1849,
    });
    assert.equal(d.totalHouseholds, 34388);
    assert.equal(d.totalPeople, 64484);
  });
});

describe("detail A (Kanagawa, real fixture)", () => {
  test("parses parenthesized levels and unknown counts as null", () => {
    const d = parseEvacDetailA(fixtureText("evac-detail-a-kanagawa.html"));
    assert.ok(d);
    assert.equal(d.cityName, "綾瀬市");
    assert.equal(d.districts.length, 3);
    const elder = d.districts.find((x) => x.category === "高齢者等避難");
    assert.ok(elder);
    assert.equal(elder.level, 3);
    assert.equal(elder.households, null); // 「対象世帯数:－」は不明
    assert.equal(elder.people, null);
    assert.equal(d.totalHouseholds, 22);
    assert.equal(d.totalPeople, 40);
  });
});

describe("detail A (Gunma, real fixture)", () => {
  test("derives levels from categories and strips the city prefix", () => {
    const d = parseEvacDetailA(fixtureText("evac-detail-a-gunma.html"));
    assert.ok(d);
    assert.equal(d.cityName, "太田市");
    assert.equal(d.districts.length, 35);
    // 📌 群馬の地区名は「太田市○○」と市区町村名が前置される
    assert.ok(d.districts.every((x) => !x.name.startsWith("太田市")));
    assert.equal(d.districts[0].name, "中江田南下江田");
    assert.equal(d.districts[0].level, 3); // 高齢者等避難 (レベル明記なし)
    assert.ok(d.districts.some((x) => x.level === 4)); // 避難指示の地区
  });
});

describe("detail B (Miyagi, real fixture)", () => {
  test("parses dl-based districts and derives the level", () => {
    const d = parseEvacDetailB(fixtureText("evac-detail-b-miyagi.html"));
    assert.ok(d);
    assert.equal(d.cityName, "仙台市宮城野区");
    assert.equal(d.headline, "2025年12月08日_震度5弱");
    assert.equal(d.districts.length, 1);
    assert.deepEqual(d.districts[0], {
      name: "海岸線や河口",
      category: "避難指示",
      level: 4,
      status: "issued",
      issuedAt: "2025/12/08 23:23",
      households: null, // 「－世帯」は不明
      people: null,
    });
    assert.equal(d.totalHouseholds, 0);
    assert.equal(d.totalPeople, 0);
  });
});

describe("detail C (Nagano, real fixture)", () => {
  test("parses the table-based districts", () => {
    const d = parseEvacDetailC(fixtureText("evac-detail-c-nagano.html"));
    assert.ok(d);
    assert.equal(d.cityName, "木曽町");
    assert.equal(d.headline, "2026年09月09日 大雨・土砂");
    assert.equal(d.announcedAt, "2026/09/09 19:01");
    assert.deepEqual(d.districts, [
      {
        name: "開田高原柳又地区", // 「木曽町」の前置を除去
        category: "避難指示",
        level: 4,
        status: "issued",
        issuedAt: "2026/09/09 15:40",
        households: null, // 世帯数セルが空
        people: 4,
      },
    ]);
  });
});

describe("structure guards (判断記録 37)", () => {
  test("Salesforce: a page with neither entries nor the empty marker throws", () => {
    assert.throws(() => parseSalesforceHistoryList("<html><body>maintenance</body></html>"));
    assert.throws(() => parseSalesforceHistoryList(""));
    // 📌 発表なしの目印 (nullResult) がある実フィクスチャは正当な0件
    assert.deepEqual(parseSalesforceHistoryList(fixtureText("evac-list-empty.html")), []);
  });

  test("Miyagi: unrecognized pages and broken entry fragments throw", () => {
    assert.throws(() => parseMiyagiHistoryList("<html><body>maintenance</body></html>"));
    // 📌 発表の断片 (ann_date) があるのに読み取れない場合も形式変更
    assert.throws(() =>
      parseMiyagiHistoryList(
        '<span class="ann_date">2026年11月30日 10時00分</span> broken layout',
      ),
    );
  });

  test("Saitama: malformed shapes throw, the empty object stays valid", () => {
    assert.throws(() => parseSaitamaAreaJson('{"error":"not found"}'));
    assert.throws(() => parseSaitamaAreaJson('{"EvacuationInfo":{}}'));
    assert.throws(() => parseSaitamaAreaJson("[1,2,3]"));
    assert.deepEqual(parseSaitamaAreaJson("{}"), []);
    assert.deepEqual(parseSaitamaAreaJson('{"EvacuationInfo":[]}'), []);
  });
});

describe("Saitama area JSON", () => {
  test("the real empty object yields no issuances", () => {
    assert.deepEqual(parseSaitamaAreaJson(fixtureText("evac-saitama-empty.json")), []);
  });

  test("parses issuances in the area.js schema (schema-built input)", () => {
    // 📌 発令中の実 JSON は取得できていないため、県の area.js が
    // 読むキー (IssueInfo.municipality.code / process.segment /
    // process.IssueDatetime) どおりに組み立てた入力で検証する
    const json = JSON.stringify({
      articleInfo: { dispNumberInfo: 1 },
      EvacuationInfo: [
        {
          IssueInfo: { municipality: { code: "112194" } },
          process: { segment: "発令", IssueDatetime: "2026/08/13 05:42" },
        },
      ],
    });
    assert.deepEqual(parseSaitamaAreaJson(json), [
      { cityCode6: "112194", cityName: null, segment: "発令", issuedAt: "2026/08/13 05:42" },
    ]);
  });

  test("normalizes the plausible datetime spellings", () => {
    assert.equal(normalizeSaitamaDatetime("2026/08/13 05:42"), "2026/08/13 05:42");
    assert.equal(normalizeSaitamaDatetime("2026年08月13日 05時42分"), "2026/08/13 05:42");
    assert.equal(normalizeSaitamaDatetime("2026-08-12T20:42:00.000Z"), "2026/08/13 05:42");
    assert.equal(normalizeSaitamaDatetime("不明"), null);
  });
});

// ------------------------------------------
// 🌐 Yahoo!天気・災害 (県別ページ)
// ------------------------------------------

describe("Yahoo evacuation list", () => {
  test("the empty state parses to no entries", () => {
    assert.deepEqual(parseYahooEvacuationList(fixtureText("evac-yahoo-list-empty.html")), []);
  });

  test("shelter-only entries are listed but carry no alert level", () => {
    const entries = parseYahooEvacuationList(fixtureText("evac-yahoo-list-shelter.html"));
    assert.equal(entries.length, 1);
    assert.equal(entries[0].cityName, "島本町");
    assert.deepEqual(entries[0].badges, ["避難所開設"]);
    // 📌 避難所開設は避難の発令ではないためレベルは null
    assert.equal(entries[0].maxLevel, null);
  });

  test("an order badge maps to its alert level (constructed fixture)", () => {
    const entries = parseYahooEvacuationList(fixtureText("evac-yahoo-list-issued.html"));
    assert.equal(entries.length, 1);
    assert.equal(entries[0].cityName, "島本町");
    assert.equal(entries[0].maxLevel, 4); // 避難指示
    assert.ok(entries[0].badges.includes("避難指示"));
    assert.ok(entries[0].badges.includes("避難所開設")); // 開設バッジが併記されても拾う
  });

  test("badge labels map to levels 5 and 3 as well", () => {
    const html = `<section id="citylist"><ul class="detail">
      <li><a href="/evacuation/01/01100/"><span class="area">札幌市</span>
        <span class="icon"><span class="icoEvacOrder">緊急安全確保</span></span></a></li>
      <li><a href="/evacuation/01/01202/"><span class="area">函館市</span>
        <span class="icon"><span class="icoEvacOrder">高齢者等避難</span></span></a></li>
    </ul></section>`;
    const entries = parseYahooEvacuationList(html);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].maxLevel, 5);
    assert.equal(entries[1].maxLevel, 3);
  });

  test("an unrecognized page throws instead of reading as all-lifted", () => {
    assert.throws(() => parseYahooEvacuationList("<html><body>メンテナンス中</body></html>"));
    // 📌 一覧セクションがあるのに市区町村リンクが読めない場合も形式変更として例外
    assert.throws(() => parseYahooEvacuationList('<section id="citylist"><p>準備中</p></section>'));
  });
});

