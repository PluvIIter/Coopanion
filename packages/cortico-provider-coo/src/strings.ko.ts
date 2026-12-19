import type { en } from './strings.ts';

export const cooText: Partial<typeof en> = {
  description: (names: readonly string[]) => `모듈 하나로 ${names.join(', ')}에 연결합니다. 기본 URL로 어느 서비스인지, 어떤 프로토콜을 쓰는지 판단합니다. 추론은 다섯 단계로 조절할 수 있습니다.`,
  tiers: { off: '추론 안 함', low: '추론 · 빠름', medium: '추론 · 균형', high: '추론 · 표준', max: '추론 · 최대' },
  protocol: '프로토콜',
  protocolHint: '비워 두면 목록에 있는 서비스는 자체 프로토콜을, 그 밖의 URL은 responses를 씁니다. responses: POST <URL>/responses, chat: POST <URL>/chat/completions, anthropic: Messages API이며 URL은 /v1 앞부분까지, gemini: Gemini API이며 URL은 /models 앞부분까지 입력합니다.',
  badProtocol: (protocols: string) => `프로토콜은 ${protocols} 중 하나여야 합니다`,
  httpRemote: "원격 주소는 https만 쓸 수 있습니다. http는 암호화되지 않아 API Key와 대화가 평문으로 전송됩니다. 이 컴퓨터나 로컬 네트워크의 주소는 http를 써도 됩니다.",
  gemini: {
    safetyMode: 'Gemini 안전 필터',
    safetyModeHint: 'default는 기본 필터를 사용합니다. relaxed는 임계값을 낮춰 정상 대화 차단을 줄입니다.',
    mediaResolution: 'Gemini 미디어 해상도',
    mediaResolutionHint: '이미지 및 동영상의 기본 해상도 단계입니다(low는 토큰 절약, high는 더 선명함).',
    googleSearch: 'Gemini Google 검색',
    googleSearchHint: '주 대화에 googleSearch를 추가합니다. 사용자 정의 도구와 함께 거부되면 제외하고 한 번 재시도합니다.',
    urlContext: 'Gemini URL 컨텍스트',
    urlContextHint: '대화에 포함된 웹 링크를 Gemini가 직접 읽을 수 있도록 허용합니다.',
    badSafetyMode: (modes: string) => `안전 필터는 ${modes} 중 하나여야 합니다`,
    badMediaResolution: (modes: string) => `미디어 해상도는 ${modes} 중 하나여야 합니다`,
  },
  chatgpt: {
    panel: 'ChatGPT 계정',
    description: 'ChatGPT 계정으로 로그인하며, 요청은 해당 계정의 ChatGPT 요금제 사용량에 포함됩니다.',
    signedOut: 'ChatGPT에 로그인하지 않았습니다',
    returnToApp: '로그인 결과는 앱에 표시됩니다. 이 탭은 닫아도 됩니다.',
    reasons: { access_denied: '접근이 허용되지 않았습니다', plan_not_granted: '이 계정에서 ChatGPT 요금제 사용이 허용되지 않았습니다', invalid_token_response: '서비스가 응답했지만 응답 형식이 호환되지 않습니다', unsupported_country_region_territory: '현재 지역은 이 서비스를 지원하지 않습니다. 지원 지역: https://developers.openai.com/api/docs/supported-countries', timeout: '브라우저 로그인 시간이 초과되었습니다' },
  },
};
