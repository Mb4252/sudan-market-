const crypto = require('crypto');
const path = require('path');
const express = require('express');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;

// مفاتيح الذكاء الاصطناعي
const MISTRAL_API_KEY = process.env.MISTRAL_API_KEY;
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
const GROQ_API_KEY = process.env.GROQ_API_KEY || process.env.AI_API_KEY;

// أسماء النماذج لكل مزود
const MISTRAL_MODEL = process.env.MISTRAL_MODEL || 'mistral-small-latest';
const OPENROUTER_MODEL = process.env.OPENROUTER_MODEL || 'openrouter/free';
const GROQ_MODEL = process.env.GROQ_MODEL || 'llama-3.1-8b-instant';

// مفاتيح BingX (تُحفظ في Render)
const BINGX_API_KEY = process.env.BINGX_API_KEY;
const BINGX_API_SECRET = process.env.BINGX_API_SECRET;
const BINGX_ENV = (process.env.BINGX_ENV || 'demo').toLowerCase();

// إعدادات التداول ونطاق الرافعة المالية (من 5 إلى 20)
const SYMBOL = process.env.SYMBOL || 'BTC-USDT';
const MIN_LEVERAGE = Number(process.env.MIN_LEVERAGE || 5);
const MAX_LEVERAGE = Number(process.env.MAX_LEVERAGE || 20);
const DEFAULT_LEVERAGE = Number(process.env.LEVERAGE || 5);

const SAFETY_BUFFER = Number(process.env.SAFETY_BUFFER || 0.03);
const INTERVAL_MS = Number(process.env.INTERVAL_MS || 180_000);
const EMERGENCY_STOP_PNL = Number(process.env.EMERGENCY_STOP_PNL || -15);
const RATE_LIMIT_BACKOFF_MS = Number(process.env.RATE_LIMIT_BACKOFF_MS || 120_000);

const BINGX_BASE_URL =
  BINGX_ENV === 'live'
    ? 'https://open-api.bingx.com'
    : 'https://open-api-vst.bingx.com';

if (!BINGX_API_KEY || !BINGX_API_SECRET) {
  console.error('خطأ: يجب ضبط BINGX_API_KEY و BINGX_API_SECRET في متغيرات Render.');
  process.exit(1);
}

if (!MISTRAL_API_KEY && !OPENROUTER_API_KEY && !GROQ_API_KEY) {
  console.error(
    'خطأ: يجب توفر واحد على الأقل من MISTRAL_API_KEY أو OPENROUTER_API_KEY أو GROQ_API_KEY.'
  );
  process.exit(1);
}

// مؤقتات التهدئة لكل مزود عند ظهور خطأ 429
const cooldownUntil = {
  mistral: 0,
  openrouter: 0,
  groq: 0
};

let botState = {
  env: BINGX_ENV,
  symbol: SYMBOL,
  leverage: DEFAULT_LEVERAGE,
  minLeverage: MIN_LEVERAGE,
  maxLeverage: MAX_LEVERAGE,
  lastUpdate: new Date().toISOString(),
  availableBalance: 0,
  markPrice: 0,
  lastDecision: null,
  lastError: null,
  positions: []
};

// تقييد الرافعة التي يختارها الذكاء الاصطناعي ضمن النطاق [5, 20]
function clampLeverage(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) {
    return Math.min(MAX_LEVERAGE, Math.max(MIN_LEVERAGE, DEFAULT_LEVERAGE));
  }
  const rounded = Math.round(num);
  return Math.min(MAX_LEVERAGE, Math.max(MIN_LEVERAGE, rounded));
}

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
  const headers = { 'Content-Type': 'application/json' };
  if (signed) headers['X-BX-APIKEY'] = BINGX_API_KEY;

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

async function getAvailableBalance() {
  const data = await bingxRequest('GET', '/openApi/swap/v2/user/balance', {});
  const bal = data?.balance || data;
  const available = Number(
    bal?.availableMargin ?? bal?.availableBalance ?? bal?.balance ?? 0
  );
  return Number.isFinite(available) ? available : 0;
}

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
        pnlPercent,
        leverage: Number(p.leverage || 0)
      };
    });
}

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

async function placeOrder({ symbol, side, positionSide, quantity, reduceOnly = false }) {
  const params = {
    symbol,
    side,
    positionSide,
    type: 'MARKET',
    quantity: Number(quantity.toFixed(4))
  };
  if (reduceOnly) params.reduceOnly = 'true';

  return bingxRequest('POST', '/openApi/swap/v2/trade/order', params);
}

function calculateFullCapitalQuantity(availableBalance, leverage, price, safetyBuffer) {
  if (availableBalance <= 0 || price <= 0) return 0;
  const usableMargin = availableBalance * (1 - safetyBuffer);
  const positionValueUSDT = usableMargin * leverage;
  return positionValueUSDT / price;
}

function parseDecisionJson(rawContent) {
  const cleanJson = String(rawContent || '{}')
    .replace(/```json|```/gi, '')
    .trim();
  const parsed = JSON.parse(cleanJson);
  const validActions = ['BUY', 'SELL', 'CLOSE', 'HOLD'];
  const action = validActions.includes(parsed.action) ? parsed.action : 'HOLD';

  return {
    action,
    leverage: clampLeverage(parsed.leverage),
    reason: parsed.reason || 'بدون سبب مذكور'
  };
}

// جلب أول موديل نصي متاح في حساب المزود تلقائياً عند خطأ اسم الموديل (400/404)
async function fetchFirstAvailableModel(baseUrl, apiKey) {
  const modelsUrl = baseUrl.replace('/chat/completions', '/models');
  const res = await fetch(modelsUrl, {
    headers: { Authorization: `Bearer ${apiKey}` }
  });
  if (!res.ok) return null;
  const json = await res.json();
  const list = Array.isArray(json.data) ? json.data : [];
  const valid = list.find(
    (m) =>
      m.id &&
      !m.id.includes('whisper') &&
      !m.id.includes('embed') &&
      !m.id.includes('tts') &&
      !m.id.includes('vision')
  );
  return valid ? valid.id : null;
}

async function callOpenAICompatibleProvider({
  id,
  label,
  url,
  apiKey,
  model,
  systemPrompt,
  userContent,
  useJsonFormat = false
}) {
  if (!apiKey) {
    throw new Error(`مفتاح ${label} غير مضبوط`);
  }

  const now = Date.now();
  if (now < cooldownUntil[id]) {
    const remSec = Math.ceil((cooldownUntil[id] - now) / 1000);
    throw new Error(`${label} في فترة انتظار (${remSec} ثانية)`);
  }

  const attemptRequest = async (targetModel) => {
    const body = {
      model: targetModel,
      temperature: 0.3,
      max_tokens: 130,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userContent }
      ]
    };

    if (useJsonFormat) {
      body.response_format = { type: 'json_object' };
    }

    return fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify(body)
    });
  };

  let activeModel = model;
  let response = await attemptRequest(activeModel);

  if (response.status === 400 || response.status === 404) {
    const fallbackModel = await fetchFirstAvailableModel(url, apiKey);
    if (fallbackModel && fallbackModel !== activeModel) {
      console.log(
        `[${label}] الموديل ${activeModel} غير متاح، تم التبديل تلقائياً إلى: ${fallbackModel}`
      );
      activeModel = fallbackModel;
      response = await attemptRequest(activeModel);
    }
  }

  if (response.status === 429) {
    const retryAfterHeader = Number(response.headers.get('retry-after'));
    const waitMs =
      Number.isFinite(retryAfterHeader) && retryAfterHeader > 0
        ? retryAfterHeader * 1000
        : RATE_LIMIT_BACKOFF_MS;
    cooldownUntil[id] = Date.now() + waitMs;
    throw new Error(`${label} 429 rate limit (انتظار ${Math.ceil(waitMs / 1000)} ثانية)`);
  }

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`${label} error (${response.status}): ${errText}`);
  }

  const data = await response.json();
  const parsed = parseDecisionJson(data?.choices?.[0]?.message?.content);

  return {
    ...parsed,
    reason: `[${label}] ${parsed.reason}`,
    provider: id
  };
}

// سلسلة التبديل التلقائي: 1) Mistral -> 2) OpenRouter -> 3) Groq
async function askAIWithTripleFallback(payload) {
  const systemPrompt = `محلل عقود آجلة. اختر القرار والرافعة المالية (رقم صحيح من ${MIN_LEVERAGE} إلى ${MAX_LEVERAGE}) حسب حجم الرصيد المتاح وقوة حركة السوق ومزاجك التحليلي. أرجع JSON فقط دون أي نص إضافي: {"action":"BUY|SELL|CLOSE|HOLD","leverage":${MIN_LEVERAGE},"reason":"سبب مختصر"}`;
  const userContent = JSON.stringify(payload);

  const providers = [
    {
      id: 'mistral',
      label: 'Mistral',
      url: 'https://api.mistral.ai/v1/chat/completions',
      apiKey: MISTRAL_API_KEY,
      model: MISTRAL_MODEL,
      useJsonFormat: true
    },
    {
      id: 'openrouter',
      label: 'OpenRouter',
      url: 'https://openrouter.ai/api/v1/chat/completions',
      apiKey: OPENROUTER_API_KEY,
      model: OPENROUTER_MODEL,
      useJsonFormat: false
    },
    {
      id: 'groq',
      label: 'Groq',
      url: 'https://api.groq.com/openai/v1/chat/completions',
      apiKey: GROQ_API_KEY,
      model: GROQ_MODEL,
      useJsonFormat: true
    }
  ];

  const errors = [];

  for (const p of providers) {
    try {
      return await callOpenAICompatibleProvider({
        ...p,
        systemPrompt,
        userContent
      });
    } catch (err) {
      errors.push(err.message);
      console.warn(`تعذر ${p.label}، جاري الانتقال للمزود التالي:`, err.message);
    }
  }

  throw new Error(`تعذرت جميع مزودات الذكاء الاصطناعي الثلاثة: ${errors.join(' | ')}`);
}

async function executeDecision(decision, { availableBalance, markPrice, positions }) {
  const openPos = positions[0] || null;
  const chosenLeverage = clampLeverage(decision.leverage);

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
      leverage: openPos.leverage || chosenLeverage,
      reason: `خروج طارئ عند ${openPos.pnlPercent.toFixed(2)}%`,
      provider: decision.provider
    };
  }

  // 2. قرار إغلاق الصفقة الحالية
  if (decision.action === 'CLOSE') {
    if (!openPos) {
      return {
        action: 'HOLD',
        leverage: chosenLeverage,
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
    return {
      ...decision,
      leverage: openPos.leverage || chosenLeverage
    };
  }

  // 3. قرار فتح صفقة جديدة بكامل الرصيد المتاح وبالرافعة التي حددها الذكاء الاصطناعي
  if (decision.action === 'BUY' || decision.action === 'SELL') {
    if (openPos) {
      return {
        action: 'HOLD',
        leverage: openPos.leverage || chosenLeverage,
        reason: `صفقة ${openPos.side} مفتوحة بالفعل؛ انتظر CLOSE قبل فتح صفقة جديدة`,
        provider: decision.provider
      };
    }

    const positionSide = decision.action === 'BUY' ? 'LONG' : 'SHORT';
    const orderSide = decision.action === 'BUY' ? 'BUY' : 'SELL';
    const qty = calculateFullCapitalQuantity(
      availableBalance,
      chosenLeverage,
      markPrice,
      SAFETY_BUFFER
    );

    if (qty <= 0) {
      return {
        action: 'HOLD',
        leverage: chosenLeverage,
        reason: 'الرصيد المتاح غير كافٍ لفتح صفقة',
        provider: decision.provider
      };
    }

    await setLeverage(SYMBOL, positionSide, chosenLeverage);
    await placeOrder({
      symbol: SYMBOL,
      side: orderSide,
      positionSide,
      quantity: qty
    });

    return {
      ...decision,
      leverage: chosenLeverage
    };
  }

  return {
    ...decision,
    leverage: chosenLeverage
  };
}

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

    const aiDecision = await askAIWithTripleFallback({
      sym: SYMBOL,
      px: markPrice,
      bal: Number(availableBalance.toFixed(2)),
      levRange: `${MIN_LEVERAGE}-${MAX_LEVERAGE}`,
      pos: positions.map((p) => ({
        side: p.side,
        entry: p.entryPrice,
        lev: p.leverage,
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
      leverage: finalDecision.leverage,
      minLeverage: MIN_LEVERAGE,
      maxLeverage: MAX_LEVERAGE,
      lastUpdate: new Date().toISOString(),
      availableBalance: updatedBalance,
      markPrice,
      lastDecision: finalDecision,
      lastError: null,
      positions
    };

    console.log(
      `[${new Date().toISOString()}] المزود: ${finalDecision.provider} | السعر: ${markPrice} | القرار: ${finalDecision.action} | الرافعة: ${finalDecision.leverage}x | الصفقات: ${positions.length}`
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
  console.log(
    `الخادم يعمل على المنفذ ${PORT} في وضع (${BINGX_ENV}) للزوج ${SYMBOL} | نطاق الرافعة: ${MIN_LEVERAGE}x-${MAX_LEVERAGE}x`
  );
  runBotCycle();
  setInterval(runBotCycle, INTERVAL_MS);
});
