const crypto = require('crypto');
const path = require('path');
const express = require('express');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;

const MISTRAL_API_KEY = process.env.MISTRAL_API_KEY;
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
const OPENROUTER_MODEL =
  process.env.OPENROUTER_MODEL || 'mistralai/mistral-small-latest';

const BINGX_API_KEY = process.env.BINGX_API_KEY;
const BINGX_API_SECRET = process.env.BINGX_API_SECRET;
const BINGX_ENV = (process.env.BINGX_ENV || 'demo').toLowerCase();

// إعدادات التداول والتحكم
const SYMBOL = process.env.SYMBOL || 'BTC-USDT';
const LEVERAGE = Number(process.env.LEVERAGE || 3);
const SAFETY_BUFFER = Number(process.env.SAFETY_BUFFER || 0.03);
const INTERVAL_MS = Number(process.env.INTERVAL_MS || 180_000);
const EMERGENCY_STOP_PNL = Number(process.env.EMERGENCY_STOP_PNL || -15);
const RATE_LIMIT_BACKOFF_MS = Number(process.env.RATE_LIMIT_BACKOFF_MS || 90_000);

const BINGX_BASE_URL =
  BINGX_ENV === 'live'
    ? 'https://open-api.bingx.com'
    : 'https://open-api-vst.bingx.com';

if (!BINGX_API_KEY || !BINGX_API_SECRET) {
  console.error('خطأ: يجب ضبط BINGX_API_KEY و BINGX_API_SECRET في متغيرات البيئة.');
  process.exit(1);
}

if (!MISTRAL_API_KEY && !OPENROUTER_API_KEY) {
  console.error('خطأ: يجب ضبط MISTRAL_API_KEY أو OPENROUTER_API_KEY في متغيرات البيئة.');
  process.exit(1);
}

// وقت انتهاء فترة الانتظار الإجباري عند تجاوز حد Mistral (429)
let mistralCooldownUntil = 0;

// حالة البوت المعروضة للواجهة عبر /api/status
let botState = {
  env: BINGX_ENV,
  symbol: SYMBOL,
  leverage: LEVERAGE,
  lastUpdate: new Date().toISOString(),
  availableBalance: 0,
  markPrice: 0,
  lastDecision: null,
  lastError: null,
  positions: []
};

// بناء سلسلة الاستعلام وتوقيع HMAC-SHA256 لـ BingX
function signBingXParams(params = {}) {
  const cleanParams = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .sort(([a], [b]) => a.localeCompare(b));

  const queryString = cleanParams
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
    .join('&');

  const signature = crypto
    .createHmac('sha256', BINGX_API_SECRET)
    .update(queryString)
    .digest('hex');

  return {
    queryString: queryString ? `${queryString}&signature=${signature}` : `signature=${signature}`,
    signature
  };
}

// استدعاء عام أو موقّع لواجهة BingX العقود الآجلة (Swap V2)
async function bingxRequest(method, endpoint, params = {}, signed = true) {
  const requestParams = { ...params };

  if (signed) {
    requestParams.timestamp = Date.now();
    requestParams.recvWindow = 5000;
  }

  const { queryString } = signed
    ? signBingXParams(requestParams)
    : {
        queryString: Object.entries(requestParams)
          .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
          .join('&')
      };

  const url = `${BINGX_BASE_URL}${endpoint}${queryString ? `?${queryString}` : ''}`;

  const headers = {
    'Content-Type': 'application/json'
  };
  if (signed) {
    headers['X-BX-APIKEY'] = BINGX_API_KEY;
  }

  const res = await fetch(url, { method, headers });
  const text = await res.text();

  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`رد غير صالح من BingX (${res.status}): ${text}`);
  }

  if (!res.ok || (json.code !== undefined && Number(json.code) !== 0)) {
    throw new Error(
      `خطأ من BingX [${endpoint}]: code=${json.code ?? res.status} msg=${json.msg || text}`
    );
  }

  return json.data ?? json;
}

// جلب آخر الشموع والسعر الحالي
async function getMarketCandles(symbol, interval = '5m', limit = 6) {
  const data = await bingxRequest(
    'GET',
    '/openApi/swap/v2/quote/klines',
    { symbol, interval, limit },
    false
  );

  const list = Array.isArray(data) ? data : [];
  const candles = list.map((c) => ({
    time: c.time,
    open: Number(c.open),
    high: Number(c.high),
    low: Number(c.low),
    close: Number(c.close),
    volume: Number(c.volume)
  }));

  const lastCandle = candles[candles.length - 1];
  const markPrice = lastCandle ? lastCandle.close : 0;

  return { candles, markPrice };
}

// جلب الرصيد المتاح في حساب العقود الآجلة
async function getAvailableBalance() {
  const data = await bingxRequest('GET', '/openApi/swap/v2/user/balance', {});
  const bal = data?.balance || data;

  const available = Number(
    bal?.availableMargin ??
      bal?.availableBalance ??
      bal?.balance ??
      0
  );

  return Number.isFinite(available) ? available : 0;
}

// جلب الصفقات المفتوحة وحساب نسبة الربح أو الخسارة
async function getOpenPositions(symbol, currentMarkPrice) {
  const data = await bingxRequest('GET', '/openApi/swap/v2/user/positions', { symbol });
  const rawList = Array.isArray(data) ? data : [];

  return rawList
    .filter((p) => Math.abs(Number(p.positionAmt || 0)) > 0)
    .map((p) => {
      const amt = Number(p.positionAmt);
      const side = p.positionSide || (amt > 0 ? 'LONG' : 'SHORT');
      const entryPrice = Number(p.avgPrice || p.entryPrice || 0);
      const markPrice = Number(p.markPrice || currentMarkPrice || entryPrice);
      const unrealizedPnl = Number(p.unrealizedProfit || 0);

      const notional = Math.abs(amt) * entryPrice;
      const pnlPercent =
        notional > 0
          ? (unrealizedPnl / notional) * 100
          : entryPrice > 0
            ? side === 'LONG'
              ? ((markPrice - entryPrice) / entryPrice) * 100
              : ((entryPrice - markPrice) / entryPrice) * 100
            : 0;

      return {
        symbol: p.symbol || symbol,
        side,
        positionAmt: Math.abs(amt),
        entryPrice,
        markPrice,
        unrealizedPnl,
        pnlPercent
      };
    });
}

// ضبط الرافعة المالية للزوج
async function setLeverage(symbol, side, leverage) {
  try {
    await bingxRequest('POST', '/openApi/swap/v2/trade/leverage', {
      symbol,
      side,
      leverage
    });
  } catch (err) {
    console.warn('تنبيه ضبط الرافعة:', err.message);
  }
}

// إرسال أمر فتح أو إغلاق صفقة سوقية في BingX
async function placeOrder({ symbol, side, positionSide, quantity, reduceOnly = false }) {
  const params = {
    symbol,
    side,
    positionSide,
    type: 'MARKET',
    quantity: Number(quantity.toFixed(4))
  };

  if (reduceOnly) {
    params.reduceOnly = 'true';
  }

  return bingxRequest('POST', '/openApi/swap/v2/trade/order', params);
}

// حساب الكمية بناءً على كامل الرصيد المتاح (بعد خصم هامش أمان بسيط)
function calculateFullCapitalQuantity(availableBalance, leverage, price, safetyBuffer) {
  if (availableBalance <= 0 || price <= 0) return 0;
  const usableMargin = availableBalance * (1 - safetyBuffer);
  const positionValueUSDT = usableMargin * leverage;
  return positionValueUSDT / price;
}

// استخراج JSON بأمان من رد النموذج
function parseDecisionJson(rawContent) {
  const cleanJson = String(rawContent || '{}')
    .replace(/```json|```/gi, '')
    .trim();
  const parsed = JSON.parse(cleanJson);
  const validActions = ['BUY', 'SELL', 'CLOSE', 'HOLD'];
  const action = validActions.includes(parsed.action) ? parsed.action : 'HOLD';

  return {
    action,
    reason: parsed.reason || 'بدون سبب مذكور'
  };
}

// استدعاء Mistral أولاً، وعند التعذر التوجه تلقائياً إلى OpenRouter
async function askAIWithFallback(payload) {
  const systemPrompt =
    'محلل عقود آجلة. أرجع JSON فقط: {"action":"BUY|SELL|CLOSE|HOLD","reason":"سبب مختصر"}';
  const userContent = JSON.stringify(payload);
  const now = Date.now();
  let mistralFailureMsg = null;

  // 1. محاولة Mistral إذا كان المفتاح متاحاً ولم نكن داخل فترة التهدئة من 429
  if (MISTRAL_API_KEY && now >= mistralCooldownUntil) {
    try {
      const response = await fetch('https://api.mistral.ai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${MISTRAL_API_KEY}`
        },
        body: JSON.stringify({
          model: 'mistral-small-latest',
          temperature: 0.2,
          max_tokens: 120,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userContent }
          ]
        })
      });

      if (response.status === 429) {
        const retryAfterHeader = Number(response.headers.get('retry-after'));
        const waitMs =
          Number.isFinite(retryAfterHeader) && retryAfterHeader > 0
            ? retryAfterHeader * 1000
            : RATE_LIMIT_BACKOFF_MS;
        mistralCooldownUntil = Date.now() + waitMs;
        throw new Error(`Mistral 429 rate limit (انتظار ${Math.ceil(waitMs / 1000)} ثانية)`);
      }

      if (!response.ok) {
        const errText = await response.text();
        throw new Error(`Mistral error ${response.status}: ${errText}`);
      }

      const data = await response.json();
      const parsed = parseDecisionJson(data?.choices?.[0]?.message?.content);

      return {
        ...parsed,
        reason: `[Mistral] ${parsed.reason}`,
        provider: 'mistral'
      };
    } catch (err) {
      mistralFailureMsg = err.message;
      console.warn('تعذر Mistral، جاري التحويل إلى OpenRouter:', err.message);
    }
  } else if (MISTRAL_API_KEY && now < mistralCooldownUntil) {
    const remSec = Math.ceil((mistralCooldownUntil - now) / 1000);
    mistralFailureMsg = `Mistral في فترة انتظار (${remSec} ثانية)`;
  }

  // 2. التوجه إلى الذكاء البديل عبر OpenRouter
  if (!OPENROUTER_API_KEY) {
    throw new Error(
      mistralFailureMsg
        ? `${mistralFailureMsg} ولا يوجد OPENROUTER_API_KEY بديل`
        : 'لا يوجد مزود ذكاء اصطناعي متاح'
    );
  }

  const orResponse = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${OPENROUTER_API_KEY}`
    },
    body: JSON.stringify({
      model: OPENROUTER_MODEL,
      temperature: 0.2,
      max_tokens: 120,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userContent }
      ]
    })
  });

  if (!orResponse.ok) {
    const errText = await orResponse.text();
    throw new Error(
      `تعذر Mistral (${mistralFailureMsg || 'غير مفعّل'}) وفشل OpenRouter (${orResponse.status}): ${errText}`
    );
  }

  const orData = await orResponse.json();
  const parsed = parseDecisionJson(orData?.choices?.[0]?.message?.content);

  return {
    ...parsed,
    reason: `[OpenRouter:${OPENROUTER_MODEL}] ${parsed.reason}`,
    provider: 'openrouter'
  };
}

// تنفيذ القرار الفعلي مع BingX
async function executeDecision(decision, { availableBalance, markPrice, positions }) {
  const openPos = positions[0] || null;

  // 1. خروج طارئ إذا هبطت نسبة الصفقة أسفل الحد المحدد
  if (openPos && openPos.pnlPercent <= EMERGENCY_STOP_PNL) {
    const closeSide = openPos.side === 'LONG' ? 'SELL' : 'BUY';
    await placeOrder({
      symbol: openPos.symbol,
      side: closeSide,
      positionSide: openPos.side,
      quantity: openPos.positionAmt,
      reduceOnly: true
    });
    return {
      action: 'CLOSE',
      reason: `خروج طارئ عند ${openPos.pnlPercent.toFixed(2)}%`,
      provider: decision.provider
    };
  }

  // 2. قرار إغلاق الصفقة الحالية
  if (decision.action === 'CLOSE') {
    if (!openPos) {
      return {
        action: 'HOLD',
        reason: 'لا توجد صفقة مفتوحة لإغلاقها',
        provider: decision.provider
      };
    }
    const closeSide = openPos.side === 'LONG' ? 'SELL' : 'BUY';
    await placeOrder({
      symbol: openPos.symbol,
      side: closeSide,
      positionSide: openPos.side,
      quantity: openPos.positionAmt,
      reduceOnly: true
    });
    return decision;
  }

  // 3. قرار فتح صفقة جديدة بكامل الرصيد المتاح
  if (decision.action === 'BUY' || decision.action === 'SELL') {
    if (openPos) {
      return {
        action: 'HOLD',
        reason: `صفقة ${openPos.side} مفتوحة بالفعل؛ انتظر CLOSE قبل فتح صفقة جديدة`,
        provider: decision.provider
      };
    }

    const positionSide = decision.action === 'BUY' ? 'LONG' : 'SHORT';
    const orderSide = decision.action === 'BUY' ? 'BUY' : 'SELL';
    const qty = calculateFullCapitalQuantity(
      availableBalance,
      LEVERAGE,
      markPrice,
      SAFETY_BUFFER
    );

    if (qty <= 0) {
      return {
        action: 'HOLD',
        reason: 'الرصيد المتاح غير كافٍ لفتح صفقة',
        provider: decision.provider
      };
    }

    await setLeverage(SYMBOL, positionSide, LEVERAGE);
    await placeOrder({
      symbol: SYMBOL,
      side: orderSide,
      positionSide,
      quantity: qty
    });

    return decision;
  }

  return decision;
}

// دورة عمل البوت الكاملة
async function runBotCycle() {
  try {
    const { candles, markPrice } = await getMarketCandles(SYMBOL, '5m', 6);
    const availableBalance = await getAvailableBalance();
    let positions = await getOpenPositions(SYMBOL, markPrice);

    const compactCandles = candles.slice(-5).map((c) => ({
      o: c.open,
      h: c.high,
      l: c.low,
      c: c.close,
      v: c.volume
    }));

    const aiDecision = await askAIWithFallback({
      sym: SYMBOL,
      px: markPrice,
      bal: Number(availableBalance.toFixed(2)),
      lev: LEVERAGE,
      pos: positions.map((p) => ({
        side: p.side,
        entry: p.entryPrice,
        pnlPct: Number(p.pnlPercent.toFixed(2))
      })),
      k: compactCandles
    });

    const finalDecision = await executeDecision(aiDecision, {
      availableBalance,
      markPrice,
      positions
    });

    positions = await getOpenPositions(SYMBOL, markPrice);
    const updatedBalance = await getAvailableBalance();

    botState = {
      env: BINGX_ENV,
      symbol: SYMBOL,
      leverage: LEVERAGE,
      lastUpdate: new Date().toISOString(),
      availableBalance: updatedBalance,
      markPrice,
      lastDecision: finalDecision,
      lastError: null,
      positions
    };

    console.log(
      `[${new Date().toISOString()}] المزود: ${finalDecision.provider} | السعر: ${markPrice} | القرار: ${finalDecision.action} | الصفقات: ${positions.length}`
    );
  } catch (err) {
    console.error('خطأ في دورة البوت:', err.message);
    botState.lastUpdate = new Date().toISOString();
    botState.lastError = err.message;
  }
}

app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/status', (req, res) => {
  res.json(botState);
});

app.listen(PORT, () => {
  console.log(`الخادم يعمل على المنفذ ${PORT} في وضع (${BINGX_ENV}) للزوج ${SYMBOL}`);
  runBotCycle();
  setInterval(runBotCycle, INTERVAL_MS);
});
