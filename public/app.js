const $=s=>document.querySelector(s);
const names={openai:'OpenAI API',cloudflare:'Cloudflare GLM-4.7-Flash',nvidia:'NVIDIA Nemotron 3.5 Super',gemini:'Gemini',openrouter:'OpenRouter (무료 모델)'};
const roles={openai:'총괄 조정 및 최종 결론',cloudflare:'빠른 설계 검토 및 대안 탐색',nvidia:'심층 추론 및 코드 검증',gemini:'기술 조사 및 대안 탐색',openrouter:'독립 검증 및 반론',chatgpt:'ChatGPT 계정으로 직접 연결'};
let status=[],history=[];
let activeMeetingId = null;
let liveMeta = null;
let liveEventLog = [];
let liveWasCompleted = false;
const liveBus = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('ai-meeting-room-live-v2') : null;
if (liveBus) {
  liveBus.onmessage = (event) => {
    const message = event.data || {};
    if (message.type === 'request_snapshot') {
      liveBus.postMessage({
        type: 'snapshot', clientId: message.clientId,
        meetingId: activeMeetingId, meta: liveMeta,
        events: liveEventLog, completed: liveWasCompleted
      });
    }
  };
}
function publishLiveEvent(type, data) {
  liveEventLog.push({ type, data });
  if (liveEventLog.length > 20000) liveEventLog.splice(0, 5000);
  if (liveBus) liveBus.postMessage({ type: 'event', eventType: type, data });
}
function toast(s){const t=$('#toast');t.textContent=s;t.classList.add('show');setTimeout(()=>t.classList.remove('show'),3600)}
async function api(url,opt={}){const r=await fetch(url,{headers:{'content-type':'application/json'},...opt});const d=await r.json();if(!r.ok)throw Error(d.error||'요청 실패');return d}
async function refresh(){const d=await api('/api/status');status=d.providers;history=d.meetings;renderChips();renderAgents();renderSettings();renderHistory();await refreshProject()}
function renderChips(){$('#participantChips').innerHTML=status.map(p=>`<span class="chip ${p.connected?'on':''}">${p.connected?'●':'○'} ${names[p.id]}</span>`).join('')}
function renderAgents(){$('#agentList').innerHTML=status.map(p=>`<div class="agent"><div class="agenthead"><h3>${names[p.id]}</h3><span class="status ${p.connected?'on':''}">${p.connected?'연결됨':'연결 필요'}</span></div><p class="muted">${roles[p.id]}</p><p class="muted">모델: ${p.model}</p></div>`).join('')}
function renderSettings(){
  $('#providerSettings').innerHTML=status.map(p=>{
    if(p.id==='chatgpt'){
      const connected=p.connected, auth=p.authStatus||'disconnected';
      const identity=p.identity?.email||p.identity?.name||'';
      const stateLabel=connected?'요금제 사용 가능':auth==='connected'?'로그인됨 · 사용 권한 미승인':auth==='connecting'?'로그인 진행 중':'로그인 필요';
      return `<div class="setting chatgpt-setting">
        <div class="agenthead"><b>ChatGPT 계정 연결</b><span class="status ${connected?'on':''}">${stateLabel}</span></div>
        <p class="muted">OpenAI 공식 Sign in with ChatGPT · API 키 불필요</p>
        ${identity?`<p class="muted">계정: ${esc(identity)}</p>`:''}
        <label class="muted">ChatGPT 모델 ID</label><input id="model-chatgpt" value="${p.model}" autocomplete="off">
        <button type="button" onclick="saveChatGPTModel()">모델 저장</button>
        <p class="muted">${p.authError?esc(p.authError):'로그인 후 ChatGPT 요금제 사용 권한을 별도로 승인해야 회의에 참가할 수 있습니다.'}</p>
        <div class="setting-actions">
          <button type="button" onclick="connectChatGPT()">${auth==='connected'?'사용 권한 다시 확인':'Continue with ChatGPT'}</button>
          ${auth==='connected'?'<button type="button" class="secondary" onclick="disconnectChatGPT()">연결 해제</button>':''}
          <a href="https://chatgpt.com/settings/usage" target="_blank" rel="noopener">사용량 및 앱 권한 관리</a>
        </div></div>`;
    }
    const cloud=p.id==='cloudflare';
    return `<div class="setting"><div class="agenthead"><b>${names[p.id]}</b><span class="status ${p.connected?'on':''}">${p.connected?'연결됨':'미연결'}</span></div><p class="muted">${roles[p.id]}</p><label class="muted">모델 ID</label><input id="model-${p.id}" value="${p.model}" autocomplete="off">${cloud?`<label class="muted">Cloudflare Account ID</label><input id="account-${p.id}" placeholder="Account ID 입력" autocomplete="off"><label class="muted">Workers AI API Token</label><input id="key-${p.id}" type="password" placeholder="${p.connected?'새 토큰 입력 시 교체':'API 토큰 붙여넣기'}" autocomplete="new-password">`:`<label class="muted">API 키 ${p.connected?'(새 키 입력 시 교체)':''}</label><input id="key-${p.id}" type="password" placeholder="${p.connected?'저장된 키는 다시 표시되지 않습니다':'API 키 붙여넣기'}" autocomplete="new-password">`}<button onclick="saveProvider('${p.id}')">안전하게 저장</button></div>`;
  }).join('');
}
async function connectChatGPT(){
  try{
    const result=await api('/api/chatgpt/signin',{method:'POST',body:JSON.stringify({newProfile:false})});
    await refresh();
    if(result.session?.sharing){
      try{
        const catalog=await api('/api/chatgpt/models');
        const available=catalog.models||[];
        const current=status.find(x=>x.id==='chatgpt')?.model;
        if(available.length&&!available.some(x=>x.slug===current)){
          await api('/api/providers',{method:'POST',body:JSON.stringify({id:'chatgpt',model:available[0].slug})});
          await refresh();
        }
      }catch(modelError){toast('로그인은 연결됐지만 모델 목록 확인에 실패했습니다: '+modelError.message);return;}
    }
    toast(result.session?.sharing?'ChatGPT 계정과 요금제 사용 권한이 연결됐습니다.':'로그인은 됐지만 요금제 사용 권한은 승인되지 않았습니다.');
  }catch(e){await refresh().catch(()=>{});toast(e.message);}
}
async function disconnectChatGPT(){
  if(!confirm('이 PC에 저장된 ChatGPT 연결을 해제할까요?'))return;
  try{await api('/api/chatgpt/disconnect',{method:'POST',body:'{}'});await refresh();toast('ChatGPT 연결을 해제했습니다.');}
  catch(e){toast(e.message);}
}
async function saveChatGPTModel(){
  try{await api('/api/providers',{method:'POST',body:JSON.stringify({id:'chatgpt',model:$('#model-chatgpt').value})});await refresh();toast('ChatGPT 모델 설정을 저장했습니다.');}
  catch(e){toast(e.message);}
}
async function refreshProject(){try{const d=await api('/api/project');const p=d.project;$('#projectStatus').textContent=p.connected?'연결됨':'연결 안 됨';$('#projectStatus').classList.toggle('on',!!p.connected);$('#projectInfo').textContent=p.connected?`${p.name} · ${(p.fileCount||0).toLocaleString()}개 파일 · ${(p.bytes/1024/1024).toFixed(1)}MB`:'프로젝트 최대 100,000개 파일 / 1GB · 4MB 분할 업로드';if(p.connected)$('#project').value=p.name}catch(e){}}
async function connectProject(){
  const selected=[...($('#projectFolder').files||[])];
  if(!selected.length){toast('Android Studio 프로젝트 폴더를 선택해 주세요.');return}
  const textExt=/\.(java|kt|kts|gradle|xml|properties|toml|json|md|txt|pro|rules|ya?ml|py|js|ts|tsx|jsx|html|css|scss|sass|less|sql|sh|bat|cmd|ps1|c|cc|cpp|h|hpp|m|mm|swift|dart|go|rs|rb|php|vue|svelte|astro|graphql|gql|proto|ipynb|csv|tsv|ini|cfg|conf)$/i;
  const textNames=/^(Dockerfile|Makefile|gradlew|gradlew\.bat|\.gitignore|\.gitattributes|\.editorconfig|\.npmrc|\.nvmrc|LICENSE|NOTICE)$/i;
  const ignored=/(^|\/)(\.git|\.gradle|build|\.idea|node_modules|\.venv[^/]*|venv[^/]*|dist|\.cache|\.pytest_cache|__pycache__|target|Pods|DerivedData|\.next|\.turbo|vendor)(\/|$)/i;
  const secret=/(^|\/)(local\.properties|keystore\.properties|signing\.properties|\.env(?:\..*)?|providers\.enc|\.local-key|credentials?\.json|service[-_]?account[^/]*|secrets?\.json|id_rsa|id_ed25519)(\/|$)|\.(jks|keystore|p12|pfx|pem|key|crt|cer|p8|mobileprovision)$/i;
  const candidates=[];let plannedBytes=0;let skipped=0;
  for(const f of selected){
    const full=f.webkitRelativePath||f.name;const rel=full.split('/').slice(1).join('/')||f.name;
    if(ignored.test(rel)||secret.test(rel)||f.size===0){skipped++;continue}
    candidates.push({file:f,path:rel,text:textExt.test(rel)||textNames.test(f.name)});plannedBytes+=f.size;
  }
  if(!candidates.length){toast('업로드할 파일을 찾지 못했습니다.');return}
  if(candidates.length>100000){toast(`프로젝트 파일이 ${candidates.length.toLocaleString()}개입니다. 최대 100,000개까지 연결할 수 있습니다.`);return}
  if(plannedBytes>1000000000){toast('프로젝트 전체 용량이 1GB를 초과합니다.');return}
  const button=$('#connectProject');button.disabled=true;let sessionId='';
  try{
    button.textContent='업로드 준비 중…';
    const root=(selected.find(f=>f.webkitRelativePath)?.webkitRelativePath||'Android 프로젝트').split('/')[0];
    const started=await api('/api/project/import/start',{method:'POST',body:JSON.stringify({name:root})});sessionId=started.sessionId;
    let batch=[],batchBytes=0,uploaded=0,uploadedBytes=0;
    async function flush(){if(!batch.length)return;await api('/api/project/import/chunk',{method:'POST',body:JSON.stringify({sessionId,files:batch})});uploaded+=batch.length;uploadedBytes+=batchBytes;batch=[];batchBytes=0;button.textContent=`텍스트 업로드… ${uploaded.toLocaleString()}개 · ${Math.round(uploadedBytes/Math.max(1,plannedBytes)*100)}%`;await new Promise(resolve=>setTimeout(resolve,0));}
    async function uploadBlob(item){await flush();const size=item.file.size;for(let offset=0;offset<size;offset+=4_000_000){const end=Math.min(size,offset+4_000_000);const url='/api/project/import/blob?sessionId='+encodeURIComponent(sessionId)+'&path='+encodeURIComponent(item.path)+'&offset='+offset+'&total='+size;const r=await fetch(url,{method:'POST',headers:{'content-type':'application/octet-stream'},body:item.file.slice(offset,end)});let d={};try{d=await r.json()}catch{}if(!r.ok)throw Error(d.error||'파일 업로드 실패');}uploaded++;uploadedBytes+=size;button.textContent=`파일 업로드… ${uploaded.toLocaleString()} / ${candidates.length.toLocaleString()}개`;await new Promise(resolve=>setTimeout(resolve,0));}
    for(const item of candidates){
      if(item.text&&item.file.size<=750000){const content=await item.file.text();if(content.includes('\u0000')){await uploadBlob({...item,text:false});continue}batch.push({path:item.path,content});batchBytes+=item.file.size;if(batchBytes>=650000||batch.length>=2000)await flush();}
      else await uploadBlob(item);
    }
    await flush();button.textContent='검증 및 인덱스 완성 중…';
    const completed=await api('/api/project/import/complete',{method:'POST',body:JSON.stringify({sessionId})});sessionId='';
    $('#projectStatus').textContent='연결됨';$('#projectStatus').classList.add('on');$('#projectInfo').textContent=`${completed.project.name} · ${completed.project.fileCount.toLocaleString()}개 파일 · ${(completed.project.bytes/1024/1024).toFixed(1)}MB`;
    $('#project').value=completed.project.name;
    toast(`프로젝트 연결 완료 · ${completed.project.fileCount.toLocaleString()}개 저장 · 텍스트 ${completed.project.textFileCount}개 · 바이너리 ${completed.project.binaryFileCount}개 · 제외 ${skipped}개`);
  }catch(e){if(sessionId){try{await api('/api/project/import/cancel',{method:'POST',body:JSON.stringify({sessionId})})}catch{}}toast('프로젝트 연결 실패: '+e.message)}
  finally{button.disabled=false;button.textContent='프로젝트 연결'}
}
async function disconnectProject(){try{await api('/api/project',{method:'DELETE'});$('#projectStatus').textContent='연결 안 됨';$('#projectStatus').classList.remove('on');$('#projectInfo').textContent='프로젝트 최대 100,000개 파일 / 1GB · 4MB 분할 업로드';toast('프로젝트 연결을 해제했습니다.')}catch(e){toast(e.message)}}
async function saveProvider(id){try{const model=$('#model-'+id).value;const body={id,model,key:$('#key-'+id).value};if(id==='cloudflare'){body.accountId=$('#account-cloudflare').value.trim();if(!body.accountId&&!status.find(x=>x.id===id).accountIdSet)throw Error('Cloudflare Account ID를 입력해 주세요.')}if(!body.key&&!status.find(x=>x.id===id).connected)throw Error('API 키를 입력해 주세요.');await api('/api/providers',{method:'POST',body:JSON.stringify(body)});const keyInput=$('#key-'+id);if(keyInput)keyInput.value='';await refresh();toast(names[id]+' 연결 정보를 저장했습니다.')}catch(e){toast(e.message)}}
function renderHistory(){const el=$('#historyList');if(!history.length){el.innerHTML='<p class="muted">아직 저장된 회의가 없습니다.</p>';return}el.innerHTML=history.map(m=>`<div class="historyitem" data-id="${m.id}"><b>${esc(m.title)}</b><small>${esc(m.project)} · ${new Date(m.createdAt).toLocaleString('ko-KR')}</small></div>`).join('');el.querySelectorAll('.historyitem').forEach(x=>x.onclick=()=>loadMeeting(x.dataset.id))}
function esc(s){return String(s||'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
function card(x){return `<article class="response ${x.ok?'':'error'}"><h3>${names[x.provider]} <span class="muted">${x.ok?'응답 완료':'오류'}</span></h3><p>${esc(x.content)}</p></article>`}
function showMeeting(m){$('#emptyState').classList.add('hidden');const el=$('#meetingResults');el.classList.remove('hidden');const userNotes=(m.userMessages||[]).map(x=>`<article class="live-user-message"><b>나 · 사용자 발언</b><span class="muted">${x.target==='all'?'전체 AI에게 전달':esc(names[x.target]||x.target)+'에게 전달'}</span><div>${esc(x.text)}</div></article>`).join('');const userReplies=(m.userReplies||[]).map(card).join('');el.innerHTML=`<div class="resulthead"><div><b>${esc(m.title)}</b><div class="muted">${esc(m.project)} · ${new Date(m.createdAt).toLocaleString('ko-KR')}</div></div><span class="tag">회의 완료</span></div><div class="roundlabel">01 / 독립 의견</div>${(m.responses||[]).map(card).join('')}${m.critiques?.length?`<div class="roundlabel">상호 검토</div>${m.critiques.map(card).join('')}`:''}${m.discussionTurns?.length?`<div class="roundlabel">AI 자유 토론</div>${m.discussionTurns.map(card).join('')}`:''}${userNotes?`<div class="roundlabel">사용자 참여 발언</div>${userNotes}`:''}${userReplies?`<div class="roundlabel">사용자 발언에 대한 AI 답변</div>${userReplies}`:''}<div class="conclusion"><h3>✳ 총괄 AI 최종 보고</h3><p>${esc(m.conclusion||'최종 결론이 생성되지 않았습니다.')}</p></div>`}
async function loadMeeting(id){try{const d=await api('/api/meetings');const m=d.meetings.find(x=>x.id===id);if(m){nav('meeting');if(m.stage==='live'||m.stage==='running')await resumeLiveMeeting(m);else showMeeting(m)}}catch(e){toast(e.message)}}

let liveCards = new Map();
let livePhaseNode = null;
function liveShell(meta) {
  const root = $('#meetingResults');
  root.classList.remove('hidden');
  activeMeetingId = null;
  liveMeta = { ...meta, id: null };
  liveEventLog = [];
  liveWasCompleted = false;
  if (liveBus) liveBus.postMessage({ type: 'reset', meta: liveMeta });
  root.innerHTML = `<div class="live-head"><div><b>${esc(meta.title)}</b><div class="muted">${esc(meta.project)} · 실시간 회의 중</div></div><div class="live-head-actions"><button type="button" id="openLiveChat" class="secondary live-popout" disabled title="별도 창으로 실시간 대화를 열기">↗ 채팅창 별도 열기</button><button type="button" id="stopLiveMeeting" class="secondary" disabled>회의 종료</button><span class="live-pill"><i></i> LIVE</span></div></div><div id="livePhase" class="live-phase">AI 참가자 연결 중…</div><div id="liveFeed" class="live-feed" aria-live="polite"></div><form id="liveComposer" class="live-composer"><div class="live-compose-head"><b>회의에 참여하기</b><span id="liveSendHint" class="muted">발언은 다음 AI 응답부터 반영됩니다.</span></div><div class="live-compose-row"><select id="liveTarget" aria-label="발언 대상"><option value="all">전체 AI에게</option>${meta.participants.map(id=>`<option value="${esc(id)}">${esc(names[id]||id)}에게</option>`).join('')}</select><textarea id="liveText" rows="2" maxlength="5000" placeholder="회의 도중 의견이나 질문을 입력하세요…"></textarea><button id="liveSend" class="primary" type="submit" disabled>발언 보내기</button><button id="continueDiscussion" class="secondary" type="button" disabled>AI 토론 이어가기</button></div></form>`;
  $('#liveComposer').addEventListener('submit', sendLiveMessage);
  $('#openLiveChat').addEventListener('click', openDetachedChat);
  $('#stopLiveMeeting').addEventListener('click', stopLiveMeeting);
  $('#continueDiscussion').addEventListener('click', continueLiveDiscussion);
  $('#liveText').addEventListener('input', () => { $('#liveSend').disabled = !activeMeetingId || !$('#liveText').value.trim(); });
  liveCards = new Map();
  livePhaseNode = $('#livePhase');
}
function openDetachedChat() {
  if (!activeMeetingId) { toast('회의 연결이 시작된 뒤 채팅창을 열 수 있습니다.'); return; }
  const popup = window.open('/chat.html', 'aiMeetingDetachedChat', 'popup=yes,width=560,height=860,resizable=yes,scrollbars=yes');
  if (!popup) { toast('팝업이 차단되었습니다. 이 사이트의 팝업을 허용해 주세요.'); return; }
  popup.focus();
}
function liveScroll() { const feed = $('#liveFeed'); if (feed) feed.scrollTop = feed.scrollHeight; }
function livePhase(data) { if (livePhaseNode) livePhaseNode.textContent = data.label || 'AI 토론 진행 중'; }
function liveCardStart(data) {
  const feed = $('#liveFeed'); if (!feed) return;
  const article = document.createElement('article'); article.className = 'live-card'; article.dataset.key = data.key;
  const head = document.createElement('div'); head.className = 'live-card-head';
  const who = document.createElement('b'); who.textContent = names[data.provider] || data.provider;
  const state = document.createElement('span'); state.className = 'live-state'; state.textContent = data.phase === 'independent' ? '독립 의견 작성 중' : (data.phase === 'discussion' ? '자유 토론 중' : '답변 작성 중');
  head.append(who, state);
  const body = document.createElement('div'); body.className = 'live-card-body'; body.textContent = '';
  article.append(head, body); feed.append(article); liveCards.set(data.key, {article, body, state}); liveScroll();
}
function liveCardDelta(data) { const card = liveCards.get(data.key); if (card) { card.body.textContent += data.delta || ''; liveScroll(); } }
function liveCardDone(data) { const card = liveCards.get(data.key); if (!card) return; card.state.textContent = data.ok ? '응답 완료' : '응답 오류'; card.article.classList.toggle('error', !data.ok); if (!data.ok && !card.body.textContent) card.body.textContent = data.error || '응답 실패'; liveScroll(); }
function liveUserMessage(item) {
  const feed = $('#liveFeed'); if (!feed) return;
  const article = document.createElement('article'); article.className = 'live-user-message';
  const head = document.createElement('b'); head.textContent = '나 · 사용자 발언';
  const target = document.createElement('span'); target.className = 'muted'; target.textContent = item.target === 'all' ? '전체 AI에게 전달' : `${names[item.target] || item.target}에게 전달`;
  const body = document.createElement('div'); body.textContent = item.text;
  article.append(head, target, body); feed.append(article); liveScroll();
}
function liveFinalStart(data) {
  const feed = $('#liveFeed'); if (!feed) return;
  const article = document.createElement('article'); article.className = 'live-final';
  const title = document.createElement('b'); title.textContent = data.label || '총괄 AI 최종 정리';
  const state = document.createElement('span'); state.className = 'live-state'; state.textContent = `${names[data.provider] || data.provider} 작성 중`;
  const body = document.createElement('div'); body.className = 'live-card-body';
  article.append(title, state, body); feed.append(article); liveCards.set(data.key, {article, body, state}); liveScroll();
}
function handleLiveEvent(type, data) {
  if (type === 'meeting_started') {
    activeMeetingId = data.id;
    try { localStorage.setItem('aiMeetingRoomActive', data.id); } catch {}
    liveMeta = { ...(liveMeta || {}), ...data };
    const popout = $('#openLiveChat'); if (popout) popout.disabled = false;
    $('#liveSend').disabled = !$('#liveText').value.trim();
    $('#stopLiveMeeting').disabled = false;
    $('#continueDiscussion').disabled = false;
    $('#liveSendHint').textContent = '지금 발언을 보내면 현재 답변 이후 다음 AI 발언부터 반영됩니다.';
  } else if (type === 'phase') { livePhase(data); const b=$('#continueDiscussion'); if(b && data.label?.startsWith('LIVE')) { b.disabled=false; b.textContent='AI 토론 이어가기'; } else if(b) { b.disabled=true; b.textContent='AI 토론 진행 중…'; } }
  else if (type === 'ai_start') liveCardStart(data);
  else if (type === 'ai_delta' || type === 'final_delta') liveCardDelta(data);
  else if (type === 'ai_done' || type === 'final_done') liveCardDone({ ...data, ok: data.ok !== false, error: data.error });
  else if (type === 'final_start') liveFinalStart(data);
  else if (type === 'user_message') liveUserMessage(data);
  else if (type === 'warning') toast(data.message || '회의 중 경고가 발생했습니다.');
  else if (type === 'meeting_complete') {
    const m = data.meeting;
    if (livePhaseNode) livePhaseNode.textContent = '회의 완료 · 전체 발언과 최종 결론이 저장되었습니다.';
    $('#liveSend').disabled = true; $('#liveText').disabled = true; $('#liveTarget').disabled = true; if ($('#continueDiscussion')) $('#continueDiscussion').disabled = true;
    $('#liveSendHint').textContent = '회의가 종료되었습니다.';
    if (m?.conclusion) {
      const finalCards = $('#liveFeed')?.querySelectorAll('.live-final') || [];
      const lastFinal = finalCards[finalCards.length - 1];
      if (lastFinal) {
        const state = lastFinal.querySelector('.live-state');
        if (state) state.textContent = '최종 결론 저장 완료';
      } else {
        const final = document.createElement('article'); final.className = 'live-final';
        const title = document.createElement('b'); title.textContent = '✳ 최종 결론';
        const body = document.createElement('div'); body.className = 'live-card-body'; body.textContent = m.conclusion;
        final.append(title, body); $('#liveFeed').append(final); liveScroll();
      }
    }
    refresh().catch(()=>{});
  } else if (type === 'error') {
    liveWasCompleted = true;
    try { localStorage.removeItem('aiMeetingRoomActive'); } catch {}
    const stopButton=$('#stopLiveMeeting'); if(stopButton) stopButton.disabled=true;
    if (livePhaseNode) livePhaseNode.textContent = '회의 오류';
    if ($('#liveSend')) $('#liveSend').disabled = true;
    if ($('#liveText')) $('#liveText').disabled = true;
    if ($('#liveTarget')) $('#liveTarget').disabled = true;
    if ($('#continueDiscussion')) $('#continueDiscussion').disabled = true;
    $('#liveSendHint').textContent = '회의가 오류로 종료되었습니다.';
    toast(data.error || '실시간 회의 중 오류가 발생했습니다.');
  }
}
async function sendLiveMessage(ev) {
  ev.preventDefault();
  const text = $('#liveText').value.trim();
  if (!text || !activeMeetingId) return;
  const button = $('#liveSend'); button.disabled = true;
  try {
    const d = await api(`/api/meetings/${activeMeetingId}/messages`, { method: 'POST', body: JSON.stringify({ text, target: $('#liveTarget').value }) });
    $('#liveText').value = '';
    $('#liveSendHint').textContent = d.note || '발언이 회의에 전달되었습니다.';
  } catch (e) { toast(e.message); }
  finally { button.disabled = !$('#liveText').value.trim() || !activeMeetingId; }
}

async function resumeLiveMeeting(meeting) {
  liveShell({title:meeting.title,project:meeting.project,participants:meeting.participants||[]});
  activeMeetingId=meeting.id;
  liveMeta={id:meeting.id,title:meeting.title,project:meeting.project,participants:meeting.participants||[]};
  $('#openLiveChat').disabled=false; $('#stopLiveMeeting').disabled=false;
  $('#livePhase').textContent='기존 회의에 다시 연결하는 중…';
  try {
    const response=await fetch(`/api/meetings/${meeting.id}/stream`);
    if(!response.ok) throw Error('기존 회의 스트림에 연결하지 못했습니다.');
    await consumeLiveStream(response);
  } catch(e) { toast(e.message); }
}
async function consumeLiveStream(response) {
  if (!response.body) throw Error('실시간 응답 스트림을 사용할 수 없습니다.');
  const reader=response.body.getReader(); const decoder=new TextDecoder(); let buffer='';
  const parseBlock=block=>{let event='message';const dataLines=[];for(const line of block.split(/\r?\n/)){if(line.startsWith('event:'))event=line.slice(6).trim();else if(line.startsWith('data:'))dataLines.push(line.slice(5).trim())}if(!dataLines.length)return;try{const payload=JSON.parse(dataLines.join('\n'));handleLiveEvent(event,payload);publishLiveEvent(event,payload)}catch(e){console.error('SSE parse error',e)}};
  while(true){const {value,done}=await reader.read();buffer+=decoder.decode(value||new Uint8Array(),{stream:!done});let match;while((match=buffer.match(/\r?\n\r?\n/))){const i=match.index;parseBlock(buffer.slice(0,i));buffer=buffer.slice(i+match[0].length)}if(done)break;}
  if(buffer.trim())parseBlock(buffer);
}
async function continueLiveDiscussion() {
  if (!activeMeetingId || liveWasCompleted) return;
  const button=$('#continueDiscussion'); button.disabled=true; button.textContent='토론 요청 중…';
  try { const d=await api(`/api/meetings/${activeMeetingId}/discussion`,{method:'POST',body:'{}'}); $('#liveSendHint').textContent=d.note||'AI 토론을 이어갑니다.'; }
  catch(e) { toast(e.message); }
  finally { if(liveWasCompleted) button.disabled=true; button.textContent='AI 토론 이어가기'; }
}
async function stopLiveMeeting() {
  if (!activeMeetingId || liveWasCompleted) return;
  const button=$('#stopLiveMeeting'); button.disabled=true; button.textContent='종료 처리 중…';
  try { const d=await api(`/api/meetings/${activeMeetingId}/stop`,{method:'POST',body:'{}'}); $('#liveSendHint').textContent=d.note||'최종 보고서 작성 중입니다.'; }
  catch(e) { button.disabled=false; button.textContent='회의 종료'; toast(e.message); }
}
async function start() {
  const prompt = $('#prompt').value.trim();
  if (!prompt) { toast('회의 안건을 입력해 주세요.'); return; }
  const participants = status.filter(p => p.connected).map(p => p.id);
  if (!participants.length) { toast('먼저 설정에서 AI API 키를 연결해 주세요.'); nav('settings'); return; }
  const btn = $('#startMeeting'); btn.disabled = true; btn.innerHTML = 'AI들이 실시간 토론 중…';
  $('#emptyState').classList.add('hidden'); activeMeetingId = null;
  liveShell({ title: $('#title').value || prompt.slice(0, 48), project: $('#project').value, participants });
  try {
    const response = await fetch('/api/meeting/live', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt, project: $('#project').value, title: $('#title').value, participants }) });
    if (!response.ok) { let d = {}; try { d = await response.json(); } catch {} throw Error(d.error || `회의 시작 실패 (${response.status})`); }
    await consumeLiveStream(response);
    await refresh();
  } catch (e) {
    const feed = $('#liveFeed'); if (feed) { const msg = document.createElement('div'); msg.className = 'response error'; msg.textContent = e.message; feed.append(msg); }
    toast(e.message);
  } finally { btn.disabled = false; btn.innerHTML = '회의 시작 <span>→</span>'; }
}
function nav(v){document.querySelectorAll('.view').forEach(x=>x.classList.add('hidden'));$('#'+v+'View').classList.remove('hidden');document.querySelectorAll('.nav').forEach(x=>x.classList.toggle('active',x.dataset.view===v));$('#pageTitle').textContent={meeting:'AI 회의실',history:'회의 기록',agents:'AI 참가자',settings:'설정'}[v]}
document.querySelectorAll('.nav').forEach(x=>x.onclick=()=>nav(x.dataset.view));document.querySelectorAll('[data-goto]').forEach(x=>x.onclick=()=>nav(x.dataset.goto));$('#settingsQuick').onclick=()=>nav('settings');$('#newMeeting').onclick=()=>{if(activeMeetingId&&!liveWasCompleted){toast('진행 중인 회의를 먼저 종료해 주세요.');return}nav('meeting');$('#prompt').value='';$('#title').value='';$('#meetingResults').classList.add('hidden');$('#emptyState').classList.remove('hidden')};$('#startMeeting').onclick=start;$('#connectProject').onclick=connectProject;$('#disconnectProject').onclick=disconnectProject;
refresh().then(async()=>{let id='';try{id=localStorage.getItem('aiMeetingRoomActive')||''}catch{}if(id){try{const d=await api('/api/meetings');const m=d.meetings.find(x=>x.id===id&&(x.stage==='live'||x.stage==='running'));if(m)await resumeLiveMeeting(m);else localStorage.removeItem('aiMeetingRoomActive')}catch{}}}).catch(e=>toast(e.message));