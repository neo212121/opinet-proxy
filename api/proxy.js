// 이 코드는 Vercel 서버에서 실행됩니다.
// Opinet API 요청을 중계해주는 역할을 합니다.
//
// 사용법: /api/proxy?date=YYYYMMDD
//
// 오피넷 무료 API로 조회 가능한 전국 평균 유가는 다음 두 가지뿐입니다.
//   - avgAllPrice.do    : 오늘(현재) 전국 평균가격  (date 파라미터 없음)
//   - avgRecentPrice.do : 최근 7일간 전국 일일 평균가격
// 따라서 요청한 날짜가 오늘이면 avgAllPrice.do, 최근 7일 이내면 avgRecentPrice.do 에서
// 해당 날짜의 가격을 찾아 돌려줍니다. 그보다 과거 날짜는 오피넷이 제공하지 않으므로
// 404 와 함께 조회 가능한 기간을 알려줍니다.
//
// 응답 형식(기존 프론트엔드와 호환):
//   { RESULT: { OIL: [{ PRODCD, PRODNM, PRICE, DATE }] }, requestedDate, priceDate }

const OPINET_BASE = 'https://www.opinet.co.kr/api';

// 오피넷 인증키 파라미터는 현재 공식 문서상 `certkey` 이며,
// 예전 문서/예제에서는 `code` 를 사용했습니다. 둘 다 보내서 어느 쪽이든 인식되게 합니다.
function buildUrl(endpoint, apiKey, extra = {}) {
  const params = new URLSearchParams({ out: 'json', certkey: apiKey, code: apiKey, ...extra });
  return `${OPINET_BASE}/${endpoint}?${params.toString()}`;
}

async function callOpinet(endpoint, apiKey, extra) {
  const res = await fetch(buildUrl(endpoint, apiKey, extra), {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; opinet-proxy)', Accept: 'application/json' },
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`${endpoint} HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    // 인증키 오류 등일 때 오피넷은 JSON 이 아닌 응답(HTML/XML 오류)을 줄 수 있습니다.
    throw new Error(`${endpoint} JSON 아님: ${text.slice(0, 200)}`);
  }
  const oil = data && data.RESULT && data.RESULT.OIL;
  if (!Array.isArray(oil)) {
    throw new Error(`${endpoint} 응답에 RESULT.OIL 없음: ${text.slice(0, 200)}`);
  }
  return oil;
}

// 한국 시간 기준 오늘 날짜 (YYYYMMDD)
function todayKST() {
  const kst = new Date(Date.now() + 9 * 60 * 60 * 1000);
  return kst.toISOString().slice(0, 10).replace(/-/g, '');
}

const normDate = (v) => String(v || '').replace(/[^0-9]/g, '').slice(0, 8);

export default async function handler(request, response) {
  response.setHeader('Access-Control-Allow-Origin', '*');

  // 1. Opinet API 키를 Vercel 환경변수에서 안전하게 가져옵니다.
  const apiKey = process.env.OPINET_API_KEY;
  if (!apiKey) {
    response.setHeader('Cache-Control', 'no-store');
    return response.status(500).json({ error: 'OPINET_API_KEY 환경변수가 설정되지 않았습니다.' });
  }

  // 2. 사용자가 요청한 날짜를 가져옵니다. (예: ?date=20250619)
  const requestUrl = new URL(request.url, `https://${request.headers.host}`);
  const date = normDate(requestUrl.searchParams.get('date'));
  if (date.length !== 8) {
    response.setHeader('Cache-Control', 'no-store');
    return response.status(400).json({ error: '날짜(date) 파라미터가 필요합니다. 형식: YYYYMMDD' });
  }

  const today = todayKST();
  if (date > today) {
    response.setHeader('Cache-Control', 'no-store');
    return response.status(404).json({ error: '미래 날짜의 유가는 조회할 수 없습니다.', requestedDate: date });
  }

  const errors = [];

  try {
    let oil = null;
    let priceDate = date;
    let gotAnyData = false; // 오피넷이 한 건이라도 데이터를 돌려줬는지

    // 3. 오늘 날짜는 현재 전국 평균가격(avgAllPrice.do)으로 조회합니다. (호출 1회)
    if (date === today) {
      try {
        const current = await callOpinet('avgAllPrice.do', apiKey);
        if (current.length) {
          gotAnyData = true;
          oil = current.map((o) => ({
            PRODCD: o.PRODCD,
            PRODNM: o.PRODNM,
            PRICE: o.PRICE,
            DATE: normDate(o.TRADE_DT) || today,
          }));
          priceDate = oil[0].DATE;
        }
      } catch (e) {
        errors.push(e.message);
      }
    }

    // 4. 과거 날짜(또는 오늘 조회 실패 시)는 최근 7일 일별 평균가격에서 해당 날짜를 찾습니다.
    const byDate = {};
    if (!oil) {
      try {
        const recent = await callOpinet('avgRecentPrice.do', apiKey);
        if (recent.length) gotAnyData = true;
        for (const o of recent) {
          const d = normDate(o.DATE || o.TRADE_DT);
          if (!d) continue;
          (byDate[d] = byDate[d] || []).push({
            PRODCD: o.PRODCD,
            PRODNM: o.PRODNM,
            PRICE: o.PRICE,
            DATE: d,
          });
        }
        oil = byDate[date] || null;
      } catch (e) {
        errors.push(e.message);
      }
    }

    if (!oil || oil.length === 0) {
      if (errors.length && !gotAnyData) {
        throw new Error(errors.join(' | '));
      }
      response.setHeader('Cache-Control', 'no-store');
      if (!gotAnyData) {
        // 오피넷은 인증키가 틀리거나 만료되면 오류 대신 빈 목록({"RESULT":{"OIL":[]}})을 돌려줍니다.
        return response.status(502).json({
          error: '오피넷이 빈 데이터를 보냈습니다. 인증키(OPINET_API_KEY)가 유효하지 않거나 하루 호출 한도를 초과했을 수 있습니다. 관리자에게 문의해 주세요.',
          requestedDate: date,
        });
      }
      const available = Object.keys(byDate).sort();
      return response.status(404).json({
        error: '해당 날짜의 유가 정보가 없습니다. 오피넷 무료 API는 최근 7일간의 전국 평균가격만 제공합니다.',
        requestedDate: date,
        availableFrom: available[0] || null,
        availableTo: available[available.length - 1] || null,
      });
    }

    // 5. 성공적으로 받은 데이터를 사용자 브라우저에게 전달합니다.
    response.setHeader('Cache-Control', 's-maxage=3600, stale-while-revalidate'); // 1시간 캐시
    return response.status(200).json({
      RESULT: { OIL: oil },
      requestedDate: date,
      priceDate,
    });
  } catch (error) {
    // 6. 에러가 발생한 경우 (인증키 값은 응답에 노출하지 않습니다)
    const detail = String(error.message || error).split(apiKey).join('***');
    console.error('프록시 에러:', detail);
    response.setHeader('Cache-Control', 'no-store');
    return response.status(502).json({ error: '오피넷 API 호출에 실패했습니다.', details: detail });
  }
}
