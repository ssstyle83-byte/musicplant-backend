require('dotenv').config();

const express = require('express');
const cors = require('cors');
const { createClient } = require('@supabase/supabase-js');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

// 환경변수 확인 (디버깅용)
console.log('URL:', process.env.SUPABASE_URL);
console.log('KEY:', process.env.SUPABASE_KEY?.slice(0, 10));

// Supabase 연결
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_KEY
);

/**
 * 🔧 공통 함수: 상품 목록 조회 (웹훅에서도 재사용)
 */
async function getProducts() {
  const { data, error } = await supabase
    .from('products')
    .select('id, name, stock');

  if (error) {
    console.error(error);
    return [];
  }

  return data;
}

/**
 * 서버 상태 확인
 */
app.get('/', (req, res) => {
  res.send('MusicPlant backend is running');
});

/**
 * 업체 목록 조회
 */
app.get('/api/companies', async (req, res) => {
  const { data, error } = await supabase
    .from('companies')
    .select('*');

  if (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }

  res.json({ success: true, data });
});

/**
 * 상품 목록 조회
 */
app.get('/api/products', async (req, res) => {
  const products = await getProducts();
  res.json({ success: true, data: products });
});

/**
 * 주문 생성
 */
app.post('/api/orders', async (req, res) => {
  const { companyCode, items } = req.body;

  if (!companyCode || !items || items.length === 0) {
    return res.status(400).json({
      success: false,
      message: '잘못된 요청입니다',
    });
  }

  const results = [];

  for (const item of items) {
    const { data: product } = await supabase
      .from('products')
      .select('*')
      .eq('id', item.productId)
      .single();

    if (!product) continue;

    const unitPrice = 10000;
    const totalPrice = unitPrice * item.quantity;
    const orderId = `ORD-${Date.now()}`;

    const { error } = await supabase
      .from('orders')
      .insert({
        id: orderId,
        company_code: companyCode,
        product_id: item.productId,
        product_name: product.name,
        quantity: item.quantity,
        unit_price: unitPrice,
        total_price: totalPrice,
      });

    if (!error) {
      results.push({ orderId, product: product.name });
    }
  }

  res.json({
    success: true,
    message: '주문이 생성되었습니다',
    data: results,
  });
});

/**
 * 통계
 */
app.get('/api/stats', async (req, res) => {
  const { count } = await supabase
    .from('orders')
    .select('*', { count: 'exact', head: true });

  res.json({
    success: true,
    data: { totalOrders: count || 0 },
  });
});

/**
 * 🟡 카카오 챗봇 웹훅
 */
app.post('/api/kakao/webhook', async (req, res) => {
  const { userRequest } = req.body;
  const utterance = userRequest?.utterance || '';

  // 재고 조회
  if (utterance.includes('재고')) {
    const products = await getProducts();

    return res.json({
      version: '2.0',
      template: {
        outputs: [
          {
            listCard: {
              header: { title: '재고 현황' },
              items: products.map(p => ({
                title: p.name,
                description: `재고: ${p.stock}개`,
              })),
            },
          },
        ],
      },
    });
  }

  // 기본 응답
  res.json({
    version: '2.0',
    template: {
      outputs: [
        {
          simpleText: {
            text:
              '원하시는 업무를 말씀해주세요.\n' +
              '1. 재고확인\n' +
              '2. 주문하기\n' +
              '3. 주문내역',
          },
        },
      ],
    },
  });
});

/**
 * 서버 실행
 */
app.listen(PORT, () => {
  console.log(`✅ Server running on http://localhost:${PORT}`);
});
