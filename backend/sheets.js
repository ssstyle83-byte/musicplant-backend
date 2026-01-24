/**
 * backend/sheets.js  (캐시 적용 완성본 / 그대로 붙여넣기)
 *
 * ✅ 포함 기능
 * - Google Sheets 읽기/쓰기 (서비스계정)
 * - Companies / Products / Prices / Orders 처리
 * - 성능 최적화:
 *   1) Prices 전체를 한 번에 읽어 캐시 (N+1 제거)
 *   2) Products / Companies도 TTL 캐시
 *   3) batchGet(한번에 여러 range 읽기) 유틸 포함
 *
 * ✅ .env 지원
 * (권장) GOOGLE_SERVICE_ACCOUNT_JSON=./service-account.json
 * + GOOGLE_SHEET_ID=...
 *
 * (대안) GOOGLE_SERVICE_ACCOUNT_EMAIL / GOOGLE_PRIVATE_KEY 도 지원
 */

require("dotenv").config();
const fs = require("fs");
const path = require("path");
const { google } = require("googleapis");

// -------------------- ENV --------------------
const SHEET_ID = process.env.GOOGLE_SHEET_ID;

if (!SHEET_ID) {
  throw new Error("환경변수 GOOGLE_SHEET_ID 가 필요합니다.");
}

// (권장) 서비스계정 JSON 파일
const JSON_PATH = process.env.GOOGLE_SERVICE_ACCOUNT_JSON
  ? path.resolve(process.cwd(), process.env.GOOGLE_SERVICE_ACCOUNT_JSON)
  : null;

let SA_EMAIL = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || "";
let PRIVATE_KEY = (process.env.GOOGLE_PRIVATE_KEY || "").replace(/\\n/g, "\n");

if (JSON_PATH) {
  if (!fs.existsSync(JSON_PATH)) {
    throw new Error(`서비스계정 JSON 파일을 찾을 수 없습니다: ${JSON_PATH}`);
  }
  const keyFile = JSON.parse(fs.readFileSync(JSON_PATH, "utf8"));
  SA_EMAIL = keyFile.client_email;
  PRIVATE_KEY = keyFile.private_key;
}

if (!SA_EMAIL || !PRIVATE_KEY) {
  throw new Error(
    "서비스계정 정보가 부족합니다. GOOGLE_SERVICE_ACCOUNT_JSON(권장) 또는 GOOGLE_SERVICE_ACCOUNT_EMAIL/GOOGLE_PRIVATE_KEY 를 설정하세요."
  );
}

// -------------------- Google Sheets Client --------------------
function getSheetsClient() {
  const auth = new google.auth.JWT({
    email: SA_EMAIL,
    key: PRIVATE_KEY,
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  });
  return google.sheets({ version: "v4", auth });
}

// -------------------- Utils --------------------
function normalizePhone(input) {
  // 숫자만 남기기
  let p = String(input || "").replace(/\D/g, "");

  // +82 / 82로 시작하면 국내 번호로 변환
  // 예: 821012345678 -> 01012345678
  if (p.startsWith("82")) {
    p = p.slice(2);
    if (!p.startsWith("0")) p = "0" + p;
  }

  return p;
}

function rowsToObjects(values) {
  if (!values || values.length === 0) return [];
  const [header, ...rows] = values;
  return rows.map((r) => {
    const obj = {};
    header.forEach((h, i) => (obj[h] = r[i] ?? ""));
    return obj;
  });
}

function colLetter(idx) {
  let n = idx + 1;
  let s = "";
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

async function readRange(range) {
  const sheets = getSheetsClient();
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: SHEET_ID,
    range,
  });
  return res.data.values || [];
}

async function batchReadRanges(ranges) {
  // ranges: ["Companies!A1:F", "Products!A1:D", ...]
  const sheets = getSheetsClient();
  const res = await sheets.spreadsheets.values.batchGet({
    spreadsheetId: SHEET_ID,
    ranges,
  });
  const valueRanges = res.data.valueRanges || [];
  // { [range]: values }
  const out = {};
  for (const vr of valueRanges) {
    out[vr.range] = vr.values || [];
  }
  return out;
}

async function writeCell(rangeA1, value) {
  const sheets = getSheetsClient();
  await sheets.spreadsheets.values.update({
    spreadsheetId: SHEET_ID,
    range: rangeA1,
    valueInputOption: "RAW",
    requestBody: { values: [[value]] },
  });
}

async function updateRange(range, values) {
  const sheets = getSheetsClient();
  await sheets.spreadsheets.values.update({
    spreadsheetId: SHEET_ID,
    range,
    valueInputOption: "RAW",
    requestBody: { values },
  });
}

async function appendRange(range, values) {
  const sheets = getSheetsClient();
  await sheets.spreadsheets.values.append({
    spreadsheetId: SHEET_ID,
    range,
    valueInputOption: "RAW",
    insertDataOption: "INSERT_ROWS",
    requestBody: { values },
  });
}

// -------------------- TTL Cache --------------------
const cache = {
  companies: { ts: 0, ttl: 60_000, data: null }, // 60초
  products: { ts: 0, ttl: 10_000, data: null }, // 10초
  prices: { ts: 0, ttl: 60_000, data: null }, // 60초
};

function isFresh(entry) {
  return entry.data && Date.now() - entry.ts < entry.ttl;
}

function invalidate(keys = []) {
  for (const k of keys) {
    if (cache[k]) cache[k] = { ...cache[k], ts: 0, data: null };
  }
}

// -------------------- Cached Loaders --------------------
async function getCompaniesCached() {
  if (isFresh(cache.companies)) return cache.companies.data;

  const values = await readRange("Companies!A1:F");
  const list = rowsToObjects(values);

  cache.companies = { ...cache.companies, ts: Date.now(), data: list };
  return list;
}

async function getProductsCached() {
  if (isFresh(cache.products)) return cache.products.data;

  const values = await readRange("Products!A1:D");
  const list = rowsToObjects(values).map((p) => ({
    id: String(p.id),
    name: String(p.name),
    stock: Number(p.stock || 0),
    status: String(p.status || ""),
  }));

  cache.products = { ...cache.products, ts: Date.now(), data: list };
  return list;
}

async function getPricesTableCached() {
  if (isFresh(cache.prices)) return cache.prices.data;

  // Prices 헤더: productId | VVIP | VIP | 일반
  const values = await readRange("Prices!A1:D");
  const list = rowsToObjects(values);

  const table = { VVIP: {}, VIP: {}, 일반: {} };
  for (const row of list) {
    const pid = String(row.productId || "");
    if (!pid) continue;
    table.VVIP[pid] = Number(row.VVIP || 0);
    table.VIP[pid] = Number(row.VIP || 0);
    table.일반[pid] = Number(row.일반 || 0);
  }

  cache.prices = { ...cache.prices, ts: Date.now(), data: table };
  return table;
}

// -------------------- Companies API --------------------
async function findCompanyByTelegramId(chatId) {
  const list = await getCompaniesCached();
  return (
    list.find(
      (c) =>
        String(c.telegramId) === String(chatId) &&
        String(c.active).toUpperCase() === "TRUE"
    ) || null
  );
}

async function findCompanyByPhone(phoneRaw) {
  const phone = normalizePhone(phoneRaw);
  const list = await getCompaniesCached();
  return (
    list.find(
      (c) =>
        normalizePhone(c.phone) === phone &&
        String(c.active).toUpperCase() === "TRUE"
    ) || null
  );
}

async function updateCompanyTelegramIdByCode(companyCode, chatId) {
  const values = await readRange("Companies!A1:F");
  if (values.length < 2) return false;

  const header = values[0];
  const rows = values.slice(1);

  const codeIdx = header.indexOf("code");
  const telegramIdx = header.indexOf("telegramId");
  if (codeIdx < 0 || telegramIdx < 0) {
    throw new Error('Companies 시트 헤더에 "code", "telegramId"가 필요합니다.');
  }

  const rowIndex = rows.findIndex((r) => String(r[codeIdx]) === String(companyCode));
  if (rowIndex === -1) return false;

  const sheetRow = rowIndex + 2;
  const col = colLetter(telegramIdx);

  await writeCell(`Companies!${col}${sheetRow}`, String(chatId));

  // 회사 캐시는 갱신(telegramId가 바뀌었으니)
  invalidate(["companies"]);
  return true;
}

// -------------------- Products API --------------------
async function listProducts() {
  return await getProductsCached();
}

async function updateProductStock(productId, newStock) {
  const values = await readRange("Products!A1:D");
  if (values.length < 2) return false;

  const header = values[0];
  const rows = values.slice(1);

  const idIdx = header.indexOf("id");
  const stockIdx = header.indexOf("stock");
  const statusIdx = header.indexOf("status");

  if (idIdx < 0 || stockIdx < 0) {
    throw new Error('Products 시트 헤더에 "id", "stock"가 필요합니다.');
  }

  const rowIndex = rows.findIndex((r) => String(r[idIdx]) === String(productId));
  if (rowIndex === -1) return false;

  const sheetRow = rowIndex + 2;

  // stock 업데이트
  await writeCell(`Products!${colLetter(stockIdx)}${sheetRow}`, String(newStock));

  // status 업데이트(있으면)
  if (statusIdx >= 0) {
    const status = Number(newStock) > 0 ? "판매중" : "품절";
    await writeCell(`Products!${colLetter(statusIdx)}${sheetRow}`, status);
  }

  // 재고 바뀌었으니 products 캐시 무효화
  invalidate(["products"]);
  return true;
}

// -------------------- Prices API (캐시 기반) --------------------
async function getUnitPrice(grade, productId) {
  const t = await getPricesTableCached();
  return Number(t?.[grade]?.[productId] || 0);
}

// -------------------- Orders API --------------------
async function appendOrders(orderRows) {
  // Orders!A1:L 헤더 기준
  await appendRange("Orders!A1:L", orderRows);
  // 주문은 캐시를 별도로 두지 않았지만, 필요하면 여기에 invalidate 로직 추가 가능
}

async function listOrdersByCompanyCode(companyCode) {
  const values = await readRange("Orders!A1:L");
  const list = rowsToObjects(values);

  return list
    .filter((o) => String(o.companyCode) === String(companyCode))
    .map((o) => ({
      id: o.id,
      companyCode: o.companyCode,
      companyName: o.companyName,
      grade: o.grade,
      productId: o.productId,
      productName: o.productName,
      quantity: Number(o.quantity || 0),
      unitPrice: Number(o.unitPrice || 0),
      totalPrice: Number(o.totalPrice || 0),
      status: o.status,
      createdAt: o.createdAt,
      updatedAt: o.updatedAt,
    }));
}

// -------------------- (옵션) 빠른 웜업: 서버 시작 시 캐시 미리 채우기 --------------------
async function warmupCaches() {
  // 실패해도 서비스는 계속 돌도록 try/catch
  try {
    // batchGet으로 한번에 끌어오고 싶다면 여기서 사용 가능
    // 현재는 단순 호출
    await Promise.all([getCompaniesCached(), getProductsCached(), getPricesTableCached()]);
  } catch (e) {
    // 로그만 남기고 무시
    console.error("⚠️ warmupCaches failed:", e?.message || e);
  }
}

module.exports = {
  // utils
  normalizePhone,
  invalidate,
  warmupCaches,

  // companies
  findCompanyByTelegramId,
  findCompanyByPhone,
  updateCompanyTelegramIdByCode,

  // products
  listProducts,
  updateProductStock,

  // prices
  getUnitPrice,

  // orders
  appendOrders,
  listOrdersByCompanyCode,

  // low-level (필요시)
  readRange,
  batchReadRanges,
  updateRange,
  appendRange,
};

