process.on("unhandledRejection", (err) => {
  console.error("\n❌ unhandledRejection");
  console.error("message:", err?.message);
  console.error("code:", err?.code);
  console.error("status:", err?.response?.status);
  console.error("statusText:", err?.response?.statusText);
  console.error("data:", JSON.stringify(err?.response?.data, null, 2));
});

process.on("uncaughtException", (err) => {
  console.error("\n❌ uncaughtException");
  console.error("message:", err?.message);
  console.error("code:", err?.code);
  console.error("status:", err?.response?.status);
  console.error("statusText:", err?.response?.statusText);
  console.error("data:", JSON.stringify(err?.response?.data, null, 2));
  process.exit(1);
});



// backend/server.js
require("dotenv").config();

const TelegramBot = require("node-telegram-bot-api");
const express = require("express");
const cors = require("cors");
const bodyParser = require("body-parser");

const {
  normalizePhone,
  findCompanyByTelegramId,
  findCompanyByPhone,
  updateCompanyTelegramIdByCode,
  listProducts,
  updateProductStock,
  getUnitPrice,
  appendOrders,
  listOrdersByCompanyCode,
} = require("./sheets");

const TELEGRAM_TOKEN = process.env.TELEGRAM_TOKEN;
if (!TELEGRAM_TOKEN) {
  console.error("❌ TELEGRAM_TOKEN 이 필요합니다 (.env 확인)");
  process.exit(1);
}

const bot = new TelegramBot(TELEGRAM_TOKEN, { polling: true });

const app = express();
const PORT = 3001;

app.use(cors());
app.use(bodyParser.json());

// ==================== 세션 ====================
const userSessions = {};
function getSession(chatId) {
  if (!userSessions[chatId]) {
    userSessions[chatId] = { companyCode: null, cart: {}, currentStep: "main" };
  }
  return userSessions[chatId];
}

// ==================== 유틸 ====================
function generateOrderId() {
  return `ORD${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
}

// ==================== 키보드 ====================
function getMainKeyboard() {
  return {
    reply_markup: {
      keyboard: [
        [{ text: "📦 재고 확인" }, { text: "🛒 주문하기" }],
        [{ text: "📋 주문 내역" }, { text: "ℹ️ 내 정보" }],
      ],
      resize_keyboard: true,
    },
  };
}

// 전화번호 공유 버튼 (핵심)
function getPhoneShareKeyboard() {
  return {
    reply_markup: {
      keyboard: [[{ text: "📱 전화번호 공유", request_contact: true }]],
      resize_keyboard: true,
      one_time_keyboard: true,
    },
  };
}

async function getProductKeyboard(grade) {
  const products = await listProducts();
  const available = products.filter(p => p.stock > 0);

  const buttons = await Promise.all(
    available.map(async p => {
      const price = await getUnitPrice(grade, p.id);
      return [{ text: `${p.name} (${price.toLocaleString()}원)`, callback_data: `product_${p.id}` }];
    })
  );

  buttons.push([{ text: "⬅️ 메인 메뉴", callback_data: "main_menu" }]);
  return { reply_markup: { inline_keyboard: buttons } };
}

function getQuantityKeyboard(productId) {
  return {
    reply_markup: {
      inline_keyboard: [
        [
          { text: "-10", callback_data: `qty_${productId}_-10` },
          { text: "-1", callback_data: `qty_${productId}_-1` },
          { text: "+1", callback_data: `qty_${productId}_+1` },
          { text: "+10", callback_data: `qty_${productId}_+10` },
        ],
        [
          { text: "🛒 장바구니 담기", callback_data: `addcart_${productId}` },
          { text: "⬅️ 뒤로", callback_data: "order_menu" },
        ],
      ],
    },
  };
}

function getCartKeyboard() {
  return {
    reply_markup: {
      inline_keyboard: [
        [
          { text: "✅ 주문 확정", callback_data: "confirm_order" },
          { text: "🗑️ 장바구니 비우기", callback_data: "clear_cart" },
        ],
        [{ text: "⬅️ 계속 쇼핑", callback_data: "order_menu" }],
      ],
    },
  };
}

// ==================== 로그인(전화번호 기반) ====================

// /start
bot.onText(/\/start/, async (msg) => {
  const chatId = msg.chat.id;
  const session = getSession(chatId);

  try {
  // 1) 이미 telegramId 매핑된 회사면 바로 로그인
    const company = await findCompanyByTelegramId(chatId);
    if (company) {
      session.companyCode = company.code;
      session.currentStep = "main";
      session.cart = {};

      await bot.sendMessage(chatId,
      `✅ *${company.name}님, 환영합니다!*\n메뉴를 선택해주세요 👇`,
      { parse_mode: "Markdown", ...getMainKeyboard() });
      return;
    }

  // 2) 아니면 전화번호 공유 요청
    session.currentStep = "auth_phone";
    await bot.sendMessage(chatId,
    "🎵 *뮤직플랜트 유통 주문 시스템*\n\n" +
      "로그인을 위해 *전화번호 공유*를 해주세요.\n" +
      "아래 버튼을 누르면 등록된 업체와 자동으로 연결됩니다.",
    { parse_mode: "Markdown", ...getPhoneShareKeyboard() }
    );
  }  catch (e) {
      console.error("❌ /start error:", e?.message);
      console.error("❌ /start response data:", JSON.stringify(e?.response?.data, null, 2));
      await bot.sendMessage(chatId, "⚠️ 구글시트 연결 오류가 발생했습니다. 관리자에게 문의해주세요.");
    }
});
console.log("PHONE KEYBOARD:", JSON.stringify(getPhoneShareKeyboard(), null, 2));

// 메시지
bot.on("message", async (msg) => {
  const chatId = msg.chat.id;
  const session = getSession(chatId);

  // (A) 연락처 공유를 받은 경우
  if (msg.contact && msg.contact.phone_number) {
    const phone = normalizePhone(msg.contact.phone_number);
    const company = await findCompanyByPhone(phone);

    if (!company) {
      session.currentStep = "auth_phone";
      await bot.sendMessage(chatId, "❌ 등록되지 않은 전화번호입니다.\n담당자에게 문의해주세요.");
      return;
    }

    // telegramId 저장
    await updateCompanyTelegramIdByCode(company.code, chatId);

    session.companyCode = company.code;
    session.currentStep = "main";
    session.cart = {};

    await bot.sendMessage(
      chatId,
      `✅ *인증 완료!*\n\n업체명: ${company.name}\n\n메뉴를 선택해주세요 👇`,
      { parse_mode: "Markdown", ...getMainKeyboard() }
    );
    return;
  }

  const text = msg.text || "";
  if (text.startsWith("/")) return;

  // 전화번호 인증 상태인데 텍스트로 뭐가 오면 안내
  if (session.currentStep === "auth_phone") {
    await bot.sendMessage(
      chatId,
      "📱 아래 *전화번호 공유* 버튼을 눌러 연락처를 공유해주세요.",
      { parse_mode: "Markdown", ...getPhoneShareKeyboard() }
    );
    return;
  }

  // 회사 정보 확인 (telegramId로 다시 조회)
  const company = await findCompanyByTelegramId(chatId);
  if (!company) {
    session.currentStep = "auth_phone";
    await bot.sendMessage(chatId, "먼저 /start로 시작한 뒤 전화번호를 공유해주세요.", getPhoneShareKeyboard());
    return;
  }

  // 📦 재고 확인
  if (text === "📦 재고 확인") {
    const products = await listProducts();
    let message = `📦 *재고 현황* (${company.grade} 등급)\n\n`;

    for (const product of products) {
      const price = await getUnitPrice(company.grade, product.id);
      const stockIcon = product.stock > 100 ? "🟢" : product.stock > 0 ? "🟡" : "🔴";

      message += `${stockIcon} *${product.name}*\n`;
      message += `   재고: ${product.stock}장 | ${price.toLocaleString()}원\n\n`;
    }

    await bot.sendMessage(chatId, message, { parse_mode: "Markdown" });
  }

  // 🛒 주문하기
  else if (text === "🛒 주문하기") {
    const products = await listProducts();
    const available = products.filter(p => p.stock > 0);

    if (available.length === 0) {
      await bot.sendMessage(chatId, "😢 현재 주문 가능한 상품이 없습니다.");
      return;
    }

    await bot.sendMessage(chatId, "🛒 *주문할 상품을 선택하세요*", {
      parse_mode: "Markdown",
      ...(await getProductKeyboard(company.grade)),
    });
  }

  // 📋 주문 내역
  else if (text === "📋 주문 내역") {
    const myOrders = await listOrdersByCompanyCode(company.code);

    if (myOrders.length === 0) {
      await bot.sendMessage(chatId, "주문 내역이 없습니다.");
      return;
    }

    let message = "📋 *주문 내역*\n\n";
    myOrders.slice(-10).reverse().forEach(order => {
      const statusIcon = order.status === "출고완료" ? "✅" : "⏳";
      message += `${statusIcon} *${order.productName}*\n`;
      message += `   수량: ${order.quantity}장\n`;
      message += `   금액: ${order.totalPrice.toLocaleString()}원\n`;
      message += `   상태: ${order.status}\n`;
      message += `   일시: ${new Date(order.createdAt).toLocaleDateString("ko-KR")}\n\n`;
    });

    await bot.sendMessage(chatId, message, { parse_mode: "Markdown" });
  }

  // ℹ️ 내 정보
  else if (text === "ℹ️ 내 정보") {
    const myOrders = await listOrdersByCompanyCode(company.code);
    const totalOrders = myOrders.length;
    const totalAmount = myOrders.reduce((sum, o) => sum + o.totalPrice, 0);

    let message = `ℹ️ *내 정보*\n\n`;
    message += `업체명: ${company.name}\n`;
    message += `등급: ${company.grade}\n\n`;
    message += `총 주문 횟수: ${totalOrders}건\n`;
    message += `총 주문 금액: ${totalAmount.toLocaleString()}원\n`;

    await bot.sendMessage(chatId, message, { parse_mode: "Markdown" });
  }
});

// ==================== 콜백 ====================
bot.on("callback_query", async (query) => {
  const chatId = query.message.chat.id;
  const data = query.data;
  const session = getSession(chatId);

  const company = await findCompanyByTelegramId(chatId);
  if (!company) {
    await bot.answerCallbackQuery(query.id, { text: "먼저 /start 후 전화번호를 공유해주세요." });
    return;
  }

  // 메인 메뉴
  if (data === "main_menu") {
    await bot.editMessageText("메인 메뉴로 돌아갑니다.", {
      chat_id: chatId,
      message_id: query.message.message_id,
    });
    await bot.sendMessage(chatId, "원하시는 메뉴를 선택해주세요 👇", getMainKeyboard());
  }

  // 상품 선택
  else if (data.startsWith("product_")) {
    const productId = data.replace("product_", "");
    const products = await listProducts();
    const product = products.find(p => p.id === productId);
    if (!product) {
      await bot.answerCallbackQuery(query.id, { text: "상품을 찾을 수 없습니다." });
      return;
    }

    const price = await getUnitPrice(company.grade, productId);
    if (!session.cart[productId]) session.cart[productId] = 0;

    await bot.editMessageText(
      `🛒 *${product.name}*\n\n` +
        `재고: ${product.stock}장\n` +
        `단가: ${price.toLocaleString()}원 (${company.grade})\n\n` +
        `수량: *${session.cart[productId]}장*\n` +
        `소계: *${(session.cart[productId] * price).toLocaleString()}원*`,
      {
        chat_id: chatId,
        message_id: query.message.message_id,
        parse_mode: "Markdown",
        ...getQuantityKeyboard(productId),
      }
    );
  }

  // 수량 조절
  else if (data.startsWith("qty_")) {
    const parts = data.split("_");
    const productId = parts[1];
    const change = parseInt(parts[2], 10);

    const products = await listProducts();
    const product = products.find(p => p.id === productId);
    if (!product) {
      await bot.answerCallbackQuery(query.id, { text: "상품을 찾을 수 없습니다." });
      return;
    }

    const price = await getUnitPrice(company.grade, productId);
    if (!session.cart[productId]) session.cart[productId] = 0;

    const newQty = session.cart[productId] + change;
    if (newQty < 0) {
      await bot.answerCallbackQuery(query.id, { text: "수량은 0 이하가 될 수 없습니다." });
      return;
    }
    if (newQty > product.stock) {
      await bot.answerCallbackQuery(query.id, { text: `재고가 부족합니다. (최대: ${product.stock}장)` });
      return;
    }

    session.cart[productId] = newQty;

    await bot.editMessageText(
      `🛒 *${product.name}*\n\n` +
        `재고: ${product.stock}장\n` +
        `단가: ${price.toLocaleString()}원 (${company.grade})\n\n` +
        `수량: *${session.cart[productId]}장*\n` +
        `소계: *${(session.cart[productId] * price).toLocaleString()}원*`,
      {
        chat_id: chatId,
        message_id: query.message.message_id,
        parse_mode: "Markdown",
        ...getQuantityKeyboard(productId),
      }
    );

    await bot.answerCallbackQuery(query.id);
  }

  // 장바구니 담기
  else if (data.startsWith("addcart_")) {
    const productId = data.replace("addcart_", "");
    if (!session.cart[productId] || session.cart[productId] === 0) {
      await bot.answerCallbackQuery(query.id, { text: "수량을 선택해주세요." });
      return;
    }

    await bot.answerCallbackQuery(query.id, { text: "✅ 장바구니에 추가되었습니다!" });

    // 장바구니 요약
    const products = await listProducts();
    let cartMessage = "🛒 *장바구니*\n\n";
    let totalAmount = 0;

    for (const [pid, qty] of Object.entries(session.cart)) {
      if (qty > 0) {
        const p = products.find(x => x.id === pid);
        const price = await getUnitPrice(company.grade, pid);
        const subtotal = price * qty;
        totalAmount += subtotal;

        cartMessage += `📦 ${p?.name || pid}\n`;
        cartMessage += `   ${qty}장 × ${price.toLocaleString()}원 = ${subtotal.toLocaleString()}원\n\n`;
      }
    }

    cartMessage += `💰 *총 금액: ${totalAmount.toLocaleString()}원*`;

    await bot.sendMessage(chatId, cartMessage, { parse_mode: "Markdown", ...getCartKeyboard() });
  }

  // 주문 확정
  else if (data === "confirm_order") {
    const cartItems = Object.entries(session.cart).filter(([_, qty]) => qty > 0);
    if (cartItems.length === 0) {
      await bot.answerCallbackQuery(query.id, { text: "장바구니가 비어있습니다." });
      return;
    }

    const products = await listProducts();
    const now = new Date().toISOString();

    // 1) 재고 체크 + 주문 row 생성
    const orderRows = [];
    const newOrders = [];

    for (const [productId, quantity] of cartItems) {
      const qty = Number(quantity);
      const p = products.find(x => x.id === productId);
      if (!p) {
        await bot.answerCallbackQuery(query.id, { text: "상품 정보가 없습니다." });
        return;
      }
      if (qty > p.stock) {
        await bot.answerCallbackQuery(query.id, { text: `재고 부족: ${p.name} (최대 ${p.stock}장)` });
        return;
      }

      const unitPrice = await getUnitPrice(company.grade, productId);
      const totalPrice = unitPrice * qty;
      const id = generateOrderId();

      newOrders.push({ productName: p.name, quantity: qty, unitPrice, totalPrice });

      orderRows.push([
        id,
        company.code,
        company.name,
        company.grade,
        productId,
        p.name,
        String(qty),
        String(unitPrice),
        String(totalPrice),
        "출고대기",
        now,
        now,
      ]);
    }

    // 2) Orders 저장
    await appendOrders(orderRows);

    // 3) 재고 차감(상품별로 업데이트)
    for (const [productId, quantity] of cartItems) {
      const p = products.find(x => x.id === productId);
      const newStock = p.stock - Number(quantity);
      await updateProductStock(productId, newStock);
    }

    // 4) 장바구니 비우기
    session.cart = {};

    // 완료 메시지
    let confirmMessage = "✅ *주문이 완료되었습니다!*\n\n";
    const totalAmount = newOrders.reduce((sum, o) => sum + o.totalPrice, 0);

    newOrders.forEach(o => {
      confirmMessage += `📦 ${o.productName}\n`;
      confirmMessage += `   ${o.quantity}장 × ${o.unitPrice.toLocaleString()}원 = ${o.totalPrice.toLocaleString()}원\n\n`;
    });

    confirmMessage += `💰 *총 금액: ${totalAmount.toLocaleString()}원*\n\n`;
    confirmMessage += `주문 상태는 "📋 주문 내역"에서 확인하실 수 있습니다.`;

    await bot.editMessageText(confirmMessage, {
      chat_id: chatId,
      message_id: query.message.message_id,
      parse_mode: "Markdown",
    });

    await bot.answerCallbackQuery(query.id, { text: "주문이 완료되었습니다!" });
  }

  // 장바구니 비우기
  else if (data === "clear_cart") {
    session.cart = {};
    await bot.answerCallbackQuery(query.id, { text: "장바구니를 비웠습니다." });
    await bot.editMessageText("🗑️ 장바구니가 비워졌습니다.", {
      chat_id: chatId,
      message_id: query.message.message_id,
    });
  }

  // 주문 메뉴로
  else if (data === "order_menu") {
    await bot.editMessageText("🛒 *주문할 상품을 선택하세요*", {
      chat_id: chatId,
      message_id: query.message.message_id,
      parse_mode: "Markdown",
      ...(await getProductKeyboard(company.grade)),
    });
  }
});

// ==================== (옵션) 관리자 REST API ====================
app.get("/api/companies", async (req, res) => {
  const values = await require("./sheets").findCompanyByPhone("000"); // dummy로 로딩만
  res.json({ success: true, message: "관리자 API는 필요하면 따로 확장해드릴게요." });
});

// 서버 시작
app.listen(PORT, () => {
  console.log(`🚀 서버 실행: http://localhost:${PORT}`);
  console.log(`🤖 텔레그램 봇 활성화됨 (/start)`);
});

