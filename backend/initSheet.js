// backend/initSheet.js
require("dotenv").config();
const { google } = require("googleapis");

const SHEET_ID = process.env.GOOGLE_SHEET_ID;
const SA_EMAIL = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
const PRIVATE_KEY = (process.env.GOOGLE_PRIVATE_KEY || "").replace(/\\n/g, "\n");

if (!SHEET_ID || !SA_EMAIL || !PRIVATE_KEY) {
  console.error("❌ .env에 GOOGLE_SHEET_ID / GOOGLE_SERVICE_ACCOUNT_EMAIL / GOOGLE_PRIVATE_KEY 를 넣어주세요.");
  process.exit(1);
}

const sheets = (() => {
  const auth = new google.auth.JWT({
    email: SA_EMAIL,
    key: PRIVATE_KEY,
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  });
  return google.sheets({ version: "v4", auth });
})();

// 초기 데이터 (원하는대로 바꾸세요)
const companies = [
  { code: "S001", name: "A뮤직", grade: "VVIP", phone: "01030852091" },
  { code: "S002", name: "B엔터", grade: "VIP",  phone: "01036798252" },
];

const products = [
  { id: "P001", name: "NewJeans - Get Up", stock: 320, status: "판매중" },
  { id: "P002", name: "SEVENTEEN - SEVENTEENTH HEAVEN", stock: 150, status: "판매중" },
  { id: "P003", name: "IVE - I've MINE", stock: 200, status: "판매중" },
  { id: "P004", name: "Stray Kids - MAXIDENT", stock: 80, status: "판매중" },
  { id: "P005", name: "LE SSERAFIM - UNFORGIVEN", stock: 0, status: "품절" },
];

const priceTable = {
  VVIP: { P001: 11000, P002: 10500, P003: 11500, P004: 10000, P005: 11000 },
  VIP:  { P001: 12500, P002: 12000, P003: 13000, P004: 11500, P005: 12500 },
  일반: { P001: 14000, P002: 13500, P003: 14500, P004: 13000, P005: 14000 },
};

async function ensureSheet(title) {
  const meta = await sheets.spreadsheets.get({ spreadsheetId: SHEET_ID });
  const exists = meta.data.sheets?.some(s => s.properties?.title === title);
  if (exists) return;

  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: SHEET_ID,
    requestBody: { requests: [{ addSheet: { properties: { title } } }] },
  });
}

async function clear(range) {
  await sheets.spreadsheets.values.clear({ spreadsheetId: SHEET_ID, range });
}

async function update(range, values) {
  await sheets.spreadsheets.values.update({
    spreadsheetId: SHEET_ID,
    range,
    valueInputOption: "RAW",
    requestBody: { values },
  });
}

async function main() {
  for (const t of ["Companies", "Products", "Prices", "Orders"]) {
    await ensureSheet(t);
  }

  // Companies
  await clear("Companies!A1:F");
  await update("Companies!A1:F", [
    ["code", "name", "grade", "phone", "telegramId", "active"],
    ...companies.map(c => [c.code, c.name, c.grade, c.phone, "", "TRUE"]),
  ]);

  // Products
  await clear("Products!A1:D");
  await update("Products!A1:D", [
    ["id", "name", "stock", "status"],
    ...products.map(p => [p.id, p.name, String(p.stock), p.status]),
  ]);

  // Prices
  await clear("Prices!A1:D");
  await update("Prices!A1:D", [
    ["productId", "VVIP", "VIP", "일반"],
    ...products.map(p => [
      p.id,
      String(priceTable.VVIP?.[p.id] ?? 0),
      String(priceTable.VIP?.[p.id] ?? 0),
      String(priceTable.일반?.[p.id] ?? 0),
    ]),
  ]);

  // Orders header
  await clear("Orders!A1:L");
  await update("Orders!A1:L", [[
    "id","companyCode","companyName","grade",
    "productId","productName",
    "quantity","unitPrice","totalPrice",
    "status","createdAt","updatedAt"
  ]]);

  console.log("✅ 시트 초기화 완료 (Companies/Products/Prices/Orders)");
}

main().catch(e => {
  console.error("❌ 실패:", e);
  process.exit(1);
});

