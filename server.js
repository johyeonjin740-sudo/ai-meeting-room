const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { URL } = require('node:url');
const readline = require('node:readline');
const { spawn } = require('node:child_process');
const { createWindowsDpapiEncryption } = require('./chatgpt-windows-dpapi');

const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');
const DATA = path.join(ROOT, 'data');
const PORT = Number(process.env.PORT || 8787);
fs.mkdirSync(DATA, { recursive: true });

const KEY_FILE = path.join(DATA, '.local-key');
const PROVIDERS_FILE = path.join(DATA, 'providers.enc');
const MEETINGS_FILE = path.join(DATA, 'meetings.json');
const PROJECT_DIR = path.join(DATA, 'project-snapshot');
const PROJECT_META = path.join(DATA, 'project.json');
const PROJECT_INDEX = path.join(PROJECT_DIR, '.search-index.jsonl');
const MAX_PROJECT_FILES = 100000;
const MAX_PROJECT_BYTES = 1_000_000_000;
const MAX_IMPORT_CHUNK_BYTES = 1_500_000;
const CHATGPT_AUTH_DIR = path.join(DATA, 'chatgpt-auth');
let chatgptClient = null;
let chatgptSession = { status: 'disconnected', sharing: false };
let chatgptInitError = '';

function getMasterKey() {
  if (!fs.existsSync(KEY_FILE)) fs.writeFileSync(KEY_FILE, crypto.randomBytes(32));
  const key = fs.readFileSync(KEY_FILE);
  if (key.length !== 32) throw new Error('로컬 암호화 키 파일이 손상되었습니다.');
  return key;
}
const MASTER_KEY = getMasterKey();

function encrypt(obj) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', MASTER_KEY, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
  return JSON.stringify({ iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') });
}
function decrypt(raw) {
  if (!raw) return {};
  try {
    const box = JSON.parse(raw);
    const decipher = crypto.createDecipheriv('aes-256-gcm', MASTER_KEY, Buffer.from(box.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(box.tag, 'base64'));
    return JSON.parse(Buffer.concat([decipher.update(Buffer.from(box.data, 'base64')), decipher.final()]).toString('utf8'));
  } catch { return {}; }
}
function readProviders() {
  return fs.existsSync(PROVIDERS_FILE) ? decrypt(fs.readFileSync(PROVIDERS_FILE, 'utf8')) : {};
}
function saveProviders(p) { fs.writeFileSync(PROVIDERS_FILE, encrypt(p)); }
// 사용자가 제외한 Ollama/DeepSeek 설정은 참가자 목록과 API에서 제거합니다.
{ const saved = readProviders(); let changed=false; for (const id of ['deepseek','qwen']) if (saved[id]) { delete saved[id]; changed=true; } if (changed) saveProviders(saved); }
function readMeetings() {
  try { return JSON.parse(fs.readFileSync(MEETINGS_FILE, 'utf8')); } catch { return []; }
}
function saveMeetings(m) { fs.writeFileSync(MEETINGS_FILE, JSON.stringify(m, null, 2)); }

const PROVIDERS = {
  openai: { label:'OpenAI API', endpoint:'https://api.openai.com/v1/chat/completions', defaultModel:'gpt-4.1-mini' },
  cloudflare: { label:'Cloudflare GLM-4.7-Flash', defaultModel:'@cf/zai-org/glm-4.7-flash' },
  nvidia: { label:'NVIDIA Nemotron 3.5 Super', endpoint:'https://integrate.api.nvidia.com/v1/chat/completions', defaultModel:'nvidia/nemotron-3.5-super-vl-120b-a12b' },
  gemini: { label:'Gemini', endpoint:'https://generativelanguage.googleapis.com/v1beta/models', defaultModel:'gemini-2.5-flash' },
  openrouter: { label:'OpenRouter (무료 모델)', endpoint:'https://openrouter.ai/api/v1/chat/completions', defaultModel:'openrouter/free' },
  chatgpt: { label:'ChatGPT 계정', endpoint:'', defaultModel:'gpt-5.5' }
};
const ROLES = {
  openai:'총괄 조정 및 최종 결론',
  cloudflare:'빠른 설계 검토 및 대안 탐색',
  nvidia:'심층 추론 및 코드 검증',
  gemini:'기술 조사 및 대안 탐색',
  openrouter:'독립 검증 및 반론',
  chatgpt:'ChatGPT 계정 기반 분석 및 종합 의견'
};

async function callProvider(id, key, model, messages, system, config={}) {
  const p = PROVIDERS[id];
  if (!p) throw new Error('지원하지 않는 AI입니다.');
  const timeout = AbortSignal.timeout(90000);
  let res, data, content = '';
  const allMessages=[{role:'system',content:system},...messages];
  if (id === 'gemini') {
    if (!key) throw new Error('Gemini API 키가 연결되지 않았습니다.');
    const contents = messages.filter(m=>m.role!=='system').map(m=>({role:m.role==='assistant'?'model':'user',parts:[{text:m.content}]}));
    const prompt = [system, ...messages.filter(m=>m.role==='system').map(m=>m.content)].filter(Boolean).join('\n\n');
    const url = `${p.endpoint}/${encodeURIComponent(model||p.defaultModel)}:generateContent?key=${encodeURIComponent(key)}`;
    res = await fetch(url,{method:'POST',signal:timeout,headers:{'content-type':'application/json'},body:JSON.stringify({systemInstruction:{parts:[{text:prompt}]},contents,generationConfig:{temperature:0.4,maxOutputTokens:1800}})});
    data = await res.json();
    content = data.candidates?.[0]?.content?.parts?.map(x=>x.text||'').join('\n') || '';
  } else if (id === 'cloudflare') {
    if (!key || !config.accountId) throw new Error('Cloudflare API 토큰과 Account ID를 모두 등록해 주세요.');
    const endpoint=`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(config.accountId)}/ai/v1/chat/completions`;
    res=await fetch(endpoint,{method:'POST',signal:timeout,headers:{'content-type':'application/json','authorization':`Bearer ${key}`},body:JSON.stringify({model:model||p.defaultModel,messages:allMessages,temperature:0.4,max_tokens:1800})});
    data=await res.json();
    content=data.choices?.[0]?.message?.content||'';
    if (!res.ok && data.errors?.length) throw new Error(data.errors.map(x=>x.message).join('; '));
  } else {
    if (!key) throw new Error('API 키가 연결되지 않았습니다.');
    const requestBody = {model:model||p.defaultModel,messages:allMessages,temperature:id==='nvidia'?1:0.4,max_tokens:id==='nvidia'?4096:1800};
    if (id === 'nvidia') {
      requestBody.top_p = 0.95;
      requestBody.seed = 42;
      requestBody.parallel_tool_calls = true;
    }
    res = await fetch(p.endpoint,{method:'POST',signal:timeout,headers:{'content-type':'application/json','authorization':`Bearer ${key}`,...(id==='openrouter'?{'http-referer':'http://localhost:8787','x-title':'AI Meeting Room'}:{})},body:JSON.stringify(requestBody)});
    data = await res.json();
    content = data.choices?.[0]?.message?.content || '';
  }
  if (!res.ok) throw new Error(data.error?.message || data.message || `API 오류 (${res.status})`);
  if (!content) throw new Error('AI 응답이 비어 있습니다.');
  return typeof content==='string'?content:JSON.stringify(content);
}

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {'content-type':'application/json; charset=utf-8','content-length':Buffer.byteLength(body),'cache-control':'no-store'});
  res.end(body);
}
async function bodyJson(req) {
  let raw='';
  for await (const chunk of req) {
    raw += chunk;
    if (Buffer.byteLength(raw, 'utf8') > 12_000_000) throw new Error('요청 묶음이 너무 큽니다. 작은 묶음으로 다시 전송해 주세요.');
  }
  return raw ? JSON.parse(raw) : {};
}
function allowedProjectFile(rel) {
  const base = path.basename(rel);
  const ext = path.extname(base).toLowerCase();
  const allowed = new Set(['.java','.kt','.kts','.gradle','.xml','.properties','.toml','.json','.md','.txt','.pro','.rules','.yaml','.yml','.py','.js','.ts','.tsx','.jsx','.html','.css','.scss','.sass','.less','.sql','.sh','.bat','.cmd','.ps1','.c','.cc','.cpp','.h','.hpp','.m','.mm','.swift','.dart','.go','.rs','.rb','.php','.vue','.svelte','.astro','.graphql','.gql','.proto','.ipynb','.csv','.tsv','.ini','.cfg','.conf','.gradle.kts']);
  const allowedNames = new Set(['dockerfile','makefile','gradlew','gradlew.bat','.gitignore','.gitattributes','.editorconfig','.npmrc','.nvmrc','license','notice']);
  return allowed.has(ext) || allowedNames.has(base.toLowerCase());
}
function safeProjectPath(input) {
  const rel = String(input || '').replace(/\\/g,'/').replace(/^\/+/, '');
  if (!rel || rel.length > 500 || rel === '.search-index.jsonl' || rel.split('/').some(x => !x || x === '.' || x === '..' || ['__proto__','constructor','prototype'].includes(x))) return null;
  const ignored = /(^|\/)(\.git|\.gradle|build|\.idea|node_modules|\.venv[^/]*|venv[^/]*|dist|\.cache|\.pytest_cache|__pycache__|target|Pods|DerivedData|\.next|\.turbo|vendor)(\/|$)/i;
  const secret = /(^|\/)(local\.properties|keystore\.properties|signing\.properties|\.env(?:\..*)?|providers\.enc|\.local-key|credentials?\.json|service[-_]?account[^/]*|secrets?\.json|id_rsa|id_ed25519)(\/|$)|\.(jks|keystore|p12|pfx|pem|key|crt|cer|p8|mobileprovision)$/i;
  if (ignored.test(rel) || secret.test(rel)) return null;
  return rel;
}
function projectUploadDir(sessionId) {
  if (!/^[0-9a-f-]{36}$/i.test(String(sessionId || ''))) return null;
  return path.join(DATA, 'project-upload-' + sessionId);
}
function searchTokens(value) {
  return [...new Set((String(value || '').toLowerCase().match(/[a-z0-9_]{2,}|[\uac00-\ud7a3]{2,}/g) || []).slice(0, 600))].slice(0, 140);
}
function extractRelevantExcerpt(full, query, maxChars) {
  let text = '';
  try {
    const fd=fs.openSync(full,'r'); const buf=Buffer.alloc(500000); const n=fs.readSync(fd,buf,0,buf.length,0); fs.closeSync(fd); text=buf.subarray(0,n).toString('utf8');
  } catch { return ''; }
  const lines=text.split(/\r?\n/);
  const terms=[...query].filter(x=>x.length>=3);
  const hits=[];
  for (let i=0;i<lines.length;i++) {
    const line=lines[i].toLowerCase(); let score=0;
    for (const term of terms) if (line.includes(term)) score++;
    if (score) hits.push({i,score});
  }
  const selected=new Set();
  if (hits.length) {
    hits.sort((a,b)=>b.score-a.score);
    for (const hit of hits.slice(0,80)) for (let j=Math.max(0,hit.i-2);j<=Math.min(lines.length-1,hit.i+3);j++) selected.add(j);
  } else {
    for (let i=0;i<Math.min(lines.length,100);i++) selected.add(i);
  }
  const ordered=[...selected].sort((a,b)=>a-b);
  let result='';
  for (const i of ordered) {
    const row=`${i+1}: ${lines[i]}\n`;
    if (result.length+row.length>maxChars) break;
    result+=row;
  }
  return result;
}
async function buildProjectContext(meta, prompt) {
  if (!meta || !Array.isArray(meta.files) || !meta.files.length) return '';
  const query = new Set(searchTokens(prompt));
  const synonymMap = {
    '공':['ball','tennisball','object'], '추적':['track','tracking','tracker'], '궤적':['trajectory','trail','path'],
    '카메라':['camera','preview','capture'], '코트':['court','calibration'], '캘리브레이션':['calibration','court'],
    '랠리':['rally','sequence'], '바운드':['bounce','bouncing'], '영상':['video','frame','media'],
    '인식':['detect','detection','recognition'], '점수':['score','scoring'], '저장':['save','export','storage']
  };
  for (const [ko, en] of Object.entries(synonymMap)) if (String(prompt || '').includes(ko)) en.forEach(x => query.add(x));
  const candidates = [];
  try {
    const rl = readline.createInterface({ input: fs.createReadStream(PROJECT_INDEX, { encoding: 'utf8' }), crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line) continue;
      let row; try { row = JSON.parse(line); } catch { continue; }
      const rel = String(row.path || '');
      if (row.text !== true) continue;
      let score = 0;
      const pathText = rel.toLowerCase();
      for (const term of query) if (term.length >= 2 && pathText.includes(term)) score += 5;
      for (const term of (row.tokens || [])) if (query.has(term) || [...query].some(q => q.length >= 4 && term.includes(q))) score += 2;
      if (/\.(java|kt|kts|gradle|xml|py|js|ts|tsx|jsx)$/i.test(rel)) score += 1;
      if (/(manifest|mainactivity|application|build\.gradle|settings\.gradle|readme|ball|track|court|camera|video|detect|overlay)/i.test(rel)) score += 4;
      if (score > 0) candidates.push({ path: rel, score });
      if (candidates.length > 2500) { candidates.sort((a,b) => b.score-a.score); candidates.length = 1200; }
    }
  } catch {}
  if (!candidates.length) {
    const fallbackFiles = Array.isArray(meta.textFiles) ? meta.textFiles : meta.files;
    for (const rel of fallbackFiles.slice(0, 60)) candidates.push({ path: rel, score: 1 });
  }
  candidates.sort((a,b) => b.score-a.score || a.path.localeCompare(b.path));
  const selected = [...new Map(candidates.map(x => [x.path, x])).values()].slice(0, 45);
  const chunks = [];
  let remaining = 76000;
  for (const item of selected) {
    if (remaining <= 0) break;
    const full = path.resolve(PROJECT_DIR, item.path);
    if (!full.startsWith(PROJECT_DIR + path.sep) || !fs.existsSync(full)) continue;
    const content = extractRelevantExcerpt(full,query,Math.min(7000,remaining));
    if (!content.trim()) continue;
    chunks.push(`\n--- FILE: ${item.path} (relevance ${item.score}) ---\n${content}`);
    remaining -= content.length;
  }
  const fileIndex = selected.slice(0, 45).map(x => x.path).join('\n');
  return `\n\n[로컬 프로젝트 인덱스: ${meta.name}; 전체 ${meta.files.length}개 텍스트 파일, ${Math.round((meta.bytes||0)/1024/1024)}MB]\n[요청 관련 파일 후보]\n${fileIndex}\n[선택 코드 내용]${chunks.join('\n')}\n[프로젝트 발췌 끝]`;
}
function isProviderConnected(id, configs=readProviders()) {
  if (id==='chatgpt') return chatgptSession.status==='connected' && chatgptSession.sharing===true;
  return id==='cloudflare'?!!(configs[id]?.key&&configs[id]?.accountId):!!configs[id]?.key;
}
function safeProviderStatus() {
  const p=readProviders();
  return Object.keys(PROVIDERS).map(id=>({
    id,label:PROVIDERS[id].label,model:p[id]?.model||PROVIDERS[id].defaultModel,
    connected:isProviderConnected(id,p),role:ROLES[id],
    accountIdSet:!!p[id]?.accountId,
    ...(id==='chatgpt'?{authStatus:chatgptSession.status,sharing:!!chatgptSession.sharing,identity:chatgptSession.identity||null,authError:chatgptSession.error?.message||chatgptInitError||''}:{})
  }));
}
async function initializeChatGPT() {
  try {
    if (process.platform!=='win32') throw new Error('ChatGPT 계정 연결은 현재 Windows 로컬 실행 환경에서만 지원합니다.');
    const sdk = await import('./vendor/sign-in-with-chatgpt-devkit/packages/local/dist/index.js');
    chatgptClient = sdk.createChatGPT({
      appName:'AI Meeting Room',
      appId:'ai-meeting-room',
      redirectPort:0,
      storageDir:CHATGPT_AUTH_DIR,
      credentialEncryption:createWindowsDpapiEncryption(),
      openBrowser:async rawUrl=>{
        const target=new URL(rawUrl);
        if(target.origin!=='https://auth.openai.com') throw new Error('허용되지 않은 ChatGPT 로그인 주소입니다.');
        const child=spawn('rundll32.exe',['url.dll,FileProtocolHandler',target.href],{detached:true,stdio:'ignore',windowsHide:true});
        child.unref();
      }
    });
    chatgptSession=await chatgptClient.getSession();
    chatgptClient.subscribe(state=>{chatgptSession=state;});
  } catch(e) {
    chatgptInitError=e.message||'ChatGPT 로그인 모듈을 초기화하지 못했습니다.';
    console.warn('ChatGPT 초기화 오류:',chatgptInitError);
  }
}
async function refreshChatGPTSession() {
  if(chatgptClient) chatgptSession=await chatgptClient.getSession();
  return chatgptSession;
}


// Live meeting sessions stay open until the user explicitly ends them.
const liveSessions = new Map();
function persistMeeting(meeting) {
  const all = readMeetings();
  const index = all.findIndex(x => x.id === meeting.id);
  if (index >= 0) all[index] = meeting; else all.unshift(meeting);
  saveMeetings(all.slice(0,100));
}
function writeSse(res, type, data) {
  if (res.destroyed || res.writableEnded) return;
  res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
}
function emitLive(session, type, data) {
  const item = {type, data};
  session.events.push(item);
  if (session.events.length > 5000) session.events.splice(0, session.events.length - 5000);
  for (const client of [...session.clients]) {
    try { writeSse(client, type, data); } catch { session.clients.delete(client); }
  }
}
function attachLiveClient(session, res, replay=true) {
  res.writeHead(200, {'content-type':'text/event-stream; charset=utf-8','cache-control':'no-cache, no-transform','connection':'keep-alive','x-accel-buffering':'no'});
  res.flushHeaders?.();
  res.write(': connected\n\n');
  if (replay) for (const item of session.events) writeSse(res, item.type, item.data);
  session.clients.add(res);
  res.on('close', () => session.clients.delete(res));
}
function makeLiveSession(meeting, configs, projectContext='') {
  const session = {meeting, configs, projectContext, events:[], clients:new Set(), queue:[], processing:false, stopRequested:false, activeControllers:new Set(), done:false, transcript:[]};
  liveSessions.set(meeting.id, session);
  return session;
}
function contentDeltaFromOpenAI(obj) {
  const value = obj?.choices?.[0]?.delta?.content ?? obj?.choices?.[0]?.message?.content ?? '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(x => typeof x === 'string' ? x : (x.text || '')).join('');
  return '';
}
async function streamProvider(id, config, messages, system, onDelta, controller) {
  const p = PROVIDERS[id];
  if (!p) throw new Error('지원하지 않는 AI입니다.');
  const timeout = AbortSignal.timeout(180000);
  if(id==='chatgpt') {
    if(!chatgptClient) throw new Error(chatgptInitError||'ChatGPT 로그인 모듈이 준비되지 않았습니다.');
    const session=await refreshChatGPTSession();
    if(session.status!=='connected') throw new Error('ChatGPT 계정 로그인이 필요합니다.');
    if(!session.sharing) throw new Error('로그인은 완료됐지만 ChatGPT 요금제 사용 권한이 승인되지 않았습니다. 설정에서 사용 권한을 다시 승인해 주세요.');
    let full='';
    const result=await chatgptClient.streamResponse({model:config.model||p.defaultModel,input:[...messages.filter(m=>m.role!=='system').map(m=>({role:m.role==='assistant'?'assistant':'user',content:m.content}))],instructions:system,signal:controller.signal,onDelta:delta=>{full+=delta;onDelta(delta);}});
    return result.text||full;
  }
  const signal = AbortSignal.any ? AbortSignal.any([timeout, controller.signal]) : controller.signal;
  let endpoint, body, headers={'content-type':'application/json'}, parseGemini=false;
  const allMessages=[{role:'system',content:system},...messages];
  if (id === 'gemini') {
    if (!config.key) throw new Error('Gemini API 키가 연결되지 않았습니다.');
    endpoint = `${p.endpoint}/${encodeURIComponent(config.model||p.defaultModel)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(config.key)}`;
    const contents = messages.filter(m=>m.role!=='system').map(m=>({role:m.role==='assistant'?'model':'user',parts:[{text:m.content}]}));
    body = {systemInstruction:{parts:[{text:system}]},contents,generationConfig:{temperature:0.4,maxOutputTokens:2400}};
    parseGemini = true;
  } else if (id === 'cloudflare') {
    if (!config.key || !config.accountId) throw new Error('Cloudflare API 토큰과 Account ID를 모두 등록해 주세요.');
    endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(config.accountId)}/ai/v1/chat/completions`;
    headers.authorization = `Bearer ${config.key}`;
    body = {model:config.model||p.defaultModel,messages:allMessages,temperature:0.4,max_tokens:2400,stream:true};
  } else {
    if (!config.key) throw new Error('API 키가 연결되지 않았습니다.');
    endpoint = p.endpoint;
    headers.authorization = `Bearer ${config.key}`;
    if (id==='openrouter') Object.assign(headers,{'http-referer':'http://localhost:8787','x-title':'AI Meeting Room'});
    body = {model:config.model||p.defaultModel,messages:allMessages,temperature:id==='nvidia'?1:0.4,max_tokens:id==='nvidia'?4096:2400,stream:true};
    if (id==='nvidia') { body.top_p=0.95; body.seed=42; body.parallel_tool_calls=true; }
  }
  const response = await fetch(endpoint,{method:'POST',signal,headers,body:JSON.stringify(body)});
  if (!response.ok) {
    const raw = await response.text();
    let detail=raw; try { const j=JSON.parse(raw); detail=j.error?.message||j.message||raw; } catch {}
    throw new Error(`${detail || `API 오류 (${response.status})`} [HTTP ${response.status}]`);
  }
  if (!response.body) throw new Error('이 AI 제공자가 스트리밍 응답을 반환하지 않았습니다.');
  const reader=response.body.getReader(); const decoder=new TextDecoder(); let buffer=''; let full='';
  const consume = (block) => {
    const lines=block.split(/\r?\n/);
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const raw=line.slice(5).trim(); if (!raw || raw==='[DONE]') continue;
      let obj; try { obj=JSON.parse(raw); } catch { continue; }
      let delta='';
      if (parseGemini) delta=obj.candidates?.[0]?.content?.parts?.map(x=>x.text||'').join('') || '';
      else delta=contentDeltaFromOpenAI(obj);
      if (delta) { full+=delta; onDelta(delta); }
      if (obj.error?.message) throw new Error(obj.error.message);
    }
  };
  try {
    while (true) {
      const {value,done}=await reader.read();
      buffer+=decoder.decode(value||new Uint8Array(),{stream:!done});
      let match;
      while ((match=buffer.match(/\r?\n\r?\n/))) { const block=buffer.slice(0,match.index); buffer=buffer.slice(match.index+match[0].length); consume(block); }
      if (done) break;
    }
    if (buffer.trim()) consume(buffer);
  } finally { try { reader.releaseLock(); } catch {} }
  if (!full.trim()) throw new Error('AI 응답이 비어 있습니다. 스트리밍 응답 본문이 없습니다.');
  return full;
}
async function runLiveAnswer(session, provider, phase, round, messages, system, final=false) {
  const key=`${phase}-${round}-${provider}-${crypto.randomUUID()}`;
  const controller=new AbortController(); session.activeControllers.add(controller);
  emitLive(session, final?'final_start':'ai_start',{key,provider,phase,round,label:final?'✳ 총괄 AI 최종 보고':''});
  let content=''; let ok=true; let error='';
  try {
    content=await streamProvider(provider,session.configs[provider],messages,system,delta=>emitLive(session,final?'final_delta':'ai_delta',{key,provider,delta}),controller);
  } catch(e) { ok=false; error=e.message||'AI 응답 실패'; content=error; }
  finally { session.activeControllers.delete(controller); }
  emitLive(session,final?'final_done':'ai_done',{key,provider,ok,error,content:ok?'':error});
  return {provider,content,ok,phase,round};
}
function liveContext(session) {
  const m=session.meeting;
  const recent=session.transcript.slice(-24).map(x=>`[${x.speaker}] ${x.text}`).join('\n\n');
  return `회의 제목: ${m.title}\n프로젝트: ${m.project}\n원래 안건: ${m.prompt}\n${session.projectContext}\n\n최근 회의 발언:\n${recent}`;
}
async function processLiveQueue(session) {
  if (session.processing || session.done) return;
  session.processing=true;
  try {
    while (session.queue.length && !session.stopRequested) {
      const item=session.queue.shift();
      if (item.action === 'continue') {
        await runPeerDiscussion(session);
        continue;
      }
      const msg={text:item.text,target:item.target,createdAt:new Date().toISOString()};
      session.meeting.userMessages ||= []; session.meeting.userMessages.push(msg);
      session.transcript.push({speaker:'사용자',text:item.text});
      emitLive(session,'user_message',msg); persistMeeting(session.meeting);
      const targets=item.target==='all'?session.meeting.participants:[item.target].filter(id=>session.meeting.participants.includes(id));
      emitLive(session,'phase',{label:`사용자 발언에 답변 중 · ${targets.length}개 AI`});
      const context=liveContext(session);
      const replies=await Promise.all(targets.map(id=>runLiveAnswer(session,id,'user',session.meeting.userMessages.length,[{role:'user',content:`${context}\n\n새 사용자 발언: ${item.text}\n\n위 발언에 직접 답하고, 다른 AI 의견과 충돌하거나 보완할 점이 있으면 구체적으로 설명하세요.`}],`당신은 ${ROLES[id]} 역할의 회의 참가자입니다. 사용자 발언을 우선 처리하고 근거 중심으로 한국어 답변을 작성하세요.`)));
      session.meeting.userReplies ||= []; session.meeting.userReplies.push(...replies);
      for (const reply of replies) if (reply.ok) session.transcript.push({speaker:PROVIDERS[reply.provider].label,text:reply.content});
      persistMeeting(session.meeting);
      emitLive(session,'phase',{label:'LIVE · 사용자 발언 대기 중'});
    }
  } finally { session.processing=false; if (session.stopRequested) await finishLiveMeeting(session); }
}
async function runPeerDiscussion(session) {
  const m=session.meeting;
  const context=liveContext(session);
  emitLive(session,'phase',{label:'AI 참가자들이 서로의 최신 의견을 검토하고 있습니다.'});
  const turn=(m.discussionTurns?.length||0)+1;
  const replies=await Promise.all(m.participants.map(id=>runLiveAnswer(session,id,'discussion',turn,[{role:'user',content:`${context}\n\n지금까지의 전체 논의를 검토하고 다른 참가자의 의견에 직접 답하세요. 동의·반박·보완점을 구체적으로 제시하고, 앞선 발언을 반복하지 말고 새로운 근거나 대안을 추가하세요.`}],`당신은 ${ROLES[id]} 역할의 회의 참가자입니다. 다른 AI 참가자들과 실제 회의하듯 서로의 발언에 응답하세요. 무조건 반대하지 말고 근거 중심으로 한국어로 토론하세요.`)));
  m.discussionTurns ||= []; m.discussionTurns.push(...replies);
  for (const reply of replies) if (reply.ok) session.transcript.push({speaker:PROVIDERS[reply.provider].label,text:reply.content});
  persistMeeting(m);
  emitLive(session,'phase',{label:'LIVE · 토론 대기 중 · 원할 때 AI 토론을 이어가거나 직접 발언하세요.'});
}
async function finishLiveMeeting(session) {
  if (session.done || session.finishing) return;
  session.finishing=true;
  while (session.processing) await new Promise(resolve=>setTimeout(resolve,100));
  const m=session.meeting; const configs=session.configs;
  emitLive(session,'phase',{label:'회의 종료 요청 · 최종 보고서 작성 중'});
  const transcript=session.transcript.map(x=>`[${x.speaker}]\n${x.text}`).join('\n\n');
  const candidates=m.participants.filter(id=>m.responses.some(x=>x.provider===id&&x.ok));
  candidates.sort((a,b)=>(a==='openai'?-1:b==='openai'?1:0));
  let conclusion='',chair=''; const errors=[];
  for (const id of candidates) {
    const result=await runLiveAnswer(session,id,'final',0,[{role:'user',content:`회의 원래 안건: ${m.prompt}\n프로젝트: ${m.project}\n\n전체 회의 발언:\n${transcript}\n\n최종 보고서에 결론, 합의 사항, 이견, 실행 계획, 남은 질문을 포함하세요.`}],`당신은 회의 의장입니다. 모든 발언을 공정하게 종합하고, 검증되지 않은 주장을 사실처럼 쓰지 말며, 한국어로 보고하세요.`,true);
    if (result.ok) { conclusion=result.content; chair=id; break; }
    errors.push(`${PROVIDERS[id].label}: ${result.content}`);
  }
  if (!conclusion) conclusion=['최종 회의 보고서 (자동 대체 생성)','',`회의 안건: ${m.prompt}`,'','참가 AI의 의견을 검토하고 실행 여부를 결정하세요.',...errors].join('\n');
  m.conclusion=conclusion; m.chair=chair||'자동 대체 보고서'; m.stage='complete'; m.completedAt=new Date().toISOString();
  persistMeeting(m); session.done=true;
  emitLive(session,'meeting_complete',{meeting:m});
  for (const client of [...session.clients]) { try { client.end(); } catch {} }
  session.clients.clear();
}
async function runLiveMeeting(session) {
  const m=session.meeting; const participants=m.participants; session.processing=true;
  emitLive(session,'meeting_started',{id:m.id,title:m.title,project:m.project,participants});
  emitLive(session,'phase',{label:'각 AI가 독립 의견을 작성하고 있습니다.'});
  const first=await Promise.all(participants.map(id=>runLiveAnswer(session,id,'independent',1,[{role:'user',content:`프로젝트: ${m.project}\n회의 주제: ${m.prompt}${session.projectContext}\n\n독립적인 분석과 제안을 작성하세요. 핵심 의견, 근거, 위험, 실행 단계를 포함하세요.`}],`당신의 역할은 ${ROLES[id]}입니다. ${ROLES[id]} 관점에서 독립적으로 분석하고 한국어로 답하세요.`)));
  m.responses=first; for (const x of first) if (x.ok) session.transcript.push({speaker:PROVIDERS[x.provider].label,text:x.content}); persistMeeting(m);
  if (!session.stopRequested) await runPeerDiscussion(session);
  session.processing=false;
  if (session.stopRequested) return finishLiveMeeting(session);
  m.stage='live'; persistMeeting(m);
  emitLive(session,'phase',{label:'LIVE · 회의는 계속 열려 있습니다. 사용자 발언을 기다리는 중입니다.'});
  if (session.queue.length) processLiveQueue(session).catch(e=>emitLive(session,'warning',{message:e.message}));
}

const server = http.createServer(async (req,res)=>{
  const url = new URL(req.url, `http://${req.headers.host||'localhost'}`);
  try {
    if (req.method==='GET' && url.pathname==='/api/chatgpt') {
      await refreshChatGPTSession();
      return send(res,200,{session:chatgptSession,initError:chatgptInitError,usageUrl:'https://chatgpt.com/settings/usage'});
    }
    if (req.method==='POST' && url.pathname==='/api/chatgpt/signin') {
      if(!chatgptClient) return send(res,503,{error:chatgptInitError||'ChatGPT 로그인 모듈이 준비되지 않았습니다.'});
      const b=await bodyJson(req);
      try {
        chatgptSession=await chatgptClient.signIn({newProfile:b.newProfile===true,reconsent:chatgptSession.status==='connected'&&!chatgptSession.sharing,label:'AI Meeting Room'});
        return send(res,200,{session:chatgptSession,profiles:await chatgptClient.listProfiles()});
      } catch(e) {
        await refreshChatGPTSession();
        return send(res,400,{error:e.message||'ChatGPT 로그인에 실패했습니다.',session:chatgptSession});
      }
    }
    if (req.method==='POST' && url.pathname==='/api/chatgpt/disconnect') {
      if(!chatgptClient) return send(res,503,{error:chatgptInitError||'ChatGPT 로그인 모듈이 준비되지 않았습니다.'});
      try { await chatgptClient.disconnect(); } finally { await refreshChatGPTSession(); }
      return send(res,200,{session:chatgptSession});
    }
    if (req.method==='GET' && url.pathname==='/api/chatgpt/models') {
      if(!chatgptClient) return send(res,503,{error:chatgptInitError||'ChatGPT 로그인 모듈이 준비되지 않았습니다.'});
      await refreshChatGPTSession();
      if(chatgptSession.status!=='connected'||!chatgptSession.sharing) return send(res,403,{error:'ChatGPT 요금제 사용 권한이 필요합니다.'});
      return send(res,200,{models:await chatgptClient.listModels()});
    }
    if (req.method==='GET' && url.pathname==='/api/status') return send(res,200,{providers:safeProviderStatus(),meetings:readMeetings().map(m=>({id:m.id,title:m.title,createdAt:m.createdAt,project:m.project,stage:m.stage,participants:m.participants}))});
    if (req.method==='GET' && url.pathname==='/api/meetings') return send(res,200,{meetings:readMeetings()});
    if (req.method==='POST' && url.pathname==='/api/providers') {
      const b=await bodyJson(req), current=readProviders();
      if (!PROVIDERS[b.id]) return send(res,400,{error:'지원하지 않는 AI입니다.'});
      if (b.id==='chatgpt') {
        const model=String(b.model||PROVIDERS.chatgpt.defaultModel).trim();
        if (!model || model.length>200) return send(res,400,{error:'올바른 ChatGPT 모델 ID를 입력해 주세요.'});
        current.chatgpt={model}; saveProviders(current);
        return send(res,200,{providers:safeProviderStatus()});
      }
      const previous=current[b.id]||{};
      const key=String(b.key||'').trim()||previous.key||'';
      const model=String(b.model||PROVIDERS[b.id].defaultModel).trim();
      if (b.id==='cloudflare') {
        const accountId=String(b.accountId||previous.accountId||'').trim();
        if (!key || !accountId) return send(res,400,{error:'Cloudflare API 토큰과 Account ID를 입력해 주세요.'});
        current[b.id]={key,accountId,model};
      } else {
        if (!key) return send(res,400,{error:'API 키를 입력해 주세요.'});
        current[b.id]={key,model};
      }
      saveProviders(current);
      return send(res,200,{providers:safeProviderStatus()});
    }
    if (req.method==='GET' && url.pathname==='/api/project') {
      let meta={connected:false,name:'',files:[],textFiles:[],binaryFiles:[],updatedAt:null,bytes:0};
      try { meta=JSON.parse(fs.readFileSync(PROJECT_META,'utf8')); } catch {}
      const project={connected:!!meta.connected,name:meta.name||'',fileCount:(meta.files||[]).length,textFileCount:(meta.textFiles||[]).length,binaryFileCount:(meta.binaryFiles||[]).length,bytes:meta.bytes||0,updatedAt:meta.updatedAt||null,indexed:!!meta.indexed};
      return send(res,200,{project});
    }
    if (req.method==='POST' && url.pathname==='/api/project/import/start') {
      const b = await bodyJson(req);
      const sessionId = crypto.randomUUID();
      const staging = projectUploadDir(sessionId);
      fs.mkdirSync(path.join(staging, 'files'), { recursive: true });
      const state = { name: String(b.name || 'Android 프로젝트').slice(0,120), files: [], fileBytes: {}, fileKinds: {}, bytes: 0, startedAt: new Date().toISOString() };
      fs.writeFileSync(path.join(staging, 'upload.json'), JSON.stringify(state));
      fs.writeFileSync(path.join(staging, 'search-index.jsonl'), '');
      return send(res,200,{sessionId,limits:{files:MAX_PROJECT_FILES,bytes:MAX_PROJECT_BYTES,chunkBytes:MAX_IMPORT_CHUNK_BYTES}});
    }
    if (req.method==='POST' && url.pathname==='/api/project/import/chunk') {
      const b = await bodyJson(req);
      const staging = projectUploadDir(b.sessionId);
      if (!staging || !fs.existsSync(path.join(staging,'upload.json'))) return send(res,400,{error:'업로드 세션이 만료되었습니다. 다시 연결해 주세요.'});
      const stateFile = path.join(staging,'upload.json');
      const state = JSON.parse(fs.readFileSync(stateFile,'utf8'));
      const files = Array.isArray(b.files) ? b.files : [];
      if (!files.length || files.length > 2000) return send(res,400,{error:'업로드 묶음의 파일 수가 올바르지 않습니다.'});
      let chunkBytes = 0;
      const accepted = [];
      for (const f of files) {
        const rel = safeProjectPath(f.path);
        if (!rel) continue;
        const content = String(f.content || '');
        const bytes = Buffer.byteLength(content,'utf8');
        chunkBytes += bytes;
        if (bytes > 750_000 || chunkBytes > MAX_IMPORT_CHUNK_BYTES) return send(res,400,{error:'업로드 묶음이 1.5MB를 초과했습니다. 더 작은 묶음으로 전송해 주세요.'});
        const hadFile = Object.prototype.hasOwnProperty.call(state.fileBytes,rel);
        const previous = hadFile ? state.fileBytes[rel] : 0;
        if (!hadFile && state.files.length >= MAX_PROJECT_FILES) return send(res,400,{error:'프로젝트 파일 수가 100,000개를 초과합니다.'});
        const nextTotal = state.bytes - previous + bytes;
        if (nextTotal > MAX_PROJECT_BYTES) return send(res,400,{error:'프로젝트 텍스트 파일 총 용량이 1GB를 초과합니다.'});
        const dest = path.resolve(staging,'files',rel);
        if (!dest.startsWith(path.resolve(staging,'files') + path.sep)) return send(res,400,{error:'잘못된 파일 경로가 포함되어 있습니다.'});
        fs.mkdirSync(path.dirname(dest),{recursive:true});
        fs.writeFileSync(dest,content,'utf8');
        state.fileBytes[rel] = bytes;
        if (!hadFile) state.files.push(rel);
        state.fileKinds[rel] = 'text';
        state.bytes = nextTotal;
        const tokens = searchTokens(rel + ' ' + content.slice(0,50000));
        fs.appendFileSync(path.join(staging,'search-index.jsonl'),JSON.stringify({path:rel,tokens,text:true})+'\n');
        accepted.push(rel);
      }
      fs.writeFileSync(stateFile,JSON.stringify(state));
      return send(res,200,{accepted:accepted.length,fileCount:state.files.length,bytes:state.bytes});
    }
    if (req.method==='POST' && url.pathname==='/api/project/import/blob') {
      const sessionId = url.searchParams.get('sessionId');
      const staging = projectUploadDir(sessionId);
      if (!staging || !fs.existsSync(path.join(staging,'upload.json'))) return send(res,400,{error:'업로드 세션이 만료되었습니다.'});
      const rel = safeProjectPath(url.searchParams.get('path'));
      if (!rel) return send(res,400,{error:'안전하지 않거나 지원하지 않는 파일 경로입니다.'});
      const offset = Number(url.searchParams.get('offset') || 0);
      const total = Number(url.searchParams.get('total') || 0);
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(total) || offset < 0 || total <= 0 || total > MAX_PROJECT_BYTES || offset > total) return send(res,400,{error:'파일 업로드 범위가 올바르지 않습니다.'});
      const parts = []; let chunkSize = 0;
      for await (const part of req) { chunkSize += part.length; if (chunkSize > 4_500_000) return send(res,400,{error:'바이너리 업로드 조각은 최대 4.5MB입니다.'}); parts.push(part); }
      const chunk = Buffer.concat(parts);
      if (!chunk.length || offset + chunk.length > total) return send(res,400,{error:'파일 조각의 크기 또는 위치가 올바르지 않습니다.'});
      const stateFile = path.join(staging,'upload.json');
      const state = JSON.parse(fs.readFileSync(stateFile,'utf8'));
      const dest = path.resolve(staging,'files',rel);
      if (!dest.startsWith(path.resolve(staging,'files') + path.sep)) return send(res,400,{error:'잘못된 파일 경로입니다.'});
      const hadFile = Object.prototype.hasOwnProperty.call(state.fileBytes,rel);
      const previous = hadFile ? state.fileBytes[rel] : 0;
      if (offset === 0) {
        if (!hadFile && state.files.length >= MAX_PROJECT_FILES) return send(res,400,{error:'프로젝트 파일 수가 100,000개를 초과합니다.'});
        const nextTotal = state.bytes - previous + total;
        if (nextTotal > MAX_PROJECT_BYTES) return send(res,400,{error:'프로젝트 총 용량이 1GB를 초과합니다.'});
        state.fileBytes[rel] = total; state.bytes = nextTotal;
        if (!hadFile) state.files.push(rel);
        state.fileKinds[rel] = allowedProjectFile(rel) ? 'text-pending' : 'binary';
        fs.mkdirSync(path.dirname(dest),{recursive:true}); fs.writeFileSync(dest,chunk);
      } else {
        if (previous !== total || !fs.existsSync(dest) || fs.statSync(dest).size !== offset) return send(res,400,{error:'파일 조각 순서가 맞지 않습니다. 해당 파일부터 다시 업로드해 주세요.'});
        fs.appendFileSync(dest,chunk);
      }
      if (offset + chunk.length === total) {
        const tokens = searchTokens(rel);
        if (allowedProjectFile(rel)) {
          const fd=fs.openSync(dest,'r'); const headBuffer=Buffer.alloc(Math.min(50000,total)); const n=fs.readSync(fd,headBuffer,0,headBuffer.length,0); fs.closeSync(fd);
          const head=headBuffer.subarray(0,n).toString('utf8'); tokens.push(...searchTokens(head));
          state.fileKinds[rel] = 'text';
          fs.appendFileSync(path.join(staging,'search-index.jsonl'),JSON.stringify({path:rel,tokens:[...new Set(tokens)],text:true})+'\n');
        }
        fs.writeFileSync(stateFile,JSON.stringify(state));
      } else {
        fs.writeFileSync(stateFile,JSON.stringify(state));
      }
      return send(res,200,{ok:true,received:offset+chunk.length,total});
    }
    if (req.method==='POST' && url.pathname==='/api/project/import/complete') {
      const b = await bodyJson(req);
      const staging = projectUploadDir(b.sessionId);
      if (!staging || !fs.existsSync(path.join(staging,'upload.json'))) return send(res,400,{error:'업로드 세션이 없습니다. 다시 연결해 주세요.'});
      const state = JSON.parse(fs.readFileSync(path.join(staging,'upload.json'),'utf8'));
      if (!state.files.length) return send(res,400,{error:'저장할 프로젝트 파일을 찾지 못했습니다.'});
      for (const rel of state.files) {
        const full = path.resolve(staging,'files',rel);
        if (!full.startsWith(path.resolve(staging,'files') + path.sep) || !fs.existsSync(full) || fs.statSync(full).size !== state.fileBytes[rel]) return send(res,400,{error:`업로드 검증 실패: ${rel}`});
      }
      const nextDir = path.join(DATA,'project-snapshot-new');
      const previousDir = path.join(DATA,'project-snapshot-previous');
      fs.rmSync(nextDir,{recursive:true,force:true});
      fs.renameSync(path.join(staging,'files'),nextDir);
      fs.renameSync(path.join(staging,'search-index.jsonl'),path.join(nextDir,'.search-index.jsonl'));
      fs.rmSync(previousDir,{recursive:true,force:true});
      let movedPrevious = false;
      try {
        if (fs.existsSync(PROJECT_DIR)) { fs.renameSync(PROJECT_DIR,previousDir); movedPrevious = true; }
        fs.renameSync(nextDir,PROJECT_DIR);
      } catch (swapError) {
        if (!fs.existsSync(PROJECT_DIR) && movedPrevious && fs.existsSync(previousDir)) fs.renameSync(previousDir,PROJECT_DIR);
        throw swapError;
      }
      const textFiles = state.files.filter(rel => state.fileKinds[rel] === 'text');
      const binaryFiles = state.files.filter(rel => state.fileKinds[rel] !== 'text');
      const meta = {connected:true,name:state.name,files:state.files,textFiles,binaryFiles,updatedAt:new Date().toISOString(),bytes:state.bytes,indexed:true};
      fs.writeFileSync(PROJECT_META,JSON.stringify(meta,null,2));
      fs.rmSync(previousDir,{recursive:true,force:true});
      fs.rmSync(staging,{recursive:true,force:true});
      return send(res,200,{project:{connected:true,name:meta.name,fileCount:meta.files.length,textFileCount:meta.textFiles.length,binaryFileCount:meta.binaryFiles.length,bytes:meta.bytes,updatedAt:meta.updatedAt,indexed:true}});
    }
    if (req.method==='POST' && url.pathname==='/api/project/import/cancel') {
      const b = await bodyJson(req); const staging = projectUploadDir(b.sessionId);
      if (staging) fs.rmSync(staging,{recursive:true,force:true});
      return send(res,200,{ok:true});
    }
    if (req.method==='POST' && url.pathname==='/api/project/import') {
      return send(res,400,{error:'이전 단일 업로드 방식은 종료되었습니다. 회의실 화면을 새로고침한 뒤 프로젝트를 다시 연결해 주세요.'});
    }
    if (req.method==='DELETE' && url.pathname==='/api/project') {
      fs.rmSync(PROJECT_DIR,{recursive:true,force:true}); fs.rmSync(PROJECT_META,{force:true});
      return send(res,200,{ok:true});
    }
    if (req.method==='POST' && url.pathname==='/api/meeting/live') {
      const b=await bodyJson(req); const prompt=String(b.prompt||'').trim();
      if (!prompt) return send(res,400,{error:'회의 주제를 입력해 주세요.'});
      const configs=readProviders();
      const participants=(Array.isArray(b.participants)?b.participants:[]).filter(id=>PROVIDERS[id]&&isProviderConnected(id,configs));
      if (!participants.length) return send(res,400,{error:'연결된 AI가 없습니다. 설정에서 AI 계정을 연결해 주세요.'});
      const project=String(b.project||'일반 회의').slice(0,100); const title=String(b.title||prompt.slice(0,48)).slice(0,100);
      let projectContext='';
      if (fs.existsSync(PROJECT_META)) { try { const meta=JSON.parse(fs.readFileSync(PROJECT_META,'utf8')); projectContext=await buildProjectContext(meta,prompt); } catch(e) { console.warn('프로젝트 참고자료 생략:',e.message); } }
      const meeting={id:crypto.randomUUID(),title,project,prompt,createdAt:new Date().toISOString(),participants,stage:'running',responses:[],critiques:[],discussionTurns:[],userMessages:[],userReplies:[],conclusion:'',events:[]};
      const session=makeLiveSession(meeting,configs,projectContext); attachLiveClient(session,res,false);
      persistMeeting(meeting); runLiveMeeting(session).catch(e=>{emitLive(session,'error',{error:e.message||'실시간 회의 오류'});meeting.stage='error';persistMeeting(meeting);session.done=true;for(const client of [...session.clients]){try{client.end()}catch{}}session.clients.clear();});
      return;
    }
    if (req.method==='GET' && url.pathname.match(/^\/api\/meetings\/[0-9a-f-]+\/stream$/i)) {
      const id=url.pathname.split('/')[3]; let session=liveSessions.get(id);
      if (!session) { const meeting=readMeetings().find(x=>x.id===id); if (!meeting) return send(res,404,{error:'회의를 찾을 수 없습니다.'});
        const configs=readProviders(); session=makeLiveSession(meeting,configs,'');
        if (meeting.stage==='complete') session.done=true;
        else {
          meeting.stage='live'; persistMeeting(meeting);
          session.transcript=[...(meeting.responses||[]),...(meeting.critiques||[]),...(meeting.discussionTurns||[]),...(meeting.userMessages||[]).map(x=>({provider:'user',content:x.text,ok:true})),...(meeting.userReplies||[])].filter(x=>x.ok).map(x=>({speaker:x.provider==='user'?'사용자':(PROVIDERS[x.provider]?.label||x.provider),text:x.content||x.text}));
          emitLive(session,'meeting_started',{id:meeting.id,title:meeting.title,project:meeting.project,participants:meeting.participants||[]});
          for (const item of meeting.responses||[]) { const key=`restore-initial-${item.provider}`; emitLive(session,'ai_start',{key,provider:item.provider,phase:'independent',round:1}); if(item.content) emitLive(session,'ai_delta',{key,provider:item.provider,delta:item.content}); emitLive(session,'ai_done',{key,provider:item.provider,ok:item.ok!==false,error:item.ok===false?item.content:''}); }
          for (const item of meeting.critiques||[]) { const key=`restore-critique-${item.provider}-${item.round||2}`; emitLive(session,'ai_start',{key,provider:item.provider,phase:'critique',round:item.round||2}); if(item.content) emitLive(session,'ai_delta',{key,provider:item.provider,delta:item.content}); emitLive(session,'ai_done',{key,provider:item.provider,ok:item.ok!==false,error:item.ok===false?item.content:''}); }
          for (const item of meeting.discussionTurns||[]) { const key=`restore-discussion-${item.provider}-${item.round||1}-${crypto.randomUUID()}`; emitLive(session,'ai_start',{key,provider:item.provider,phase:'discussion',round:item.round||1}); if(item.content) emitLive(session,'ai_delta',{key,provider:item.provider,delta:item.content}); emitLive(session,'ai_done',{key,provider:item.provider,ok:item.ok!==false,error:item.ok===false?item.content:''}); }
          for (const item of meeting.userMessages||[]) emitLive(session,'user_message',item);
          for (const item of meeting.userReplies||[]) { const key=`restore-user-${item.provider}-${item.round||0}-${crypto.randomUUID()}`; emitLive(session,'ai_start',{key,provider:item.provider,phase:'user',round:item.round||0}); if(item.content) emitLive(session,'ai_delta',{key,provider:item.provider,delta:item.content}); emitLive(session,'ai_done',{key,provider:item.provider,ok:item.ok!==false,error:item.ok===false?item.content:''}); }
          emitLive(session,'phase',{label:'LIVE · 서버 재시작 후 회의에 다시 연결했습니다. 사용자 발언을 기다리는 중입니다.'});
        }
      }
      const hasCompletionEvent=session.events.some(x=>x.type==='meeting_complete');
      const tailOnly=url.searchParams.get('tail')==='1';
      attachLiveClient(session,res,!tailOnly);
      if (session.done) { if(!tailOnly&&!hasCompletionEvent) writeSse(res,'meeting_complete',{meeting:session.meeting}); res.end(); session.clients.delete(res); }
      return;
    }
    if (req.method==='POST' && url.pathname.match(/^\/api\/meetings\/[0-9a-f-]+\/messages$/i)) {
      const id=url.pathname.split('/')[3]; const session=liveSessions.get(id);
      if (!session || session.done || session.stopRequested) return send(res,409,{error:'진행 중인 회의를 찾을 수 없습니다.'});
      const b=await bodyJson(req); const text=String(b.text||'').trim(); const target=String(b.target||'all');
      if (!text) return send(res,400,{error:'발언 내용을 입력해 주세요.'});
      if (text.length>5000) return send(res,400,{error:'발언은 5,000자 이내로 입력해 주세요.'});
      if (target!=='all'&&!session.meeting.participants.includes(target)) return send(res,400,{error:'선택한 AI가 회의 참가자가 아닙니다.'});
      session.queue.push({text,target}); processLiveQueue(session).catch(e=>emitLive(session,'warning',{message:e.message}));
      return send(res,200,{ok:true,note:'발언을 접수했습니다. 현재 AI 응답이 끝난 뒤 전달됩니다.'});
    }
    if (req.method==='POST' && url.pathname.match(/^\/api\/meetings\/[0-9a-f-]+\/discussion$/i)) {
      const id=url.pathname.split('/')[3]; const session=liveSessions.get(id);
      if (!session || session.done || session.stopRequested) return send(res,409,{error:'진행 중인 회의를 찾을 수 없습니다.'});
      if (session.queue.filter(x=>x.action==='continue').length>=2) return send(res,429,{error:'토론 요청이 대기 중입니다. 잠시 기다려 주세요.'});
      session.queue.push({action:'continue'}); processLiveQueue(session).catch(e=>emitLive(session,'warning',{message:e.message}));
      return send(res,200,{ok:true,note:'AI 참가자들에게 토론 이어가기를 요청했습니다. 현재 응답이 끝난 뒤 진행됩니다.'});
    }
    if (req.method==='POST' && url.pathname.match(/^\/api\/meetings\/[0-9a-f-]+\/stop$/i)) {
      const id=url.pathname.split('/')[3]; const session=liveSessions.get(id);
      if (!session || session.done) return send(res,404,{error:'진행 중인 회의를 찾을 수 없습니다.'});
      session.stopRequested=true; for (const controller of session.activeControllers) controller.abort();
      if (!session.processing) finishLiveMeeting(session).catch(e=>emitLive(session,'error',{error:e.message}));
      return send(res,200,{ok:true,note:'회의 종료를 요청했습니다. 진행 중인 응답을 정리한 뒤 최종 보고서를 작성합니다.'});
    }
    if (req.method==='POST' && url.pathname==='/api/meeting') {
      const b=await bodyJson(req);
      const prompt=String(b.prompt||'').trim();
      if (!prompt) return send(res,400,{error:'회의 주제를 입력해 주세요.'});
      const configs=readProviders();
      const participants=(Array.isArray(b.participants)?b.participants:[]).filter(id=>PROVIDERS[id]&&configs[id]?.key);
      if (!participants.length) return send(res,400,{error:'연결된 AI가 없습니다. 설정에서 API 키를 먼저 등록해 주세요.'});
      const rounds=Math.max(1,Math.min(3,Number(b.rounds)||1));
      const project=String(b.project||'일반 회의').slice(0,100);
      const title=String(b.title||prompt.slice(0,48)).slice(0,100);
      let projectContext='';
      if (fs.existsSync(PROJECT_META)) {
        try {
          const meta=JSON.parse(fs.readFileSync(PROJECT_META,'utf8'));
          projectContext = await buildProjectContext(meta,prompt);
        } catch (e) {
          console.warn('프로젝트 참고자료 생략:',e.message);
          projectContext='';
        }
      }
      const meeting={id:crypto.randomUUID(),title,project,prompt,createdAt:new Date().toISOString(),rounds,participants,stage:'running',responses:[],critiques:[],conclusion:'',agreements:'',disagreements:''};
      const baseSystem='당신은 다중 AI 회의실의 참가자입니다. 다른 참가자와 독립적으로 판단하고, 근거와 가정을 분명히 하며, 불확실한 점은 인정하세요. 사용자의 요청에 직접 답하고 실행 가능한 제안을 하세요. 역할: '+ROLES[participants[0]]+'. 한국어로 답하세요.';
      const initial=await Promise.all(participants.map(async id=>{
        try {
          const content=await callProvider(id,configs[id].key,configs[id].model,[{role:'user',content:`프로젝트: ${project}\n회의 주제: ${prompt}${projectContext}\n\n다른 AI와 상의하기 전에 독립적인 분석과 제안을 작성하세요. 핵심 의견, 근거, 위험, 실행 단계를 포함하세요.`}],`당신의 역할은 ${ROLES[id]}입니다. ${baseSystem}`,configs[id]);
          return {provider:id,content,ok:true};
        } catch(e) { return {provider:id,content:e.message,ok:false}; }
      }));
      meeting.responses=initial;
      let critiques=[];
      if (rounds>=2 && participants.length>=2) {
        const summary=initial.map(x=>`[${PROVIDERS[x.provider].label} / ${x.ok?'응답':'오류'}]\n${x.content}`).join('\n\n');
        critiques=await Promise.all(participants.map(async id=>{
          try {
            const content=await callProvider(id,configs[id].key,configs[id].model,[{role:'user',content:`사용자 원래 요청: ${prompt}${projectContext}\n\n참가 AI들의 독립 의견:\n${summary}\n\n다른 의견을 비판적으로 검토하세요. 동의하는 점, 반박할 점, 놓친 위험, 더 나은 통합안을 제시하세요. 무조건 반대하지 말고 근거 중심으로 토론하세요.`}],`당신은 ${ROLES[id]} 역할의 토론 참가자입니다. 모든 의견을 읽고 논리적으로 검토하세요. 한국어로 답하세요.`,configs[id]);
            return {provider:id,content,ok:true};
          } catch(e) { return {provider:id,content:e.message,ok:false}; }
        }));
      }
      meeting.critiques=critiques;
      const successful=initial.filter(x=>x.ok);
      const chairCandidates=successful.map(x=>x.provider);
      chairCandidates.sort((a,b)=>(a==='openai'?-1:b==='openai'?1:0));
      const debate=[...initial.filter(x=>x.ok),...critiques.filter(x=>x.ok)]
        .map(x=>`[${PROVIDERS[x.provider].label}]\n${x.content}`).join('\n\n');

      const chairErrors=[];
      for (const chair of chairCandidates) {
        try {
          const conclusion=await callProvider(
            chair,
            configs[chair].key,
            configs[chair].model,
            [{role:'user',content:`사용자 요청: ${prompt}\n프로젝트: ${project}${projectContext}\n\n회의 참가자들의 의견과 반박:\n${debate}\n\n최종 보고서를 작성하세요. 다음 항목을 포함하세요: 1) 결론 2) 합의된 사항 3) 의견이 갈리는 사항 4) 추천 실행 계획 5) 남은 질문. 한국어로 명확하게 작성하세요.`}],
            `당신은 회의 의장입니다. 참가자들의 의견을 공정하게 종합하고, 근거가 약한 주장은 걸러내며, 해결되지 않은 이견을 숨기지 마세요. 한국어로 답하세요.`,
            configs[chair]
          );
          meeting.conclusion=conclusion;
          meeting.chair=chair;
          break;
        } catch(e) {
          chairErrors.push(`${PROVIDERS[chair].label}: ${e.message}`);
          console.warn('의장 AI 실패, 다음 AI로 전환:',chair,e.message);
        }
      }

      if (!meeting.conclusion) {
        const reportParts=successful.map(x=>`[${PROVIDERS[x.provider].label} 의견]\n${x.content}`);
        const critiqueParts=critiques.filter(x=>x.ok).map(x=>`[${PROVIDERS[x.provider].label} 검토]\n${x.content}`);
        meeting.conclusion=[
          '최종 회의 보고서 (자동 대체 생성)',
          '',
          '1) 결론',
          successful.length
            ? '의장 AI의 최종 요약 생성은 실패했지만, 아래 정상 응답을 바탕으로 검토할 수 있습니다.'
            : '정상 응답한 AI가 없어 확정적인 결론을 내릴 수 없습니다.',
          '',
          '2) 참가 AI의 정상 응답',
          ...(reportParts.length?reportParts:['정상 응답 없음']),
          '',
          '3) 추가 검토 의견',
          ...(critiqueParts.length?critiqueParts:['추가 검토 응답 없음']),
          '',
          '4) 의장 생성 실패 내역',
          ...(chairErrors.length?chairErrors:['정상 응답한 의장 후보 없음']),
          '',
          '5) 권장 사항',
          '위 AI 의견을 확인한 뒤 실행 여부를 결정하세요.'
        ].join('\n');
        meeting.chair='자동 대체 보고서';
      }
      meeting.stage='complete';
      const all=readMeetings(); all.unshift(meeting); saveMeetings(all.slice(0,100));
      return send(res,200,{meeting});
    }
    if (req.method==='DELETE' && url.pathname.startsWith('/api/meetings/')) {
      const id=url.pathname.split('/').pop(); saveMeetings(readMeetings().filter(m=>m.id!==id)); return send(res,200,{ok:true});
    }
    if (req.method==='GET') {
      const requested=path.normalize(path.join(PUBLIC,decodeURIComponent(url.pathname==='/ '?'/':url.pathname)));
      const file= requested.startsWith(PUBLIC) ? (fs.existsSync(requested)&&fs.statSync(requested).isFile()?requested:path.join(PUBLIC,'index.html')) : path.join(PUBLIC,'index.html');
      const ext=path.extname(file);
      const types={'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8','.svg':'image/svg+xml'};
      res.writeHead(200,{'content-type':types[ext]||'application/octet-stream'}); return fs.createReadStream(file).pipe(res);
    }
    return send(res,404,{error:'Not found'});
  } catch(e) { return send(res,500,{error:e.message||'서버 오류'}); }
});
initializeChatGPT().finally(()=>server.listen(PORT,'127.0.0.1',()=>console.log(`AI 회의실 실행 중: http://localhost:${PORT}`)));
