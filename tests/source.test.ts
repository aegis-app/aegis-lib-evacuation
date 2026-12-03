// ==========================================
// 🧪 テスト: 避難情報ソース (都道府県防災ポータル巡回)
// ==========================================
// 📌 取得関数は差し替え、フィクスチャ (2026-11-30 取得の実ページ
// 抜粋) を URL で振り分けて返す。詳細ページは県をまたいで共通の
// フィクスチャを返すため、市区町村名は一覧側、地区内訳は詳細側と
// いう合成になる (実運用では同一県内で完結する)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import {
  ALL_PREFECTURES,
  EVAC_PREFECTURES,
  EvacuationSource,
  YAHOO_EVAC_EXCLUDED_PREF_CODES,
  YAHOO_EVAC_PREFECTURES,
  YahooEvacuationSource,
  miyagiListYears,
  salesforceListYears,
  yahooEvacuationUrl,
  type EvacPrefectureConfig,
} from "../src/source.js";

function fixtureText(name: string): string {
  return readFileSync(new URL(`../../tests/fixtures/${name}`, import.meta.url), "utf-8");
}

const KANAGAWA = EVAC_PREFECTURES.find((p) => p.slug === "kanagawa") as EvacPrefectureConfig;
const MIYAGI = EVAC_PREFECTURES.find((p) => p.slug === "miyagi") as EvacPrefectureConfig;
const SAITAMA = EVAC_PREFECTURES.find((p) => p.slug === "saitama") as EvacPrefectureConfig;

// 🕐 2026-11-30 (JST) 固定。Salesforce 一覧は 2026年度を引く
const NOW = new Date("2026-11-30T00:00:00Z");

function stubFetch(routes: (url: string) => string | null, calls: string[]) {
  return async (url: string): Promise<string> => {
    calls.push(url);
    const body = routes(url);
    if (body === null) throw new Error(`no route: ${url}`);
    return body;
  };
}

describe("list period selection", () => {
  test("Salesforce fiscal year flips in April and double-covers April", () => {
    assert.deepEqual(salesforceListYears(new Date("2026-11-30T00:00:00Z")), [2026]);
    assert.deepEqual(salesforceListYears(new Date("2027-01-15T00:00:00Z")), [2026]); // 1月は前年度
    assert.deepEqual(salesforceListYears(new Date("2027-04-01T00:00:00Z")), [2027, 2026]);
  });

  test("Miyagi calendar year double-covers January", () => {
    assert.deepEqual(miyagiListYears(new Date("2026-11-30T00:00:00Z")), [2026]);
    assert.deepEqual(miyagiListYears(new Date("2027-01-10T00:00:00Z")), [2027, 2026]);
  });
});

describe("Salesforce prefecture crawl (Kanagawa fixtures)", () => {
  test("builds drafts for issued municipalities with detail districts, cached per announcement", async () => {
    const calls: string[] = [];
    const fetchText = stubFetch((url) => {
      if (url.includes("K_PUB_VF_HinanKankokuList")) return fixtureText("evac-list-salesforce.html");
      if (url.includes("PUB_VF_Detail_Hinan")) return fixtureText("evac-detail-a-kanagawa.html");
      return null;
    }, calls);
    const source = new EvacuationSource({ fetchText, prefectures: [KANAGAWA], now: () => NOW });
    const snap1 = await source.fetchSnapshot();
    assert.deepEqual(snap1.fetchedScopes, ["14"]);
    // 📌 フィクスチャの一覧で最新が発令なのは 横浜市中区・横浜市戸塚区
    const cities = snap1.drafts.map((d) => d.cityName).sort();
    assert.deepEqual(cities, ["横浜市中区", "横浜市戸塚区"]);
    const draft = snap1.drafts[0];
    assert.equal(draft.key, `evacuation:14:${draft.cityName}`);
    assert.equal(draft.prefName, "神奈川県");
    assert.equal(draft.status, "issued");
    assert.equal(draft.official, true);
    assert.equal(draft.districts.length, 3); // 詳細フィクスチャの地区内訳
    assert.equal(draft.maxLevel, 4);
    const detailCalls1 = calls.filter((u) => u.includes("Detail_Hinan")).length;
    assert.equal(detailCalls1, 2); // 発令中の2市区町村分だけ詳細を取る
    // 📌 2回目の巡回では同じ発表の詳細を取り直さない (キャッシュ)
    const snap2 = await source.fetchSnapshot();
    assert.equal(snap2.drafts.length, 2);
    assert.equal(calls.filter((u) => u.includes("Detail_Hinan")).length, 2);
  });

  test("a failed list fetch excludes the prefecture from fetchedScopes", async () => {
    const fetchText = async (): Promise<string> => {
      throw new Error("network down");
    };
    const source = new EvacuationSource({ fetchText, prefectures: [KANAGAWA], now: () => NOW });
    const snap = await source.fetchSnapshot();
    assert.deepEqual(snap, { drafts: [], fetchedScopes: [] });
  });

  test("a format-changed list page also excludes the prefecture from fetchedScopes (判断記録 37)", async () => {
    // 🛡️ 取得はできたが形式を認識できないページは「発令なし」と
    // 誤認させない。その県は差分対象から外れ、発令中の市区町村が
    // 誤って解除扱いにならない
    const fetchText = stubFetch((url) => {
      if (url.includes("K_PUB_VF_HinanKankokuList")) return "<html><body>redesigned</body></html>";
      return null;
    }, []);
    const source = new EvacuationSource({ fetchText, prefectures: [KANAGAWA], now: () => NOW });
    const snap = await source.fetchSnapshot();
    assert.deepEqual(snap, { drafts: [], fetchedScopes: [] });
  });

  test("a failed detail fetch still drafts from the list entry", async () => {
    const fetchText = stubFetch((url) => {
      if (url.includes("K_PUB_VF_HinanKankokuList")) return fixtureText("evac-list-salesforce.html");
      return null; // 詳細はすべて失敗させる
    }, []);
    const source = new EvacuationSource({ fetchText, prefectures: [KANAGAWA], now: () => NOW });
    const snap = await source.fetchSnapshot();
    assert.deepEqual(snap.fetchedScopes, ["14"]);
    assert.equal(snap.drafts.length, 2);
    assert.ok(snap.drafts.every((d) => d.districts.length === 0));
    // 📌 見出しは一覧側の発表から補う (詳細が無い分の代替)
    assert.ok(snap.drafts.every((d) => d.headline !== ""));
    assert.ok(
      snap.drafts.every((d) => d.headline === "2026年9月20日神奈川県大雨警報（レベル3大雨警報）南部・北部"),
    );
  });
});

describe("Miyagi crawl (fixtures)", () => {
  test("all-lifted latest announcements produce no drafts but keep the scope", async () => {
    const fetchText = stubFetch((url) => {
      if (url.includes("P_PUB_VF_HinanList")) return fixtureText("evac-list-miyagi.html");
      if (url.includes("P_PUB_VF_EvaInfoDetails")) return fixtureText("evac-detail-b-miyagi.html");
      return null;
    }, []);
    const source = new EvacuationSource({ fetchText, prefectures: [MIYAGI], now: () => NOW });
    const snap = await source.fetchSnapshot();
    assert.deepEqual(snap.fetchedScopes, ["04"]);
    assert.deepEqual(snap.drafts, []);
  });
});

describe("Yahoo fallback coverage (exclusion)", () => {
  test("the Yahoo target set is every prefecture except the six official ones", () => {
    assert.equal(ALL_PREFECTURES.length, 47);
    // 📌 除外は公式対応表 (EVAC_PREFECTURES) から導出される一箇所だけ
    assert.deepEqual(
      [...YAHOO_EVAC_EXCLUDED_PREF_CODES].sort(),
      EVAC_PREFECTURES.map((p) => p.prefCode).sort(),
    );
    assert.deepEqual([...YAHOO_EVAC_EXCLUDED_PREF_CODES].sort(), ["04", "10", "11", "12", "14", "20"]);
    assert.equal(YAHOO_EVAC_PREFECTURES.length, 41);
    for (const code of YAHOO_EVAC_EXCLUDED_PREF_CODES) {
      assert.ok(!YAHOO_EVAC_PREFECTURES.some((p) => p.prefCode === code));
    }
  });
});

describe("Yahoo prefecture crawl (fixtures)", () => {
  const OSAKA = YAHOO_EVAC_PREFECTURES.find((p) => p.prefCode === "27") as {
    prefCode: string;
    prefName: string;
  };
  const TOKYO = YAHOO_EVAC_PREFECTURES.find((p) => p.prefCode === "13") as {
    prefCode: string;
    prefName: string;
  };

  test("an issued municipality becomes an unofficial draft keyed by city name", async () => {
    const fetchText = stubFetch((url) => {
      if (url === yahooEvacuationUrl("27")) return fixtureText("evac-yahoo-list-issued.html");
      return null;
    }, []);
    const source = new YahooEvacuationSource({ fetchText, prefectures: [OSAKA] });
    const snap = await source.fetchSnapshot();
    assert.deepEqual(snap.fetchedScopes, ["27"]);
    assert.equal(snap.drafts.length, 1);
    const d = snap.drafts[0];
    assert.equal(d.key, "evacuation:27:島本町");
    assert.equal(d.prefName, "大阪府");
    assert.equal(d.cityCode, "");
    assert.equal(d.status, "issued");
    assert.equal(d.maxLevel, 4);
    assert.equal(d.official, false);
    assert.equal(d.sourceUrl, "https://crisis.yahoo.co.jp/evacuation/27/");
    // 📌 県別ページに無い情報は空で埋める (推測で埋めない)
    assert.equal(d.announcedAt, null);
    assert.deepEqual(d.districts, []);
    assert.equal(d.headline, "");
  });

  test("shelter-only and empty prefectures fetch fine but draft nothing", async () => {
    const fetchText = stubFetch((url) => {
      if (url === yahooEvacuationUrl("27")) return fixtureText("evac-yahoo-list-shelter.html");
      if (url === yahooEvacuationUrl("13")) return fixtureText("evac-yahoo-list-empty.html");
      return null;
    }, []);
    const source = new YahooEvacuationSource({ fetchText, prefectures: [OSAKA, TOKYO] });
    const snap = await source.fetchSnapshot();
    assert.deepEqual([...snap.fetchedScopes].sort(), ["13", "27"]);
    assert.deepEqual(snap.drafts, []);
  });

  test("a failed or unrecognized prefecture is excluded from fetchedScopes", async () => {
    const fetchText = stubFetch((url) => {
      if (url === yahooEvacuationUrl("27")) return "<html><body>メンテナンス中</body></html>";
      return null; // 東京は取得自体が失敗する
    }, []);
    const source = new YahooEvacuationSource({ fetchText, prefectures: [OSAKA, TOKYO] });
    const snap = await source.fetchSnapshot();
    assert.deepEqual(snap, { drafts: [], fetchedScopes: [] });
  });

  test("the default crawl never requests an official prefecture", async () => {
    const calls: string[] = [];
    const fetchText = stubFetch((url) => {
      if (url.startsWith("https://crisis.yahoo.co.jp/evacuation/")) {
        return fixtureText("evac-yahoo-list-empty.html");
      }
      return null;
    }, calls);
    const source = new YahooEvacuationSource({ fetchText });
    const snap = await source.fetchSnapshot();
    assert.equal(snap.fetchedScopes.length, 41);
    assert.equal(calls.length, 41);
    for (const code of YAHOO_EVAC_EXCLUDED_PREF_CODES) {
      assert.ok(!calls.includes(yahooEvacuationUrl(code)), `official prefecture ${code} was crawled`);
    }
  });
});

describe("Saitama crawl (JSON views)", () => {
  test("empty JSON views produce no drafts", async () => {
    const fetchText = stubFetch((url) => {
      if (url.includes("/json-files/bousai_view/")) return fixtureText("evac-saitama-empty.json");
      return null;
    }, []);
    const source = new EvacuationSource({ fetchText, prefectures: [SAITAMA], now: () => NOW });
    const snap = await source.fetchSnapshot();
    assert.deepEqual(snap, { drafts: [], fetchedScopes: ["11"] });
  });

  test("an issued municipality becomes a draft keyed by its JIS code", async () => {
    // 📌 発令中の実 JSON は取得できていないため、県の area.js が
    // 読む形式どおりに組み立てた入力を使う (convert 側テストと同様)
    const active = JSON.stringify({
      articleInfo: { dispNumberInfo: 1 },
      EvacuationInfo: [
        {
          IssueInfo: { municipality: { code: "112194" } },
          process: { segment: "発令", IssueDatetime: "2026/08/13 05:42" },
        },
      ],
    });
    const fetchText = stubFetch((url) => {
      if (url.includes("evacuation_kenou_area.json")) return active;
      if (url.includes("/json-files/bousai_view/")) return "{}";
      return null;
    }, []);
    const source = new EvacuationSource({ fetchText, prefectures: [SAITAMA], now: () => NOW });
    const snap = await source.fetchSnapshot();
    assert.equal(snap.drafts.length, 1);
    const d = snap.drafts[0];
    assert.equal(d.key, "evacuation:11:11219"); // 6桁コードの先頭5桁が JIS
    assert.equal(d.cityCode, "11219");
    assert.equal(d.cityName, "上尾市"); // コード→名称表で補完
    assert.equal(d.announcedAt, "2026/08/13 05:42");
    assert.deepEqual(d.districts, []); // JSON ビューに地区内訳は無い
  });

  test("one failing area view excludes the whole prefecture", async () => {
    const fetchText = stubFetch((url) => {
      if (url.includes("evacuation_tone_area.json")) return null; // 利根地域だけ失敗
      if (url.includes("/json-files/bousai_view/")) return "{}";
      return null;
    }, []);
    const source = new EvacuationSource({ fetchText, prefectures: [SAITAMA], now: () => NOW });
    const snap = await source.fetchSnapshot();
    assert.deepEqual(snap.fetchedScopes, []);
  });
});
