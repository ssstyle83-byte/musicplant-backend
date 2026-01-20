// backend/sheets.js
const { google } = require("googleapis");

const SHEET_ID = process.env.GOOGLE_SHEET_ID;
const SA_EMAIL = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
const PRIVATE_KEY = (process.env.GOOGLE_PRIVATE_KEY || "").replace(/\\n/g, "\n");

function getSheetsClient() {
  const auth = new google.auth.JWT({
    email: SA_EMAIL,
    key: PRIVATE_KEY,
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  });
  return google.sheets({ version: "v4", auth });
}

function normalizePhone(input) {
  let p = String(input || "").replace(/\D/g, ""); // 숫자만

  // 1) +82 / 82로 시작하면 한국번호로 변환
  // 예: 821012345678 -> 01012345678
  if (p.startsWith("82")) {
    p = p.slice(2);
    if (!p.startsWith("0")) p = "0" + p;
  }

  // 2) 010XXXXXXXX 길이 맞추기(기본적인 검증)
  // 9~11자리 정도는 통과, 너무 짧으면 그대로 반환
  return p;
}


async function readRange(range) {
  const sheets = getSheetsClient();
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: SHEET_ID,
    range,
  });
  return res.data.values || [];
}

async function writeRange(range, values) {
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

function rowsToObjects(values) {
  if (!values || values.length === 0) return [];
  const [header, ...rows] = values;
  return rows.map(r => {
    const obj = {};
    header.forEach((h, i) => (obj[h] = r[i] ?? ""));
    return obj;
  });
}

// -------------------- Companies --------------------
async function findCompanyByTelegramId(chatId) {
  const values = await readRange("Companies!A1:F");
  const list = rowsToObjects(values);
  return list.find(c => String(c.telegramId) === String(chatId) && String(c.active).toUpperCase() === "TRUE") || null;
}

async function findCompanyByPhone(phoneRaw) {
  const phone = normalizePhone(phoneRaw);
  const values = await readRange("Companies!A1:F");
  const list = rowsToObjects(values);
  return list.find(c => normalizePhone(c.phone) === phone && String(c.active).toUpperCase() === "TRUE") || null;
}

// 회사 row 찾아 telegramId 업데이트
async function updateCompanyTelegramIdByCode(companyCode, chatId) {
  const sheets = getSheetsClient();
  const values = await readRange("Companies!A1:F");
  if (values.length < 2) return false;

  const header = values[0];
  const rows = values.slice(1);

  const codeIdx = header.indexOf("code");
  const telegramIdx = header.indexOf("telegramId");
  if (codeIdx < 0 || telegramIdx < 0) throw new Error("Companies 헤더에 code/telegramId가 필요합니다.");

  const rowIndex = rows.findIndex(r => String(r[codeIdx]) === String(companyCode));
  if (rowIndex === -1) return false;

  // 시트 row 번호: header가 1행이므로 +2
  const sheetRow = rowIndex + 2;
  const col = colLetter(telegramIdx);

  await sheets.spreadsheets.values.update({
    spreadsheetId: SHEET_ID,
    range: `Companies!${col}${sheetRow}`,
    valueInputOption: "RAW",
    requestBody: { values: [[String(chatId)]] },
  });

  return true;
}

// -------------------- Products --------------------
async function listProducts() {
  const values = await readRange("Products!A1:D");
  const list = rowsToObjects(values);
  return list.map(p => ({
    id: String(p.id),
    name: String(p.name),
    stock: Number(p.stock || 0),
    status: String(p.status || ""),
  }));
}

async function updateProductStock(productId, newStock) {
  const sheets = getSheetsClient();
  const values = await readRange("Products!A1:D");
  if (values.length < 2) return false;

  const header = values[0];
  const rows = values.slice(1);

  const idIdx = header.indexOf("id");
  const stockIdx = header.indexOf("stock");
  const statusIdx = header.indexOf("status");

  const rowIndex = rows.findIndex(r => String(r[idIdx]) === String(productId));
  if (rowIndex === -1) return false;

  const sheetRow = rowIndex + 2;

  const stockCol = colLetter(stockIdx);
  await sheets.spreadsheets.values.update({
    spreadsheetId: SHEET_ID,
    range: `Products!${stockCol}${sheetRow}`,
    valueInputOption: "RAW",
    requestBody: { values: [[String(newStock)]] },
  });

  if (statusIdx >= 0) {
    const statusCol = colLetter(statusIdx);
    const status = Number(newStock) > 0 ? "판매중" : "품절";
    await sheets.spreadsheets.values.update({
      spreadsheetId: SHEET_ID,
      range: `Products!${statusCol}${sheetRow}`,
      valueInputOption: "RAW",
      requestBody: { values: [[status]] },
    });
  }

  return true;
}

// -------------------- Prices --------------------
async function getUnitPrice(grade, productId) {
  const values = await readRange("Prices!A1:D");
  if (values.length < 2) return 0;

  const header = values[0]; // productId, VVIP, VIP, 일반
  const rows = values.slice(1);

  const pidIdx = header.indexOf("productId");
  const gradeIdx = header.indexOf(grade);
  if (pidIdx < 0 || gradeIdx < 0) return 0;

  const row = rows.find(r => String(r[pidIdx]) === String(productId));
  if (!row) return 0;

  return Number(row[gradeIdx] || 0);
}

// -------------------- Orders --------------------
async function appendOrders(orderRows) {
  await appendRange("Orders!A1:L", orderRows);
}

async function listOrdersByCompanyCode(companyCode) {
  const values = await readRange("Orders!A1:L");
  const list = rowsToObjects(values);
  return list
    .filter(o => String(o.companyCode) === String(companyCode))
    .map(o => ({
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

// A,B,C...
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

module.exports = {
  normalizePhone,
  findCompanyByTelegramId,
  findCompanyByPhone,
  updateCompanyTelegramIdByCode,
  listProducts,
  updateProductStock,
  getUnitPrice,
  appendOrders,
  listOrdersByCompanyCode,
};

