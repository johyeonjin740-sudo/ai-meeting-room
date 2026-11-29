(() => {
  const $ = (selector) => document.querySelector(selector);
  const names = { openai: 'ChatGPT / OpenAI', groq: 'Groq', gemini: 'Gemini', openrouter: 'OpenRouter (무료 모델)' };
  const clientId = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
  let channel = null, meetingId = null, completed = false, cards = new Map(), synced = false, directConnected = false, directMeetingId = null;
  function toast(message) { const el = $('#toast'); el.textContent = message; el.classList.add('show'); setTimeout(() => el.classList.remove('show'), 3500); }
  function scrollFeed() { const feed = $('#liveFeed'); if (feed) window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' }); }
  function setState(text, kind = '') { const el = $('#liveState'); el.textContent = text; el.className = `state ${kind}`.trim(); }
  function clearFeed() { $('#liveFeed').replaceChildren(); cards.clear(); }
  function addCard(data) {
    const article = document.createElement('article'); article.className = 'live-card'; article.dataset.key = data.key;
    const head = document.createElement('div'); head.className = 'card-head';
    const who = document.createElement('b'); who.textContent = names[data.provider] || data.provider;
    const state = document.createElement('span'); state.className = 'live-state'; state.textContent = data.phase === 'independent' ? '독립 의견 작성 중' : `상호 검토 ${data.round || ''}회차 작성 중`;
    const body = document.createElement('div'); body.className = 'body';
    head.append(who, state); article.append(head, body); $('#liveFeed').append(article); cards.set(data.key, { article, body, state }); scrollFeed();
  }
  function addFinal(data) {
    const article = document.createElement('article'); article.className = 'live-final'; article.dataset.streamedFinal = '1';
    const title = document.createElement('b'); title.textContent = data.label || '총괄 AI 최종 정리';
    const state = document.createElement('span'); state.className = 'live-state'; state.textContent = `${names[data.provider] || data.provider} 작성 중`;
    const body = document.createElement('div'); body.className = 'body';
    article.append(title, state, body); $('#liveFeed').append(article); cards.set(data.key, { article, body, state }); scrollFeed();
  }
  function addUser(item) {
    const article = document.createElement('article'); article.className = 'live-user-message';
    const title = document.createElement('b'); title.textContent = '나 · 사용자 발언';
    const target = document.createElement('span'); target.className = 'live-state'; target.textContent = item.target === 'all' ? '전체 AI에게 전달' : `${names[item.target] || item.target}에게 전달`;
    const body = document.createElement('div'); body.className = 'body'; body.textContent = item.text;
    article.append(title, target, body); $('#liveFeed').append(article); scrollFeed();
  }
  async function connectDirectStream(id) {
    if (!id || completed || directMeetingId === id) return;
    directMeetingId = id;
    try {
      const response = await fetch(`/api/meetings/${id}/stream?tail=1`);
      if (!response.ok || !response.body) throw new Error('별도 창의 실시간 연결 실패');
      directConnected = true;
      const reader = response.body.getReader(); const decoder = new TextDecoder(); let buffer = '';
      const parse = block => {
        let type = 'message'; const lines = [];
        for (const line of block.split(/\r?\n/)) { if (line.startsWith('event:')) type = line.slice(6).trim(); else if (line.startsWith('data:')) lines.push(line.slice(5).trim()); }
        if (!lines.length) return;
        try { renderEvent(type, JSON.parse(lines.join('\n'))); } catch (error) { console.error('별도 창 SSE 오류', error); }
      };
      while (true) {
        const { value, done } = await reader.read();
        buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
        let match;
        while ((match = buffer.match(/\r?\n\r?\n/))) { parse(buffer.slice(0, match.index)); buffer = buffer.slice(match.index + match[0].length); }
        if (done) break;
      }
      if (buffer.trim()) parse(buffer);
      if (!completed) { directConnected = false; directMeetingId = null; }
    } catch (error) {
      directConnected = false;
      directMeetingId = null;
      toast('메인 창과의 동기화를 사용합니다. ' + error.message);
    }
  }
  function renderEvent(type, data) {
    if (!data) return;
    if (type === 'meeting_started') {
      meetingId = data.id; connectDirectStream(meetingId); $('#meetingTitle').textContent = data.title || 'AI 회의'; $('#meetingProject').textContent = `${data.project || ''} · 참가 AI ${data.participants?.length || 0}개`;
      const target = $('#chatTarget'); target.innerHTML = '<option value="all">전체 AI에게</option>';
      (data.participants || []).forEach(id => { const option = document.createElement('option'); option.value = id; option.textContent = `${names[id] || id}에게`; target.append(option); });
      $('#chatText').disabled = false; $('#chatSend').disabled = false; $('#sendHint').textContent = '보낸 발언은 메인 회의창과 모든 참가 AI에 공유됩니다.';
      setState('LIVE · 토론 진행 중', 'live');
    } else if (type === 'phase') $('#livePhase').textContent = data.label || 'AI 토론 진행 중';
    else if (type === 'ai_start') addCard(data);
    else if (type === 'final_start') addFinal(data);
    else if (type === 'ai_delta' || type === 'final_delta') { const item = cards.get(data.key); if (item) { item.body.textContent += data.delta || ''; scrollFeed(); } }
    else if (type === 'ai_done' || type === 'final_done') { const item = cards.get(data.key); if (item) { item.state.textContent = data.ok === false ? '응답 오류' : (type === 'final_done' ? '최종 정리 완료' : '응답 완료'); item.article.classList.toggle('error', data.ok === false); if (data.ok === false && !item.body.textContent) item.body.textContent = data.error || '응답 실패'; } }
    else if (type === 'user_message') addUser(data);
    else if (type === 'warning') toast(data.message || '회의 경고');
    else if (type === 'meeting_complete') {
      completed = true; const meeting = data.meeting || {}; setState('회의 완료', 'done'); $('#livePhase').textContent = '회의가 종료되었습니다. 전체 발언이 저장되었습니다.';
      $('#chatText').disabled = true; $('#chatSend').disabled = true; $('#sendHint').textContent = '회의가 종료되었습니다.';
      if (meeting.conclusion && !document.querySelector('[data-final-conclusion]') && !document.querySelector('[data-streamed-final]')) { const article = document.createElement('article'); article.className = 'live-final'; article.dataset.finalConclusion = '1'; const title = document.createElement('b'); title.textContent = '✳ 최종 결론'; const body = document.createElement('div'); body.className = 'body'; body.textContent = meeting.conclusion; article.append(title, body); $('#liveFeed').append(article); }
    } else if (type === 'error') { completed = true; setState('회의 오류', 'error'); $('#livePhase').textContent = data.error || '회의 처리 중 오류'; $('#chatText').disabled = true; $('#chatSend').disabled = true; $('#sendHint').textContent = '회의가 오류로 종료되었습니다.'; }
  }
  function applySnapshot(message) {
    meetingId = message.meetingId || null; completed = !!message.completed; clearFeed();
    if (!message.meta) { $('#meetingTitle').textContent = '실시간 회의를 기다리는 중'; $('#meetingProject').textContent = '메인 회의창에서 회의를 시작해 주세요.'; setState('연결됨 · 대기', ''); return; }
    $('#meetingTitle').textContent = message.meta.title || 'AI 회의'; $('#meetingProject').textContent = `${message.meta.project || ''} · 참가 AI ${(message.meta.participants || []).length}개`;
    $('#chatTarget').innerHTML = '<option value="all">전체 AI에게</option>';
    (message.meta.participants || []).forEach(id => { const option = document.createElement('option'); option.value = id; option.textContent = `${names[id] || id}에게`; $('#chatTarget').append(option); });
    $('#livePhase').textContent = '이전 발언을 불러오는 중…';
    (message.events || []).forEach(item => renderEvent(item.type, item.data));
    if (completed) { $('#chatText').disabled = true; $('#chatSend').disabled = true; setState('회의 완료', 'done'); }
    else if (meetingId) { $('#chatText').disabled = false; $('#chatSend').disabled = false; setState('LIVE · 토론 진행 중', 'live'); }
    else setState('회의 시작 대기', '');
    synced = true; $('#livePhase').textContent = completed ? '회의가 종료되었습니다.' : (meetingId ? '실시간 발언을 수신하고 있습니다.' : '메인 회의창에서 회의를 시작해 주세요.');
    if (meetingId && !completed) connectDirectStream(meetingId);
  }
  async function sendMessage(event) {
    event.preventDefault(); const text = $('#chatText').value.trim(); if (!text || !meetingId || completed) return;
    $('#chatSend').disabled = true;
    try {
      const response = await fetch(`/api/meetings/${meetingId}/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text, target: $('#chatTarget').value }) });
      const data = await response.json(); if (!response.ok) throw new Error(data.error || '발언 전송 실패');
      $('#chatText').value = ''; $('#sendHint').textContent = data.note || '회의에 전달했습니다.';
    } catch (error) { toast(error.message); }
    finally { $('#chatSend').disabled = completed || !meetingId || !$('#chatText').value.trim(); }
  }
  try {
    channel = new BroadcastChannel('ai-meeting-room-live-v2');
    channel.onmessage = event => {
      const message = event.data || {};
      if (message.type === 'snapshot' && message.clientId === clientId) applySnapshot(message);
      else if (message.type === 'event' && !directConnected) renderEvent(message.eventType, message.data);
      else if (message.type === 'reset') applySnapshot({ meetingId: null, meta: message.meta, events: [], completed: false });
    };
    channel.postMessage({ type: 'request_snapshot', clientId });
  } catch (error) { setState('실시간 창 연결을 지원하지 않는 브라우저', 'error'); toast('이 브라우저는 BroadcastChannel을 지원하지 않습니다.'); }
  $('#reloadSync').addEventListener('click', () => { if (channel) { synced = false; channel.postMessage({ type: 'request_snapshot', clientId }); } });
  $('#chatComposer').addEventListener('submit', sendMessage);
  $('#chatText').addEventListener('input', () => { $('#chatSend').disabled = completed || !meetingId || !$('#chatText').value.trim(); });
})();