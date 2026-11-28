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

// النماذج الافتراضية لكل مزود
const MISTRAL_MODEL = process.env.MISTRAL_MODEL || 'mistral-small-latest';
const OPENROUTER_MODEL = process.env.OPENROUTER_MODEL || 'openrouter/free';
const GROQ_MODEL = process.env.GROQ_MODEL || 'llama-3.1-8b-instant';

// مفاتيح BingX
const BINGX_API_KEY = process.env.BINGX_API_KEY;
const BINGX_API_SECRET = process.env.BINGX_API_SECRET;
const BINGX_ENV = (process.env.BINGX_ENV || 'demo').toLowerCase();

// إعدادات التشغيل والاصطياد السريع (بدون تقييد قائمة عملات أو رافعة في الكود)
const FALLBACK_SYMBOL = process.env.SYMBOL || 'BTC-USDT';
const TIMEFRAME = process.env.TIMEFRAME || '1m';
const SCAN_CANDIDATES_LIMIT = Number(process.env.SCAN_CANDIDATES_LIMIT || 12);
const SAFETY_BUFFER = Number(process.env.SAFETY_BUFFER || 0.02);
const INTERVAL_MS = Number(process.env.INTERVAL_MS || 120_000);
const RATE_LIMIT_BACKOFF_MS = Number(process.env.RATE_LIMIT_BACKOFF_MS || 90_000);

const BINGX_BASE_URL =
  BINGX_ENV === 'live'
    ? 'https://open-api.bingx.com'
    : 'https://open-api-vst.bingx.com';

if (!BINGX_API_KEY || !BINGX_API_SECRET) {
  console.error('خطأ: يجب ضبط BINGX_API_KEY و BINGX_API_SECRET في متغيرات البيئة.');
  process.exit(1);
}

if (!MISTRAL_API_KEY && !OPENROUTER_API_KEY && !GROQ_API_KEY) {
  console.error(
    'خطأ: يجب توفر واحد على الأقل من MISTRAL_API_KEY أو OPENROUTER_API_KEY أو GROQ_API_KEY.'
  );
  process.exit(1);
}

const cooldownUntil = {
  mistral: 0,
  openrouter: 0,
  groq: 0
};

let botState = {
  env: BINGX_ENV,
  mode: 'scalp-sniper-unrestricted',
  timeframe: TIMEFRAME,
  activeSymbol: FALLBACK_SYMBOL,
  leverage: null,
  lastUpdate: new Date().toISOString(),
  availableBalance: 0,
  markPrice: 0,
  lastDecision: null,
  lastError: null,
  positions: [],
  scannedCount: 0
};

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

// جلب العقود المتاحة من المنصة ليختار منها الذكاء الاصطناعي بحرية
async function getPlatformContracts() {
  const data = await bingxRequest('GET', '/openApi/swap/v2/quote/contracts', {}, false);
  const list = Array.isArray(data) ? data : [];

  // تصفية العقود الفعالة (USDT perpetual إن أمكن مع الإبقاء على أي عقد نشط)
  const active = list.filter((c) => {
    const statusOk = c.status === undefined || Number(c.status) === 1 || String(c.status).toUpperCase() === 'ACTIVE' || String(c.status).toUpperCase() === 'TRADING';
    return Boolean(c.symbol) && statusOk;
  });

  // ترتيب ذكي يعطي أولوية للأزواج الأكثر نشاطاً أو السريعة دون تقييد بقائمة ثابتة
  active.sort((a, b) => {
    const aUsdt = String(a.symbol).endsWith('-USDT') ? 1 : 0;
    const bUsdt = String(b.symbol).endsWith('-USDT') ? 1 : 0;
    if (bUsdt !== aUsdt) return bUsdt - aUsdt;
    return String(a.symbol).localeCompare(String(b.symbol));
  });

  return active.slice(0, SCAN_CANDIDATES_LIMIT).map((c) => c.symbol);
}

// جلب الشموع وحساب تحليل كمي متقدم سريع للاصطياد (زخم، حجم، نطاق، ذيول)
async function getAdvancedMarketAnalysis(symbol, interval = TIMEFRAME, limit = 12) {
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

  if (!candles.length) {
    return {
      symbol,
      markPrice: 0,
      candles: [],
      metrics: null
    };
  }

  const last = candles[candles.length - 1];
  const prev = candles[candles.length - 2] || last;
  const third = candles[candles.length - 3] || prev;

  const highs = candles.map((c) => c.high);
  const lows = candles.map((c) => c.low);
  const maxHigh = Math.max(...highs);
  const minLow = Math.min(...lows);
  const rangeSpan = maxHigh - minLow;

  const avgVol =
    candles.reduce((acc, c) => acc + (Number.isFinite(c.volume) ? c.volume : 0), 0) /
    candles.length;

  const mom1Pct = prev.close > 0 ? ((last.close - prev.close) / prev.close) * 100 : 0;
  const mom3Pct = third.close > 0 ? ((last.close - third.close) / third.close) * 100 : 0;
  const volSpike = avgVol > 0 ? last.volume / avgVol : 1;
  const rangePos = rangeSpan > 0 ? (last.close - minLow) / rangeSpan : 0.5;

  const candleBody = Math.abs(last.close - last.open);
  const upperWick = Math.max(0, last.high - Math.max(last.open, last.close));
  const lowerWick = Math.max(0, Math.min(last.open, last.close) - last.low);
  const wickImbalance = candleBody > 0 ? (upperWick - lowerWick) / (candleBody + 1e-9) : 0;

  // درجة سرعة/زخم أولية لمساعدة التحليل المتقدم (دون إجبار القرار)
  const scalpScore =
    Number((Math.abs(mom1Pct) * 1.4 + Math.abs(mom3Pct) * 0.9 + Math.max(0, volSpike - 1) * 1.2).toFixed(3));

  return {
    symbol,
    markPrice: last.close,
    candles: candles.slice(-5).map((c) => ({
      o: c.open,
      h: c.high,
      l: c.low,
      c: c.close,
      v: c.volume
    })),
    metrics: {
      mom1Pct: Number(mom1Pct.toFixed(3)),
      mom3Pct: Number(mom3Pct.toFixed(3)),
      volSpike: Number(volSpike.toFixed(2)),
      rangePos: Number(rangePos.toFixed(2)),
      wickImb: Number(wickImbalance.toFixed(2)),
      scalpScore
    }
  };
}

async function getAvailableBalance() {
  const data = await bingxRequest('GET', '/openApi/swap/v2/user/balance', {});
  const bal = data?.balance || data;
  const available = Number(
    bal?.availableMargin ?? bal?.availableBalance ?? bal?.balance ?? 0
  );
  return Number.isFinite(available) ? available : 0;
}

async function getAllOpenPositions(currentMarkPrice) {
  const data = await bingxRequest('GET', '/openApi/swap/v2/user/positions', {});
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
        symbol: p.symbol,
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
    console.warn(`تنبيه ضبط الرافعة [${symbol}]:`, err.message);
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
  if (availableBalance <= 0 || price <= 0 || leverage <= 0) return 0;
  const usableMargin = availableBalance * (1 - safetyBuffer);
  const positionValueUSDT = usableMargin * leverage;
  return positionValueUSDT / price;
}

function parseDecisionJson(rawContent, availableSymbols = []) {
  const cleanJson = String(rawContent || '{}')
    .replace(/```json|```/gi, '')
    .trim();
  const parsed = JSON.parse(cleanJson);

  const validActions = ['BUY', 'SELL', 'CLOSE', 'HOLD'];
  const action = validActions.includes(parsed.action) ? parsed.action : 'HOLD';

  // اختيار العملة التي يراها النموذج من المنصة دون تقييد مسبق
  let chosenSymbol = parsed.symbol ? String(parsed.symbol).trim().toUpperCase() : null;
  if (chosenSymbol && availableSymbols.length > 0 && !availableSymbols.includes(chosenSymbol)) {
    // إذا كتبها بدون شرطة مثلاً BTCUSDT نحاول مطابقتها مع عقود المنصة
    const normalized = chosenSymbol.replace('-', '');
    const matched = availableSymbols.find((s) => s.replace('-', '') === normalized);
    chosenSymbol = matched || availableSymbols[0];
  } else if (!chosenSymbol) {
    chosenSymbol = availableSymbols[0] || FALLBACK_SYMBOL;
  }

  // الرافعة يختارها النموذج بحرية (رقم موجب حقيقي)
  const rawLev = Number(parsed.leverage);
  const leverage = Number.isFinite(rawLev) && rawLev >= 1 ? Math.round(rawLev) : null;

  return {
    action,
    symbol: chosenSymbol,
    leverage,
    reason: parsed.reason || 'اصطياد سريع بناءً على التحليل المتقدم'
  };
}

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
  availableSymbols,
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
      temperature: 0.35,
      max_tokens: 160,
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
  const parsed = parseDecisionJson(data?.choices?.[0]?.message?.content, availableSymbols);

  return {
    ...parsed,
    reason: `[${label}] ${parsed.reason}`,
    provider: id
  };
}

// 1) Mistral -> 2) OpenRouter -> 3) Groq
async function askAIWithTripleFallback(payload, availableSymbols) {
  const systemPrompt = `أنت بوت اصطياد سريع (Scalping / Sniper) في عقود الآجلة على BingX.
تم تجهيز تحليل متقدم لكل عملة من المنصة (زخم mom1Pct/mom3Pct، قفزة حجم volSpike، موقع السعر في المدى rangePos، ذيول wickImb، ودرجة السرعة scalpScore).
اختر بحرية العملة التي تراها من المنصة، والقرار (BUY|SELL|CLOSE|HOLD)، والرافعة المالية التي تراها مناسبة لحجم الرصيد وحركة الاصطياد السريعة دون تقييد مني.
ركز على الاصطياد السريع والخروج الفوري عند تغير الزخم أو انعكاس السعر، ولا تلتزم بصفقات طويلة.
أرجع JSON فقط دون أي نص إضافي بهذا الشكل:
{"symbol":"اسم_العملة_من_القائمة","action":"BUY|SELL|CLOSE|HOLD","leverage":10,"reason":"سبب سريع ومباشر"}`;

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
        userContent,
        availableSymbols
      });
    } catch (err) {
      errors.push(err.message);
      console.warn(`تعذر ${p.label}، جاري الانتقال للمزود التالي:`, err.message);
    }
  }

  throw new Error(`تعذرت جميع مزودات الذكاء الاصطناعي الثلاثة: ${errors.join(' | ')}`);
}

async function executeDecision(decision, { availableBalance, positions, marketMap }) {
  const targetSymbol = decision.symbol || FALLBACK_SYMBOL;
  const targetMarket = marketMap.get(targetSymbol) || (await getAdvancedMarketAnalysis(targetSymbol));
  const markPrice = targetMarket.markPrice;
  const openPosOnTarget = positions.find((p) => p.symbol === targetSymbol) || null;
  const anyOpenPos = positions[0] || null;

  // الرافعة يختارها الذكاء الاصطناعي؛ وإذا لم يرسل رقماً نستخدم رافعة سريعة افتراضية 10
  const chosenLeverage = decision.leverage || 10;

  if (decision.action === 'CLOSE') {
    const posToClose = openPosOnTarget || anyOpenPos;
    if (!posToClose) {
      return {
        ...decision,
        symbol: targetSymbol,
        leverage: chosenLeverage,
        markPrice,
        action: 'HOLD',
        reason: `${decision.reason} | لا توجد صفقة مفتوحة لإغلاقها`
      };
    }

    const closeSide = posToClose.side === 'LONG' ? 'SELL' : 'BUY';
    await placeOrder({
      symbol: posToClose.symbol,
      side: closeSide,
      positionSide: posToClose.side,
      quantity: posToClose.positionAmt,
      reduceOnly: true
    });

    return {
      ...decision,
      symbol: posToClose.symbol,
      leverage: posToClose.leverage || chosenLeverage,
      markPrice,
      action: 'CLOSE'
    };
  }

  if (decision.action === 'BUY' || decision.action === 'SELL') {
    if (openPosOnTarget) {
      return {
        ...decision,
        symbol: targetSymbol,
        leverage: openPosOnTarget.leverage || chosenLeverage,
        markPrice,
        action: 'HOLD',
        reason: `صفقة ${openPosOnTarget.side} مفتوحة بالفعل على ${targetSymbol}؛ أرسل CLOSE أولاً للخروج السريع أو عكس الاتجاه`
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

    if (qty <= 0 || markPrice <= 0) {
      return {
        ...decision,
        symbol: targetSymbol,
        leverage: chosenLeverage,
        markPrice,
        action: 'HOLD',
        reason: 'الرصيد المتاح أو السعر غير كافٍ لتنفيذ أمر الاصطياد'
      };
    }

    await setLeverage(targetSymbol, positionSide, chosenLeverage);
    await placeOrder({
      symbol: targetSymbol,
      side: orderSide,
      positionSide,
      quantity: qty
    });

    return {
      ...decision,
      symbol: targetSymbol,
      leverage: chosenLeverage,
      markPrice
    };
  }

  return {
    ...decision,
    symbol: targetSymbol,
    leverage: chosenLeverage,
    markPrice,
    action: 'HOLD'
  };
}

async function runBotCycle() {
  try {
    const platformSymbols = await getPlatformContracts();
    const availableBalance = await getAvailableBalance();
    let positions = await getAllOpenPositions(0);

    // دمج أي عملة مفتوحة حالياً ضمن الفحص ليتمكن البوت من إغلاقها بسرعة إذا انعكس السوق
    const openSymbols = positions.map((p) => p.symbol);
    const symbolsToScan = Array.from(new Set([...openSymbols, ...platformSymbols])).slice(
      0,
      SCAN_CANDIDATES_LIMIT
    );

    const analyses = [];
    const marketMap = new Map();

    for (const sym of symbolsToScan) {
      try {
        const analysis = await getAdvancedMarketAnalysis(sym, TIMEFRAME, 12);
        if (analysis.markPrice > 0) {
          analyses.push(analysis);
          marketMap.set(sym, analysis);
        }
      } catch (symErr) {
        console.warn(`تخطي فحص ${sym}:`, symErr.message);
      }
    }

    if (!analyses.length) {
      throw new Error('لم يتمكن البوت من جلب بيانات أي عقد من المنصة');
    }

    // ترتيب مبدئي حسب سرعة الحركة لتسهيل اختيار الفرص السريعة دون تقييد
    const sortedBySpeed = [...analyses].sort(
      (a, b) => (b.metrics?.scalpScore || 0) - (a.metrics?.scalpScore || 0)
    );

    const candidateList = sortedBySpeed.map((a) => ({
      sym: a.symbol,
      px: a.markPrice,
      m: a.metrics,
      k: a.candles
    }));

    const aiDecision = await askAIWithTripleFallback(
      {
        style: 'fast-scalp-sniper',
        tf: TIMEFRAME,
        bal: Number(availableBalance.toFixed(2)),
        openPos: positions.map((p) => ({
          sym: p.symbol,
          side: p.side,
          entry: p.entryPrice,
          lev: p.leverage,
          pnlPct: Number(p.pnlPercent.toFixed(2))
        })),
        candidates: candidateList
      },
      analyses.map((a) => a.symbol)
    );

    const finalDecision = await executeDecision(aiDecision, {
      availableBalance,
      positions,
      marketMap
    });

    const primaryPrice =
      finalDecision.markPrice ||
      marketMap.get(finalDecision.symbol)?.markPrice ||
      analyses[0].markPrice;

    positions = await getAllOpenPositions(primaryPrice);
    const updatedBalance = await getAvailableBalance();

    botState = {
      env: BINGX_ENV,
      mode: 'scalp-sniper-unrestricted',
      timeframe: TIMEFRAME,
      activeSymbol: finalDecision.symbol,
      leverage: finalDecision.leverage,
      lastUpdate: new Date().toISOString(),
      availableBalance: updatedBalance,
      markPrice: primaryPrice,
      lastDecision: finalDecision,
      lastError: null,
      positions,
      scannedCount: analyses.length
    };

    console.log(
      `[${new Date().toISOString()}] المزود: ${finalDecision.provider} | العملة: ${finalDecision.symbol} | السعر: ${primaryPrice} | القرار: ${finalDecision.action} | الرافعة: ${finalDecision.leverage}x | الصفقات: ${positions.length}`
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
    `الخادم يعمل على المنفذ ${PORT} في وضع (${BINGX_ENV}) | اصطياد سريع حر (${TIMEFRAME}) بدون قيود`
  );
  runBotCycle();
  setInterval(runBotCycle, INTERVAL_MS);
});
