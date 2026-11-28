const express = require('express');
const path = require('path');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;

const MISTRAL_API_KEY = process.env.MISTRAL_API_KEY;
const BINGX_API_KEY = process.env.BINGX_API_KEY;
const BINGX_API_SECRET = process.env.BINGX_API_SECRET;
const BINGX_BASE_URL =
  process.env.BINGX_ENV === 'demo'
    ? 'https://open-api-vst.bingx.com'
    : 'https://open-api.bingx.com';

if (!MISTRAL_API_KEY || !BINGX_API_KEY || !BINGX_API_SECRET) {
  console.error('تأكد من ضبط MISTRAL_API_KEY و BINGX_API_KEY و BINGX_API_SECRET في المتغيرات');
  process.exit(1);
}

// حالة الصفقات والعملات المشتراة للعرض في الواجهة
let botState = {
  lastUpdate: new Date().toISOString(),
  lastDecision: null,
  positions: [
    // مثال لشكل البيانات التي ستُحدّث من بيانات المنصة الفعلية:
    // { symbol: 'BTC-USDT', side: 'LONG', entryPrice: 90000, markPrice: 91350, pnlPercent: 1.5 }
  ]
};

// استدعاء Mistral لتحليل السوق واتخاذ قرار دخول أو خروج
async function askMistralForDecision(marketSnapshot) {
  const response = await fetch('https://api.mistral.ai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${MISTRAL_API_KEY}`
    },
    body: JSON.stringify({
      model: 'mistral-small-latest',
      temperature: 0.2,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content:
            'أنت محلل عقود آجلة للعملات الرقمية. حلل الزخم والسيولة والصفقات المفتوحة وحدد أفضل قرار دخول بكامل الرصيد أو خروج في وقت مناسب. أعد JSON فقط بالشكل: {"action":"BUY|SELL|CLOSE|HOLD","symbol":"COIN-USDT","reason":"سبب مختصر"}'
        },
        {
          role: 'user',
          content: JSON.stringify(marketSnapshot)
        }
      ]
    })
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Mistral API error: ${response.status} - ${errText}`);
  }

  const data = await response.json();
  return JSON.parse(data.choices[0].message.content);
}

// دورة عمل البوت (مثال كل 60 ثانية)
async function runBotCycle() {
  try {
    // هنا تجلب بيانات السوق والصفقات الموقعة بـ HMAC-SHA256 من BINGX_BASE_URL
    const snapshot = {
      env: process.env.BINGX_ENV || 'live',
      baseUrl: BINGX_BASE_URL,
      openPositions: botState.positions
    };

    const decision = await askMistralForDecision(snapshot);
    botState.lastDecision = decision;
    botState.lastUpdate = new Date().toISOString();

    // نفّذ أمر الدخول بكامل الرصيد أو الإغلاق بناءً على decision.action
    console.log('قرار Mistral:', decision);
  } catch (err) {
    console.error('خطأ في دورة البوت:', err.message);
  }
}

app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/status', (req, res) => {
  res.json(botState);
});

app.listen(PORT, () => {
  console.log(`البوت والواجهة يعملان على المنفذ ${PORT}`);
  runBotCycle();
  setInterval(runBotCycle, 60_000);
});
