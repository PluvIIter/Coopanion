import type { en } from './strings.ts';

export const cooText: Partial<typeof en> = {
  description: (names: readonly string[]) => `一個模組連接 ${names.join('、')}；依 API 位址判斷是哪一家、走哪種協定。思考可調整五段。`,
  tiers: { off: '不思考', low: '思考 · 快', medium: '思考 · 均衡', high: '思考 · 標準', max: '思考 · 最深' },
  protocol: '協定',
  protocolHint: '留空時，列出的服務使用它自己的協定，其他位址使用 responses。responses：POST <位址>/responses；chat：POST <位址>/chat/completions；anthropic：Messages API，位址填寫 /v1 之前的部分；gemini：Gemini API，位址填寫 /models 之前的部分。',
  badProtocol: (protocols: string) => `協定只能是 ${protocols}`,
  httpRemote: "遠端位址只能用 https:http 不加密，API Key 和對話會以明文傳輸。本機和區域網路的位址可以用 http。",
  gemini: {
    safetyMode: 'Gemini 安全過濾',
    safetyModeHint: 'default 使用預設過濾；relaxed 放寬安全門檻以減少正常對話誤截斷。',
    mediaResolution: 'Gemini 畫面清晰度',
    mediaResolutionHint: '控制圖片與影片的原生解析度檔位（low 省 Token，high 更清晰）。',
    googleSearch: 'Gemini Google 搜尋',
    googleSearchHint: '在主對話附加 googleSearch 工具；與自訂工具衝突時會自動回退。',
    urlContext: 'Gemini URL 網頁讀取',
    urlContextHint: '允許 Gemini 直接讀取對話中附帶的網頁連結。',
    badSafetyMode: (modes: string) => `安全過濾只能是 ${modes}`,
    badMediaResolution: (modes: string) => `畫面清晰度只能是 ${modes}`,
  },
  chatgpt: {
    panel: 'ChatGPT 帳號',
    description: '以 ChatGPT 帳號登入，請求計入該帳號的 ChatGPT 方案用量。',
    signedOut: '未登入 ChatGPT',
    returnToApp: '登入結果會在應用程式裡顯示，可以關閉這個頁面。',
    reasons: { access_denied: '沒有同意授權', plan_not_granted: '這個帳號沒有授權使用 ChatGPT 方案', invalid_token_response: '服務已回應，但回應格式不相容', unsupported_country_region_territory: '所在地區不受該服務支援；支援的地區見 https://developers.openai.com/api/docs/supported-countries', timeout: '瀏覽器裡的登入逾時了' },
  },
};
