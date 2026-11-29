# AI 회의실 (로컬 실행 버전)

Windows PC에서 실행하는 멀티 AI 회의실 MVP입니다.

## 포함 기능
- Groq, Google Gemini, OpenRouter API 연결 (DeepSeek 제거)
- 한 번의 안건 입력을 연결된 AI에 병렬 전달
- 독립 의견 → 상호 검토/반박 → 총괄 최종 보고
- 회의 기록을 PC의 `data/meetings.json`에 저장
- API 키는 서버에서 AES-256-GCM으로 암호화해 `data/providers.enc`에 저장
- 브라우저에는 API 키를 반환하지 않음

## 실행 방법
1. Node.js 20 이상 설치: https://nodejs.org/
2. 이 폴더에서 `start.bat` 실행
3. 브라우저에서 http://localhost:8787 열기
4. 설정에서 각 AI 서비스의 API 키와 모델 ID를 입력하고 저장
5. 회의실에서 프로젝트와 안건을 입력한 뒤 회의 시작

## API 키 관련
- ChatGPT Plus/Pro 구독은 OpenAI API 크레딧이 아닙니다. OpenAI API 사용은 별도 결제/키가 필요합니다.
- Groq, Gemini, OpenRouter도 각 서비스의 API 키와 사용 권한이 필요합니다. OpenRouter의 무료 모델은 현재 무료 호출 한도(일일 50회 등)와 공급자별 가용성 제한을 따릅니다.
- 실제 호출은 각 공급자 API로 직접 전송되며 해당 업체의 과금 및 정책이 적용됩니다.
- 연결하지 않은 AI는 호출되지 않습니다.
- API 키는 로컬 서버에서 암호화 저장됩니다. 다만 Windows 사용자 계정과 이 폴더에 접근할 수 있는 사람은 파일에 접근할 수 있으므로 PC 계정을 보호하고 `data` 폴더를 공유하지 마세요.
- `data/.local-key`를 삭제하면 기존 암호화 API 키를 복호화할 수 없습니다.
- Gemini API는 URL 쿼리 파라미터로 키를 요구하는 API 방식이므로 서버에서만 호출합니다. 브라우저에는 노출되지 않습니다.

## 안전 범위
이 버전은 회의와 의견 작성까지만 합니다. Git 저장소나 Android Studio 파일을 읽거나 수정하지 않습니다. AI가 제안한 코드를 실제 프로젝트에 적용하는 기능은 포함하지 않았습니다. 향후 명시적 승인과 변경 diff 검토를 거치는 별도 기능으로 추가할 수 있습니다.

## 지원되는 모델 기본값
- OpenAI: `gpt-4.1-mini`
- Groq: `openai/gpt-oss-120b`
- Gemini: `gemini-2.5-flash`
- OpenRouter: `openrouter/free` (무료 모델 자동 선택)

서비스별 모델 가용성은 계정/지역/시점에 따라 달라질 수 있습니다. 설정 화면에서 모델 ID를 변경할 수 있습니다.


## 프로젝트 코드 연결 (v1.1)
1. 회의실 화면에서 Android Studio 프로젝트 폴더를 선택합니다.
2. `프로젝트 연결`을 누릅니다. Java/Kotlin/XML/Gradle 등 텍스트 코드 파일 최대 200개, 총 10MB까지 로컬 스냅샷으로 저장합니다.
3. 회의 안건에 분석할 내용을 적고 회의를 시작하면 연결된 AI들에게 코드 스냅샷이 함께 전달됩니다.
4. `연결 해제`를 누르면 저장된 스냅샷을 삭제합니다.

`.git`, `.gradle`, `build`, `.idea`, `node_modules`, 가상환경 등은 제외합니다. 프로젝트 연결은 복사본만 저장하며 원본 파일을 수정하지 않습니다. API 제공자에게는 회의 시 코드 내용이 전송되므로 비밀키, 서명 파일, 개인정보가 포함된 파일은 선택하지 마세요.


## Groq 연결
- Groq API는 OpenAI 호환 Chat Completions 엔드포인트를 사용합니다.
- API 키 발급: https://console.groq.com/keys
- 기본 모델: `openai/gpt-oss-120b` (모델 가용성 및 요금은 Groq 계정/요금제에 따라 확인하세요).

## OpenRouter 무료 모델 연결
- API 키: https://openrouter.ai/keys
- 기본 모델 ID: `openrouter/free` (OpenRouter가 사용 가능한 무료 모델을 자동 선택)
- 무료 모델은 요청 수와 제공자별 가용성 제한이 있습니다. 현재 Free 계정 기준 무료 모델 호출은 일일 50회 제한이며, 정책은 변경될 수 있습니다. 유료 모델 ID를 직접 넣지 마세요.
- DeepSeek 참가자는 제거했으며, 기존 `data/providers.enc`에 남아 있던 DeepSeek 키 설정은 서버 시작 시 삭제됩니다. 다른 AI 연결 정보는 유지됩니다.


## ChatGPT account connection (personal, local use)

This project integrates OpenAI's official [Sign in with ChatGPT DevKit](https://github.com/openai/sign-in-with-chatgpt-devkit) as a Git submodule. The integration is intended for personal, noncommercial development and experimentation on the user's own Windows PC.

### First-time setup on Windows

Requirements: Windows 10/11, Node.js 22.12 or later, Git with submodule support, and PowerShell.

Clone the repository including its pinned DevKit revision:

```powershell
git clone --recurse-submodules https://github.com/johyeonjin740-sudo/ai-meeting-room.git
cd ai-meeting-room
npm install
npm start
```

If you already cloned the repository without submodules:

```powershell
git submodule update --init --recursive
npm install
npm start
```

The `prestart` script builds the DevKit's local Node SDK before the meeting-room server starts. The browser opens only after you choose **Continue with ChatGPT** in Settings.

### Credential handling

- OAuth and ChatGPT Responses requests run in the local Node.js server, not in browser JavaScript.
- On Windows, the DevKit's encrypted credential store uses Windows DPAPI scoped to the current Windows user account.
- The OAuth callback binds to loopback; the app does not expose a public sign-in endpoint.
- The ChatGPT access and refresh tokens are never returned by the app's HTTP API or rendered in the UI.
- Keep the local `data/chatgpt-auth` directory private. Do not commit or share the `data` directory.

### ChatGPT plan access

Signing in and permission to use ChatGPT plan usage are separate. The app only includes ChatGPT as a meeting participant when the OAuth grant includes `chatgpt.tokens.use.direct`. If that permission is not granted or the account is not eligible, the ChatGPT participant remains unavailable; the app does not silently switch to a paid API key or another billing method. Check [ChatGPT usage and connected apps](https://chatgpt.com/settings/usage) to manage access.

OpenAI currently documents ChatGPT plan usage for eligible Plus and Pro users in open-source local apps. Actual model availability, usage limits, and eligibility are controlled by OpenAI and the signed-in account.

### License notice

The OpenAI DevKit submodule is distributed under the [Sign-in with ChatGPT DevKit Noncommercial License v1.0](https://github.com/openai/sign-in-with-chatgpt-devkit/blob/main/LICENSE). This integration is for personal learning, experimentation, and development only. Do not use it for a business, employer, client, commercial product, or paid service without the required separate permission. The DevKit license and third-party notices remain in the submodule.
