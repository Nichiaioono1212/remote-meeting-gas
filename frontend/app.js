/* global LivekitClient */
(() => {
  'use strict';

  const STORAGE_KEY_SETTINGS = 'remote_meeting_settings_v1';
  const STORAGE_KEY_THEME = 'remote_meeting_theme_v1';
  const DEFAULT_GAS_URL = 'https://script.google.com/macros/s/AKfycbyy7AlpasLUDvSPYLlQKB5t6qZAhx72eB177VZNhRYkhIes8HGSANSFHsrUo4qwrY_JUw/exec';

  const state = {
    settings: { gasUrl: '', apiToken: '' },
    empId: '',
    empKey: '',
    authenticated: false,
    user: null,
    personalSites: [],
    masterSites: [],
    masterEmployees: [],
    activeRooms: [],
    showAllRooms: false,
    waitingTimerId: null,

    // 現在の会議情報
    currentRoom: {
      roomId: '',
      title: '',
      meetingType: '全社会議',
      siteName: '',
      siteId: '',
      isHost: false,
    },
    joinMode: 'normal', // normal | audio | viewer
    landscapeMode: false,
    facingMode: 'user',
    prejoinStream: null,
    prejoinMicOn: true,
    prejoinCamOn: true,
    micMeterTimer: null,

    // LiveKit
    lkRoom: null,
    micEnabled: true,
    camEnabled: true,
    screenEnabled: false,
    handRaised: false,
    remoteHands: new Map(), // identity -> boolean
    pinnedTileKey: '', // participantIdentity_source
    layoutMode: 'gallery', // gallery | focus
    callTimerId: null,
    callStartAt: 0,
    heartbeatTimerId: null,

    // チャット・文字起こし・録画
    chatLogs: [],
    speechRec: null,
    speechActive: false,
    recorder: null,
    recChunks: [],
    recAudioCtx: null,
    recDisplayStream: null,
  };

  const $ = (id) => document.getElementById(id);
  const el = {};

  function cacheElements() {
    [
      'lobby-view', 'prejoin-view', 'call-view',
      'auth-user-badge', 'btn-open-history', 'btn-toggle-theme', 'theme-icon', 'theme-label', 'btn-open-settings',
      'waiting-rooms-list', 'waiting-rooms-empty', 'btn-toggle-room-scope', 'btn-refresh-rooms',
      'input-meeting-title', 'select-meeting-type', 'select-site', 'host-name-group', 'input-host-name',
      'select-visibility', 'target-members-box', 'target-members-list', 'btn-clear-members',
      'chk-send-email', 'btn-create-meeting',
      'btn-prejoin-back', 'prejoin-room-badge', 'prejoin-video', 'prejoin-video-off', 'prejoin-avatar',
      'btn-prejoin-mic', 'btn-prejoin-cam', 'btn-prejoin-flip', 'prejoin-mic-level',
      'prejoin-title', 'prejoin-meta', 'input-prejoin-name', 'chk-landscape-mode', 'btn-enter-room',
      'call-title-label', 'call-timer', 'call-participant-count', 'rec-indicator',
      'btn-layout-toggle', 'btn-copy-invite', 'btn-host-mute-all',
      'video-stage', 'pinned-stage', 'participants-grid', 'reaction-layer',
      'side-panel', 'btn-close-side', 'chat-messages', 'chat-form', 'chat-input', 'people-list',
      'btn-toggle-speech', 'btn-ai-summarize', 'minutes-transcript', 'minutes-summary', 'btn-save-minutes-notion',
      'reaction-picker', 'more-menu',
      'ctrl-mic', 'ctrl-cam', 'ctrl-screen', 'ctrl-hand', 'ctrl-react', 'ctrl-rec', 'ctrl-capture',
      'ctrl-chat', 'ctrl-minutes', 'ctrl-more', 'ctrl-leave',
      'btn-more-flip-cam', 'btn-more-landscape', 'btn-more-people', 'btn-more-fullscreen',
      'modal-settings', 'setting-gas-url', 'setting-api-token', 'btn-test-connection', 'test-connection-result', 'btn-save-settings',
      'modal-history', 'history-list',
      'modal-leave', 'btn-leave-only', 'btn-end-for-all',
      'toast-container',
    ].forEach((id) => { el[id] = $(id); });
  }

  function showToast(msg, type = 'info') {
    const t = document.createElement('div');
    t.className = 'toast ' + (type === 'ok' ? 'ok' : type === 'err' ? 'err' : '');
    t.textContent = msg;
    el['toast-container'].appendChild(t);
    setTimeout(() => t.remove(), 4200);
  }

  function switchView(name) {
    ['lobby-view', 'prejoin-view', 'call-view'].forEach((v) => {
      el[v].classList.toggle('active', v === name);
    });
  }

  function loadSettings() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY_SETTINGS) || '{}');
      state.settings.gasUrl = saved.gasUrl || DEFAULT_GAS_URL;
      state.settings.apiToken = saved.apiToken || '';
    } catch (_) {
      state.settings.gasUrl = DEFAULT_GAS_URL;
    }

    const params = new URLSearchParams(window.location.search);
    if (params.get('gas')) state.settings.gasUrl = params.get('gas').trim();
    if (params.get('emp')) state.empId = params.get('emp').trim();
    if (params.get('key')) state.empKey = params.get('key').trim();

    const savedTheme = localStorage.getItem(STORAGE_KEY_THEME) || 'dark';
    applyTheme(savedTheme);
  }

  function applyTheme(theme) {
    const isLight = theme === 'light';
    document.body.classList.toggle('theme-light', isLight);
    document.body.classList.toggle('theme-dark', !isLight);
    el['theme-icon'].textContent = isLight ? '🌙' : '☀️';
    el['theme-label'].textContent = isLight ? 'ダーク' : 'ライト';
    localStorage.setItem(STORAGE_KEY_THEME, isLight ? 'light' : 'dark');
  }

  async function callGasApi(action, payload = {}) {
    const url = (state.settings.gasUrl || '').trim();
    if (!url) throw new Error('設定画面（⚙️）で GAS Webアプリ URL を設定してください。');
    const body = {
      action,
      apiToken: state.settings.apiToken || '',
      empId: state.empId || '',
      empKey: state.empKey || '',
      ...payload,
    };
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch (_) { throw new Error('GAS応答の解析に失敗しました: ' + text.slice(0, 120)); }
    if (json.status !== 'ok') throw new Error(json.message || 'GASエラー');
    return json;
  }

  function generateRoomId() {
    const rand = Math.random().toString(36).slice(2, 7).toUpperCase();
    const ts = Date.now().toString(36).slice(-4).toUpperCase();
    return 'MTG-' + ts + rand;
  }

  /* =========================================================
     初期化 & ロビー
  ========================================================= */
  async function initApp() {
    cacheElements();
    loadSettings();
    bindEvents();

    const params = new URLSearchParams(window.location.search);
    const roomParam = (params.get('room') || '').trim();

    if (state.settings.gasUrl) {
      await loadInitialData();
      if (roomParam) {
        const matched = state.activeRooms.find((r) => r.roomId === roomParam);
        openPrejoin({
          roomId: roomParam,
          title: matched ? matched.title : '招待されたWeb会議',
          meetingType: matched ? matched.meetingType : '全社会議',
          siteName: matched ? matched.siteName : '',
          siteId: matched ? matched.siteId : '',
          isHost: false,
        });
      } else {
        startWaitingRoomsPolling();
      }
    } else {
      showToast('⚙️ 設定から GAS Webアプリ URL を入力してください', 'info');
    }
  }

  async function loadInitialData() {
    try {
      if (state.empId && state.empKey) {
        const ctx = await callGasApi('getPersonalContext');
        if (ctx.authenticated && ctx.user) {
          state.authenticated = true;
          state.user = ctx.user;
          state.personalSites = ctx.personalSites || [];
          el['auth-user-badge'].textContent = '👤 ' + ctx.user.name;
          el['auth-user-badge'].classList.remove('hidden');
          el['input-host-name'].value = ctx.user.name;
          el['input-prejoin-name'].value = ctx.user.name;
          el['host-name-group'].classList.add('hidden');
        }
      }
    } catch (e) {
      showToast('認証確認エラー: ' + e.message, 'err');
    }

    try {
      const master = await callGasApi('getMasterOptions');
      state.masterSites = master.sites || [];
      state.masterEmployees = master.employees || [];
      renderSiteSelect();
      renderMembersPicker();
    } catch (e) {
      console.warn('マスタ取得失敗:', e);
    }

    await refreshWaitingRooms();
  }

  function renderSiteSelect() {
    const sel = el['select-site'];
    sel.innerHTML = '<option value="">-- 現場指定なし（全社・社内会議） --</option>';
    const personalIds = new Set((state.personalSites || []).map((s) => s.id));
    const sorted = [...state.masterSites].sort((a, b) => {
      const am = personalIds.has(a.id);
      const bm = personalIds.has(b.id);
      if (am !== bm) return am ? -1 : 1;
      if (a.isMain !== b.isMain) return a.isMain ? -1 : 1;
      return a.name.localeCompare(b.name, 'ja');
    });
    sorted.forEach((s) => {
      const opt = document.createElement('option');
      opt.value = s.id;
      const prefix = personalIds.has(s.id) ? '★担当 ' : '';
      opt.textContent = prefix + s.name + (s.shortName && s.shortName !== s.name ? '（' + s.shortName + '）' : '');
      opt.dataset.siteName = s.name;
      sel.appendChild(opt);
    });
  }

  function renderMembersPicker() {
    const box = el['target-members-list'];
    box.innerHTML = '';
    const myId = state.user ? state.user.pageId : '';
    state.masterEmployees
      .filter((emp) => emp.id !== myId)
      .forEach((emp) => {
        const lbl = document.createElement('label');
        lbl.className = 'member-chk-item';
        const chk = document.createElement('input');
        chk.type = 'checkbox';
        chk.value = emp.id;
        const txt = document.createElement('span');
        txt.textContent = emp.name + (emp.dept ? '（' + emp.dept + '）' : '');
        lbl.appendChild(chk);
        lbl.appendChild(txt);
        box.appendChild(lbl);
      });
  }

  async function refreshWaitingRooms() {
    if (!state.settings.gasUrl) return;
    try {
      const res = await callGasApi('getActiveRooms');
      state.activeRooms = res.rooms || [];
      renderWaitingRooms();
    } catch (_) {}
  }

  function renderWaitingRooms() {
    const listEl = el['waiting-rooms-list'];
    listEl.innerHTML = '';
    const myId = state.user ? state.user.pageId : '';
    const mySiteIds = new Set((state.personalSites || []).map((s) => s.id));

    const filtered = state.activeRooms.filter((r) => {
      if (state.showAllRooms || !state.authenticated) return true;
      if (r.visibility === 'all') return true;
      if (r.hostUserId && r.hostUserId === myId) return true;
      if (r.visibility === 'site' && r.siteId && mySiteIds.has(r.siteId)) return true;
      if (r.visibility === 'person' && Array.isArray(r.targetUserIds) && r.targetUserIds.includes(myId)) return true;
      return false;
    });

    el['waiting-rooms-empty'].classList.toggle('hidden', filtered.length > 0);
    filtered.forEach((r) => {
      const item = document.createElement('div');
      item.className = 'waiting-item';
      const left = document.createElement('div');
      const title = document.createElement('strong');
      title.textContent = r.title || 'Web会議';
      const meta = document.createElement('div');
      meta.className = 'waiting-item-meta';
      meta.textContent = `${r.meetingType} / 主催: ${r.hostName}${r.siteName ? ' / ' + r.siteName : ''}（参加目安: ${r.participantCount || 1}名）`;
      left.appendChild(title);
      left.appendChild(meta);

      const btn = document.createElement('button');
      btn.className = 'btn-primary-sm';
      btn.textContent = '参加する →';
      btn.addEventListener('click', () => {
        openPrejoin({
          roomId: r.roomId,
          title: r.title,
          meetingType: r.meetingType,
          siteName: r.siteName,
          siteId: r.siteId,
          isHost: Boolean(myId && r.hostUserId === myId),
        });
      });

      item.appendChild(left);
      item.appendChild(btn);
      listEl.appendChild(item);
    });
  }

  function startWaitingRoomsPolling() {
    if (state.waitingTimerId) clearInterval(state.waitingTimerId);
    state.waitingTimerId = setInterval(() => {
      if (el['lobby-view'].classList.contains('active')) refreshWaitingRooms();
    }, 8000);
  }

  /* =========================================================
     会議作成 → プレビュー控室（Meet風）
  ========================================================= */
  async function handleCreateMeeting() {
    const title = el['input-meeting-title'].value.trim() || '全体ミーティング';
    const meetingType = el['select-meeting-type'].value;
    const siteOpt = el['select-site'].selectedOptions[0];
    const siteId = el['select-site'].value;
    const siteName = siteId && siteOpt ? (siteOpt.dataset.siteName || '') : '';
    const hostName = (state.user && state.user.name) || el['input-host-name'].value.trim() || '主催者';
    const visibility = el['select-visibility'].value;
    const sendEmail = el['chk-send-email'].checked;

    const targetUserIds = [];
    if (visibility === 'person') {
      el['target-members-list'].querySelectorAll('input[type="checkbox"]:checked').forEach((c) => {
        targetUserIds.push(c.value);
      });
      if (targetUserIds.length === 0) {
        showToast('招待するメンバーを1名以上選択してください', 'err');
        return;
      }
    }

    const roomId = generateRoomId();
    el['btn-create-meeting'].disabled = true;
    el['btn-create-meeting'].textContent = '⏳ 会議室を準備中...';
    try {
      const res = await callGasApi('registerRoom', {
        roomId, title, meetingType, siteId, siteName, hostName, visibility, targetUserIds, sendEmail,
      });
      if (sendEmail && res.mail && res.mail.sentCount > 0) {
        showToast(`✉️ ${res.mail.sentCount}名へ招待メールを送信しました`, 'ok');
      }
      openPrejoin({ roomId, title, meetingType, siteName, siteId, isHost: true });
    } catch (e) {
      showToast('会議作成エラー: ' + e.message, 'err');
    } finally {
      el['btn-create-meeting'].disabled = false;
      el['btn-create-meeting'].textContent = '🎬 会議を作成して控室へ進む';
    }
  }

  async function openPrejoin(roomInfo) {
    state.currentRoom = roomInfo;
    el['prejoin-room-badge'].textContent = 'ID: ' + roomInfo.roomId;
    el['prejoin-title'].textContent = roomInfo.title || 'Web会議';
    el['prejoin-meta'].textContent = `${roomInfo.meetingType}${roomInfo.siteName ? ' ｜ ' + roomInfo.siteName : ''}`;
    const name = (state.user && state.user.name) || el['input-prejoin-name'].value.trim() || '';
    el['input-prejoin-name'].value = name;
    el['prejoin-avatar'].textContent = name ? name.slice(0, 1) : '👤';

    switchView('prejoin-view');
    await startPrejoinPreview();
  }

  async function startPrejoinPreview() {
    stopPrejoinPreview();
    if (state.joinMode === 'viewer') {
      el['prejoin-video-off'].classList.remove('hidden');
      return;
    }
    try {
      const wantVideo = state.joinMode === 'normal' && state.prejoinCamOn;
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: wantVideo ? { facingMode: state.facingMode, width: { ideal: 1280 }, height: { ideal: 720 } } : false,
      });
      state.prejoinStream = stream;
      el['prejoin-video'].srcObject = wantVideo ? stream : null;
      el['prejoin-video-off'].classList.toggle('hidden', wantVideo);
      startMicLevelMeter(stream);
    } catch (e) {
      el['prejoin-video-off'].classList.remove('hidden');
      showToast('カメラ/マイク取得不可（視聴のみ参加は可能です）', 'err');
    }
  }

  function stopPrejoinPreview() {
    if (state.micMeterTimer) { cancelAnimationFrame(state.micMeterTimer); state.micMeterTimer = null; }
    if (state.prejoinStream) {
      state.prejoinStream.getTracks().forEach((t) => t.stop());
      state.prejoinStream = null;
    }
    el['prejoin-video'].srcObject = null;
    el['prejoin-mic-level'].style.width = '0%';
  }

  function startMicLevelMeter(stream) {
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      src.connect(analyser);
      const data = new Uint8Array(analyser.frequencyBinCount);
      const tick = () => {
        if (!state.prejoinStream) { ctx.close(); return; }
        analyser.getByteFrequencyData(data);
        const avg = data.reduce((a, b) => a + b, 0) / data.length;
        el['prejoin-mic-level'].style.width = Math.min(100, Math.round(avg * 2.2)) + '%';
        state.micMeterTimer = requestAnimationFrame(tick);
      };
      tick();
    } catch (_) {}
  }

  /* =========================================================
     LiveKit SFU 接続 ＆ 会議画面
  ========================================================= */
  async function enterMeetingRoom() {
    const userName = el['input-prejoin-name'].value.trim() || (state.user && state.user.name) || 'ゲスト';
    state.landscapeMode = el['chk-landscape-mode'].checked;
    stopPrejoinPreview();

    el['btn-enter-room'].disabled = true;
    el['btn-enter-room'].textContent = '⏳ 接続中...';

    try {
      if (typeof LivekitClient === 'undefined') {
        throw new Error('LiveKit SDKの読み込みに失敗しました。通信環境を確認してください。');
      }

      const tokenRes = await callGasApi('getLiveKitToken', {
        roomId: state.currentRoom.roomId,
        userName,
        joinMode: state.joinMode,
        isHost: state.currentRoom.isHost,
      });

      const room = new LivekitClient.Room({
        adaptiveStream: true,
        dynacast: true,
      });
      state.lkRoom = room;
      bindLiveKitEvents(room);

      await room.connect(tokenRes.livekitUrl, tokenRes.token);

      state.micEnabled = state.joinMode !== 'viewer' && state.prejoinMicOn;
      state.camEnabled = state.joinMode === 'normal' && state.prejoinCamOn;
      state.screenEnabled = false;
      state.handRaised = false;
      state.remoteHands.clear();
      state.chatLogs = [];
      el['chat-messages'].innerHTML = '';

      if (state.joinMode !== 'viewer') {
        if (state.micEnabled) await room.localParticipant.setMicrophoneEnabled(true);
        if (state.camEnabled) await publishLocalCamera();
      }

      switchView('call-view');
      el['call-title-label'].textContent = state.currentRoom.title;
      el['btn-host-mute-all'].classList.toggle('hidden', !state.currentRoom.isHost);
      el['btn-end-for-all'].classList.toggle('hidden', !state.currentRoom.isHost);

      startCallTimer();
      startRoomHeartbeat();
      syncControlButtons();
      renderAllParticipants();
      showToast('会議に参加しました', 'ok');
    } catch (e) {
      showToast('入室エラー: ' + e.message, 'err');
      await leaveMeetingCleanup(false);
    } finally {
      el['btn-enter-room'].disabled = false;
      el['btn-enter-room'].textContent = '🚀 会議に参加する';
    }
  }

  async function publishLocalCamera() {
    const room = state.lkRoom;
    if (!room) return;
    await room.localParticipant.setCameraEnabled(true, {
      facingMode: state.facingMode,
      resolution: LivekitClient.VideoPresets.h720.resolution,
    });
  }

  function bindLiveKitEvents(room) {
    const { RoomEvent, Track } = LivekitClient;

    room.on(RoomEvent.ParticipantConnected, () => renderAllParticipants());
    room.on(RoomEvent.ParticipantDisconnected, (p) => {
      state.remoteHands.delete(p.identity);
      renderAllParticipants();
    });
    room.on(RoomEvent.TrackSubscribed, (track, pub, participant) => {
      if (track.kind === Track.Kind.Audio) {
        const audioEl = track.attach();
        audioEl.dataset.participant = participant.identity;
        document.body.appendChild(audioEl);
      }
      if (track.source === Track.Source.ScreenShare) {
        state.pinnedTileKey = participant.identity + '_screen';
        setLayoutMode('focus');
      }
      renderAllParticipants();
    });
    room.on(RoomEvent.TrackUnsubscribed, (track, pub, participant) => {
      track.detach().forEach((n) => n.remove());
      if (track.source === Track.Source.ScreenShare && state.pinnedTileKey === participant.identity + '_screen') {
        state.pinnedTileKey = '';
        setLayoutMode('gallery');
      }
      renderAllParticipants();
    });
    room.on(RoomEvent.LocalTrackPublished, (pub) => {
      if (pub.source === Track.Source.ScreenShare) {
        state.pinnedTileKey = room.localParticipant.identity + '_screen';
        setLayoutMode('focus');
      }
      renderAllParticipants();
    });
    room.on(RoomEvent.LocalTrackUnpublished, (pub) => {
      if (pub.source === Track.Source.ScreenShare) {
        state.screenEnabled = false;
        if (state.pinnedTileKey === room.localParticipant.identity + '_screen') {
          state.pinnedTileKey = '';
          setLayoutMode('gallery');
        }
        syncControlButtons();
      }
      renderAllParticipants();
    });
    room.on(RoomEvent.TrackMuted, () => renderAllParticipants());
    room.on(RoomEvent.TrackUnmuted, () => renderAllParticipants());

    room.on(RoomEvent.ActiveSpeakersChanged, (speakers) => {
      const speakingIds = new Set(speakers.map((s) => s.identity));
      document.querySelectorAll('.participant-tile').forEach((tile) => {
        tile.classList.toggle('speaking', speakingIds.has(tile.dataset.identity));
      });
    });

    room.on(RoomEvent.DataReceived, (payloadBytes, participant) => {
      try {
        const msg = JSON.parse(new TextDecoder().decode(payloadBytes));
        handleDataMessage(msg, participant);
      } catch (_) {}
    });

    room.on(RoomEvent.Disconnected, () => {
      showToast('会議から切断されました', 'info');
    });
  }

  function sendDataMessage(obj) {
    if (!state.lkRoom) return;
    const bytes = new TextEncoder().encode(JSON.stringify(obj));
    state.lkRoom.localParticipant.publishData(bytes, { reliable: true });
  }

  function handleDataMessage(msg, sender) {
    const senderName = (sender && (sender.name || sender.identity)) || msg.name || '参加者';
    if (msg.type === 'chat') {
      appendChatMessage(senderName, msg.text, msg.time);
    } else if (msg.type === 'hand') {
      if (sender) state.remoteHands.set(sender.identity, Boolean(msg.raised));
      renderAllParticipants();
      if (msg.raised) showToast(`✋ ${senderName} さんが挙手しました`);
    } else if (msg.type === 'reaction') {
      spawnFloatingReaction(msg.emoji, senderName);
    } else if (msg.type === 'muteAll' && !state.currentRoom.isHost) {
      if (state.micEnabled && state.lkRoom) {
        state.lkRoom.localParticipant.setMicrophoneEnabled(false);
        state.micEnabled = false;
        syncControlButtons();
        showToast('主催者によりマイクがミュートされました');
      }
    }
  }

  function renderAllParticipants() {
    const room = state.lkRoom;
    if (!room) return;

    const allParticipants = [room.localParticipant, ...Array.from(room.remoteParticipants.values())];
    el['call-participant-count'].textContent = '👥 ' + allParticipants.length + '名';

    const grid = el['participants-grid'];
    const pinnedStage = el['pinned-stage'];
    grid.innerHTML = '';
    pinnedStage.innerHTML = '';

    const tiles = [];
    allParticipants.forEach((p) => {
      const isLocal = p === room.localParticipant;
      const camPub = p.getTrackPublication(LivekitClient.Track.Source.Camera);
      const micPub = p.getTrackPublication(LivekitClient.Track.Source.Microphone);
      const screenPub = p.getTrackPublication(LivekitClient.Track.Source.ScreenShare);

      tiles.push(createTileElement(p, camPub, micPub, false, isLocal));
      if (screenPub && screenPub.track) {
        tiles.push(createTileElement(p, screenPub, micPub, true, isLocal));
      }
    });

    if (state.layoutMode === 'focus') {
      let pinnedEl = tiles.find((t) => t.dataset.tileKey === state.pinnedTileKey) || tiles[0];
      pinnedStage.classList.remove('hidden');
      if (pinnedEl) pinnedStage.appendChild(pinnedEl);
      tiles.filter((t) => t !== pinnedEl).forEach((t) => grid.appendChild(t));
    } else {
      pinnedStage.classList.add('hidden');
      tiles.forEach((t) => grid.appendChild(t));
    }

    renderPeopleList(allParticipants);
  }

  function createTileElement(participant, videoPub, micPub, isScreen, isLocal) {
    const tileKey = participant.identity + (isScreen ? '_screen' : '_cam');
    const tile = document.createElement('div');
    tile.className = 'participant-tile' + (isScreen ? ' screen-tile' : '');
    tile.dataset.identity = participant.identity;
    tile.dataset.tileKey = tileKey;

    const hasVideo = Boolean(videoPub && videoPub.track && !videoPub.isMuted);
    if (hasVideo) {
      const v = videoPub.track.attach();
      v.autoplay = true;
      v.playsInline = true;
      if (isLocal) v.muted = true;
      tile.appendChild(v);
    } else {
      const av = document.createElement('div');
      av.className = 'tile-avatar';
      const circle = document.createElement('div');
      circle.className = 'avatar-circle';
      circle.textContent = (participant.name || '参').slice(0, 1);
      const sub = document.createElement('span');
      sub.textContent = participant.name || participant.identity;
      av.appendChild(circle);
      av.appendChild(sub);
      tile.appendChild(av);
    }

    const raised = isLocal ? state.handRaised : Boolean(state.remoteHands.get(participant.identity));
    if (raised && !isScreen) {
      const hb = document.createElement('div');
      hb.className = 'hand-badge';
      hb.textContent = '✋ 挙手中';
      tile.appendChild(hb);
    }

    const lbl = document.createElement('div');
    lbl.className = 'tile-label';
    const micMuted = !micPub || micPub.isMuted;
    lbl.textContent = (isScreen ? '🖥️ ' : (micMuted ? '🔇 ' : '🎙️ ')) + (participant.name || '参加者') + (isLocal ? '（自分）' : '') + (isScreen ? ' の画面' : '');
    tile.appendChild(lbl);

    const actions = document.createElement('div');
    actions.className = 'tile-actions';
    const pinBtn = document.createElement('button');
    pinBtn.className = 'tile-pin-btn';
    pinBtn.textContent = (state.layoutMode === 'focus' && state.pinnedTileKey === tileKey) ? '📌 解除' : '📌 拡大';
    pinBtn.addEventListener('click', () => {
      if (state.layoutMode === 'focus' && state.pinnedTileKey === tileKey) {
        state.pinnedTileKey = '';
        setLayoutMode('gallery');
      } else {
        state.pinnedTileKey = tileKey;
        setLayoutMode('focus');
      }
      renderAllParticipants();
    });
    actions.appendChild(pinBtn);
    tile.appendChild(actions);

    return tile;
  }

  function setLayoutMode(mode) {
    state.layoutMode = mode;
    el['video-stage'].classList.toggle('layout-focus', mode === 'focus');
    el['video-stage'].classList.toggle('layout-gallery', mode === 'gallery');
    el['btn-layout-toggle'].textContent = mode === 'focus' ? '⊞ ギャラリーへ' : '🖥️ フォーカス中';
  }

  function renderPeopleList(allParticipants) {
    const list = el['people-list'];
    list.innerHTML = '';
    allParticipants.forEach((p) => {
      const row = document.createElement('div');
      row.className = 'person-row';
      const micPub = p.getTrackPublication(LivekitClient.Track.Source.Microphone);
      const muted = !micPub || micPub.isMuted;
      row.innerHTML = `<span>${p.name || p.identity}${p === state.lkRoom.localParticipant ? '（自分）' : ''}</span><span>${muted ? '🔇' : '🎙️'}</span>`;
      list.appendChild(row);
    });
  }

  /* =========================================================
     チャット・挙手・リアクション・画面共有
  ========================================================= */
  function appendChatMessage(sender, text, timeStr) {
    const time = timeStr || new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
    state.chatLogs.push(`[${time}] ${sender}: ${text}`);
    const div = document.createElement('div');
    div.className = 'chat-msg';
    const head = document.createElement('div');
    head.className = 'chat-msg-head';
    head.innerHTML = `<strong></strong><span></span>`;
    head.querySelector('strong').textContent = sender;
    head.querySelector('span').textContent = time;
    const body = document.createElement('div');
    body.textContent = text;
    div.appendChild(head);
    div.appendChild(body);
    el['chat-messages'].appendChild(div);
    el['chat-messages'].scrollTop = el['chat-messages'].scrollHeight;
  }

  function spawnFloatingReaction(emoji, name) {
    const item = document.createElement('div');
    item.className = 'floating-reaction';
    item.style.left = (15 + Math.random() * 70) + '%';
    const eSpan = document.createElement('div');
    eSpan.textContent = emoji;
    const nSpan = document.createElement('span');
    nSpan.textContent = name;
    item.appendChild(eSpan);
    item.appendChild(nSpan);
    el['reaction-layer'].appendChild(item);
    setTimeout(() => item.remove(), 2500);
  }

  function openSideTab(tabName) {
    el['side-panel'].classList.remove('hidden');
    document.querySelectorAll('.side-tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tabName));
    document.querySelectorAll('.side-content').forEach((c) => c.classList.toggle('active', c.id === 'tab-' + tabName));
  }

  /* =========================================================
     ブラウザ録画（全員音声ミックス＋画面録画 → PC保存 / クリップ保存）
  ========================================================= */
  async function toggleRecording() {
    if (state.recorder && state.recorder.state === 'recording') {
      state.recorder.stop();
      return;
    }
    try {
      const displayStream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: 15 },
        audio: false,
        preferCurrentTab: true,
      });
      state.recDisplayStream = displayStream;

      const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      state.recAudioCtx = audioCtx;
      const dest = audioCtx.createMediaStreamDestination();

      // リモート音声トラック＋自分のマイク音声をミックス
      if (state.lkRoom) {
        const allP = [state.lkRoom.localParticipant, ...Array.from(state.lkRoom.remoteParticipants.values())];
        allP.forEach((p) => {
          const micPub = p.getTrackPublication(LivekitClient.Track.Source.Microphone);
          if (micPub && micPub.track && micPub.track.mediaStreamTrack) {
            const ms = new MediaStream([micPub.track.mediaStreamTrack]);
            const src = audioCtx.createMediaStreamSource(ms);
            src.connect(dest);
          }
        });
      }

      const combined = new MediaStream([
        ...displayStream.getVideoTracks(),
        ...dest.stream.getAudioTracks(),
      ]);

      const mimeType = MediaRecorder.isTypeSupported('video/webm;codecs=vp9,opus')
        ? 'video/webm;codecs=vp9,opus'
        : 'video/webm';
      const recorder = new MediaRecorder(combined, { mimeType });
      state.recChunks = [];
      recorder.ondataavailable = (e) => { if (e.data && e.data.size > 0) state.recChunks.push(e.data); };
      recorder.onstop = () => finishRecording();

      displayStream.getVideoTracks()[0].addEventListener('ended', () => {
        if (recorder.state === 'recording') recorder.stop();
      });

      state.recorder = recorder;
      recorder.start(1000);
      el['rec-indicator'].classList.remove('hidden');
      el['ctrl-rec'].classList.add('recording');
      showToast('⏺️ 会議の録画を開始しました（全員の音声を含みます）', 'ok');
    } catch (e) {
      showToast('録画を開始できませんでした: ' + e.message, 'err');
    }
  }

  async function finishRecording() {
    el['rec-indicator'].classList.add('hidden');
    el['ctrl-rec'].classList.remove('recording');
    if (state.recDisplayStream) { state.recDisplayStream.getTracks().forEach((t) => t.stop()); state.recDisplayStream = null; }
    if (state.recAudioCtx) { try { state.recAudioCtx.close(); } catch (_) {} state.recAudioCtx = null; }

    const blob = new Blob(state.recChunks, { type: 'video/webm' });
    state.recChunks = [];
    if (blob.size === 0) return;

    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const ts = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    a.download = `会議録画_${ts}.webm`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    showToast('💾 録画ファイルをPCへ保存しました', 'ok');

    // 20MB以下ならGoogle Drive＆Notionへも自動保存
    if (blob.size <= 20 * 1024 * 1024 && state.settings.gasUrl) {
      try {
        showToast('☁️ 録画クリップをDrive・Notionへ保存中...', 'info');
        const b64 = await blobToDataUrl(blob);
        const participants = getParticipantNames();
        await callGasApi('saveMeetingMedia', {
          mediaType: 'clip',
          mediaBase64: b64,
          title: state.currentRoom.title,
          meetingType: state.currentRoom.meetingType,
          siteName: state.currentRoom.siteName,
          roomId: state.currentRoom.roomId,
          participants,
        });
        showToast('☁️ 録画クリップをNotion「会議・議事録DB」へ保存しました', 'ok');
      } catch (e) {
        console.warn('クリップ自動アップロード失敗:', e);
      }
    }
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = reject;
      r.readAsDataURL(blob);
    });
  }

  /* =========================================================
     画面キャプチャ保存（Notion直接アップロード）
  ========================================================= */
  async function captureAndSave() {
    const targetVideo = document.querySelector('#pinned-stage video') || document.querySelector('#participants-grid video');
    if (!targetVideo || !targetVideo.videoWidth) {
      showToast('キャプチャ可能な映像が表示されていません', 'err');
      return;
    }
    const canvas = document.createElement('canvas');
    canvas.width = targetVideo.videoWidth;
    canvas.height = targetVideo.videoHeight;
    canvas.getContext('2d').drawImage(targetVideo, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.88);
    const comment = window.prompt('キャプチャ画像のメモを入力（任意）:', '') || '';

    try {
      showToast('☁️ キャプチャをNotionへ保存中...', 'info');
      const res = await callGasApi('saveMeetingMedia', {
        mediaType: 'capture',
        mediaBase64: dataUrl,
        title: state.currentRoom.title,
        meetingType: state.currentRoom.meetingType,
        siteName: state.currentRoom.siteName,
        roomId: state.currentRoom.roomId,
        participants: getParticipantNames(),
        comment,
      });
      showToast('📸 Notion「会議・議事録DB」へ保存しました', 'ok');
      if (res.notionPageUrl) console.log('Saved Notion:', res.notionPageUrl);
    } catch (e) {
      showToast('保存エラー: ' + e.message, 'err');
    }
  }

  /* =========================================================
     音声文字起こし ＆ Gemini AI議事録
  ========================================================= */
  function toggleSpeechRecognition() {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) {
      showToast('お使いのブラウザは音声文字起こしに対応していません（Chrome推奨）', 'err');
      return;
    }
    if (state.speechActive && state.speechRec) {
      state.speechActive = false;
      state.speechRec.stop();
      el['btn-toggle-speech'].textContent = '🎙️ 文字起こし開始';
      return;
    }
    const rec = new SpeechRec();
    rec.lang = 'ja-JP';
    rec.continuous = true;
    rec.interimResults = false;
    rec.onresult = (event) => {
      for (let i = event.resultIndex; i < event.results.length; i++) {
        if (event.results[i].isFinal) {
          const text = event.results[i][0].transcript.trim();
          if (text) {
            const time = new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
            const myName = (state.lkRoom && state.lkRoom.localParticipant.name) || '発言';
            el['minutes-transcript'].value += `[${time}] ${myName}: ${text}\n`;
          }
        }
      }
    };
    rec.onend = () => {
      if (state.speechActive) {
        try { rec.start(); } catch (_) {}
      }
    };
    state.speechRec = rec;
    state.speechActive = true;
    rec.start();
    el['btn-toggle-speech'].textContent = '⏹️ 文字起こし停止';
    showToast('🎙️ 音声文字起こしを開始しました', 'ok');
  }

  async function generateAiMinutes() {
    const transcript = el['minutes-transcript'].value.trim();
    const chatLogs = state.chatLogs.join('\n');
    if (!transcript && !chatLogs) {
      showToast('文字起こしまたはチャットログが空です', 'err');
      return;
    }
    el['btn-ai-summarize'].disabled = true;
    el['btn-ai-summarize'].textContent = '⏳ 生成中...';
    try {
      const res = await callGasApi('summarizeMeeting', {
        title: state.currentRoom.title,
        meetingType: state.currentRoom.meetingType,
        siteName: state.currentRoom.siteName,
        participants: getParticipantNames(),
        transcript,
        chatLogs,
      });
      el['minutes-summary'].value = res.summary || '';
      showToast('🤖 Gemini AI議事録を作成しました', 'ok');
    } catch (e) {
      showToast('AI要約エラー: ' + e.message, 'err');
    } finally {
      el['btn-ai-summarize'].disabled = false;
      el['btn-ai-summarize'].textContent = '🤖 AI議事録生成';
    }
  }

  async function saveMinutesToNotion() {
    const summary = el['minutes-summary'].value.trim();
    const transcript = el['minutes-transcript'].value.trim();
    const chatLogs = state.chatLogs.join('\n');
    if (!summary && !transcript && !chatLogs) {
      showToast('保存する議事録内容がありません', 'err');
      return;
    }
    el['btn-save-minutes-notion'].disabled = true;
    try {
      const res = await callGasApi('saveMeetingMinutes', {
        title: state.currentRoom.title + ' 議事録',
        meetingType: state.currentRoom.meetingType,
        siteName: state.currentRoom.siteName,
        roomId: state.currentRoom.roomId,
        participants: getParticipantNames(),
        summary,
        transcript,
        chatLogs,
      });
      showToast('☁️ Notion「会議・議事録DB」へ保存しました！', 'ok');
      if (res.notionPageUrl) {
        appendChatMessage('システム', '議事録をNotionへ保存しました: ' + res.notionPageUrl);
      }
    } catch (e) {
      showToast('Notion保存エラー: ' + e.message, 'err');
    } finally {
      el['btn-save-minutes-notion'].disabled = false;
    }
  }

  function getParticipantNames() {
    if (!state.lkRoom) return [];
    const list = [state.lkRoom.localParticipant, ...Array.from(state.lkRoom.remoteParticipants.values())];
    return list.map((p) => p.name || p.identity).filter(Boolean);
  }

  /* =========================================================
     コントロール・タイマー・退室
  ========================================================= */
  function syncControlButtons() {
    const isViewer = state.joinMode === 'viewer';
    el['ctrl-mic'].disabled = isViewer;
    el['ctrl-cam'].disabled = isViewer;
    el['ctrl-screen'].disabled = isViewer;
    el['ctrl-mic'].classList.toggle('active', state.micEnabled);
    el['ctrl-mic'].classList.toggle('off', !state.micEnabled);
    el['ctrl-cam'].classList.toggle('active', state.camEnabled);
    el['ctrl-cam'].classList.toggle('off', !state.camEnabled);
    el['ctrl-screen'].classList.toggle('active', state.screenEnabled);
    el['ctrl-hand'].classList.toggle('active', state.handRaised);
  }

  function startCallTimer() {
    state.callStartAt = Date.now();
    if (state.callTimerId) clearInterval(state.callTimerId);
    state.callTimerId = setInterval(() => {
      const sec = Math.floor((Date.now() - state.callStartAt) / 1000);
      const m = String(Math.floor(sec / 60)).padStart(2, '0');
      const s = String(sec % 60).padStart(2, '0');
      el['call-timer'].textContent = `${m}:${s}`;
    }, 1000);
  }

  function startRoomHeartbeat() {
    if (state.heartbeatTimerId) clearInterval(state.heartbeatTimerId);
    state.heartbeatTimerId = setInterval(() => {
      if (state.lkRoom && state.currentRoom.roomId) {
        callGasApi('heartbeatRoom', {
          roomId: state.currentRoom.roomId,
          participantCount: getParticipantNames().length,
        }).catch(() => {});
      }
    }, 25000);
  }

  async function leaveMeetingCleanup(endForAll = false) {
    if (state.callTimerId) { clearInterval(state.callTimerId); state.callTimerId = null; }
    if (state.heartbeatTimerId) { clearInterval(state.heartbeatTimerId); state.heartbeatTimerId = null; }
    if (state.speechActive && state.speechRec) { state.speechActive = false; state.speechRec.stop(); }
    if (state.recorder && state.recorder.state === 'recording') { state.recorder.stop(); }

    if (state.lkRoom) {
      state.lkRoom.disconnect();
      state.lkRoom = null;
    }
    document.querySelectorAll('audio[data-participant]').forEach((a) => a.remove());

    if (endForAll && state.currentRoom.roomId) {
      await callGasApi('updateRoomStatus', { roomId: state.currentRoom.roomId, status: 'ended' }).catch(() => {});
    }

    el['modal-leave'].classList.add('hidden');
    switchView('lobby-view');
    refreshWaitingRooms();
  }

  /* =========================================================
     イベントバインド
  ========================================================= */
  function bindEvents() {
    el['btn-toggle-theme'].addEventListener('click', () => {
      applyTheme(document.body.classList.contains('theme-light') ? 'dark' : 'light');
    });

    el['btn-open-settings'].addEventListener('click', () => {
      el['setting-gas-url'].value = state.settings.gasUrl;
      el['setting-api-token'].value = state.settings.apiToken;
      el['test-connection-result'].classList.add('hidden');
      el['modal-settings'].classList.remove('hidden');
    });

    document.querySelectorAll('[data-close]').forEach((btn) => {
      btn.addEventListener('click', () => $(btn.dataset.close).classList.add('hidden'));
    });

    el['btn-save-settings'].addEventListener('click', async () => {
      state.settings.gasUrl = el['setting-gas-url'].value.trim();
      state.settings.apiToken = el['setting-api-token'].value.trim();
      localStorage.setItem(STORAGE_KEY_SETTINGS, JSON.stringify(state.settings));
      el['modal-settings'].classList.add('hidden');
      showToast('設定を保存しました', 'ok');
      await loadInitialData();
    });

    el['btn-test-connection'].addEventListener('click', async () => {
      state.settings.gasUrl = el['setting-gas-url'].value.trim();
      state.settings.apiToken = el['setting-api-token'].value.trim();
      const box = el['test-connection-result'];
      box.classList.remove('hidden');
      box.textContent = '診断中...';
      try {
        const res = await callGasApi('testConnection');
        box.textContent = [
          'LiveKit : ' + (res.livekit.ok ? 'OK - ' : 'NG - ') + res.livekit.message,
          'Drive   : ' + (res.drive.ok ? 'OK - ' : 'NG - ') + res.drive.message,
          'Notion  : ' + (res.notion.ok ? 'OK - ' : 'NG - ') + res.notion.message,
          'Gemini  : ' + (res.gemini.ok ? 'OK - ' : 'NG - ') + res.gemini.message,
        ].join('\n');
      } catch (e) {
        box.textContent = '接続エラー: ' + e.message;
      }
    });

    el['btn-open-history'].addEventListener('click', async () => {
      el['modal-history'].classList.remove('hidden');
      el['history-list'].textContent = '読み込み中...';
      try {
        const res = await callGasApi('getMeetingHistory', { limit: 25 });
        const items = res.items || [];
        if (items.length === 0) {
          el['history-list'].textContent = 'まだ記録がありません。';
          return;
        }
        el['history-list'].innerHTML = '';
        items.forEach((it) => {
          const card = document.createElement('div');
          card.className = 'history-item';
          card.innerHTML = `<h4></h4><div class="waiting-item-meta"></div><p></p>`;
          card.querySelector('h4').textContent = `[${it.recordType || '記録'}] ${it.title}`;
          card.querySelector('.waiting-item-meta').textContent = `${it.meetingType || ''} / ${(it.date || '').slice(0, 16).replace('T', ' ')}`;
          card.querySelector('p').textContent = (it.summary || '').slice(0, 220);
          if (it.url) {
            const link = document.createElement('a');
            link.href = it.url;
            link.target = '_blank';
            link.textContent = 'Notionで開く ↗';
            link.style.color = '#60a5fa';
            link.style.fontSize = '12px';
            card.appendChild(link);
          }
          el['history-list'].appendChild(card);
        });
      } catch (e) {
        el['history-list'].textContent = '取得エラー: ' + e.message;
      }
    });

    el['select-visibility'].addEventListener('change', () => {
      el['target-members-box'].classList.toggle('hidden', el['select-visibility'].value !== 'person');
    });
    el['btn-clear-members'].addEventListener('click', () => {
      el['target-members-list'].querySelectorAll('input[type="checkbox"]').forEach((c) => { c.checked = false; });
    });
    el['btn-refresh-rooms'].addEventListener('click', refreshWaitingRooms);
    el['btn-toggle-room-scope'].addEventListener('click', () => {
      state.showAllRooms = !state.showAllRooms;
      el['btn-toggle-room-scope'].textContent = state.showAllRooms ? 'すべて表示中' : '自分の関連のみ';
      renderWaitingRooms();
    });

    el['btn-create-meeting'].addEventListener('click', handleCreateMeeting);
    el['btn-prejoin-back'].addEventListener('click', () => {
      stopPrejoinPreview();
      switchView('lobby-view');
    });

    document.querySelectorAll('.mode-option').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.mode-option').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        state.joinMode = btn.dataset.mode;
        startPrejoinPreview();
      });
    });

    el['btn-prejoin-mic'].addEventListener('click', () => {
      state.prejoinMicOn = !state.prejoinMicOn;
      el['btn-prejoin-mic'].classList.toggle('off', !state.prejoinMicOn);
      if (state.prejoinStream) {
        state.prejoinStream.getAudioTracks().forEach((t) => { t.enabled = state.prejoinMicOn; });
      }
    });
    el['btn-prejoin-cam'].addEventListener('click', () => {
      state.prejoinCamOn = !state.prejoinCamOn;
      el['btn-prejoin-cam'].classList.toggle('off', !state.prejoinCamOn);
      startPrejoinPreview();
    });
    el['btn-prejoin-flip'].addEventListener('click', () => {
      state.facingMode = state.facingMode === 'user' ? 'environment' : 'user';
      startPrejoinPreview();
    });

    el['btn-enter-room'].addEventListener('click', enterMeetingRoom);

    // 通話中コントロール
    el['ctrl-mic'].addEventListener('click', async () => {
      if (!state.lkRoom || state.joinMode === 'viewer') return;
      state.micEnabled = !state.micEnabled;
      await state.lkRoom.localParticipant.setMicrophoneEnabled(state.micEnabled);
      syncControlButtons();
      renderAllParticipants();
    });

    el['ctrl-cam'].addEventListener('click', async () => {
      if (!state.lkRoom || state.joinMode === 'viewer') return;
      state.camEnabled = !state.camEnabled;
      if (state.camEnabled) await publishLocalCamera();
      else await state.lkRoom.localParticipant.setCameraEnabled(false);
      syncControlButtons();
      renderAllParticipants();
    });

    el['ctrl-screen'].addEventListener('click', async () => {
      if (!state.lkRoom || state.joinMode === 'viewer') return;
      try {
        state.screenEnabled = !state.screenEnabled;
        await state.lkRoom.localParticipant.setScreenShareEnabled(state.screenEnabled);
        syncControlButtons();
      } catch (e) {
        state.screenEnabled = false;
        syncControlButtons();
        showToast('画面共有エラー: ' + e.message, 'err');
      }
    });

    el['ctrl-hand'].addEventListener('click', () => {
      state.handRaised = !state.handRaised;
      sendDataMessage({ type: 'hand', raised: state.handRaised });
      syncControlButtons();
      renderAllParticipants();
    });

    el['ctrl-react'].addEventListener('click', () => {
      el['reaction-picker'].classList.toggle('hidden');
      el['more-menu'].classList.add('hidden');
    });
    el['reaction-picker'].querySelectorAll('button').forEach((b) => {
      b.addEventListener('click', () => {
        const emoji = b.dataset.emoji;
        const myName = (state.lkRoom && state.lkRoom.localParticipant.name) || '自分';
        spawnFloatingReaction(emoji, myName);
        sendDataMessage({ type: 'reaction', emoji, name: myName });
        el['reaction-picker'].classList.add('hidden');
      });
    });

    el['ctrl-rec'].addEventListener('click', toggleRecording);
    el['ctrl-capture'].addEventListener('click', captureAndSave);

    el['ctrl-chat'].addEventListener('click', () => openSideTab('chat'));
    el['ctrl-minutes'].addEventListener('click', () => openSideTab('minutes'));
    el['btn-more-people'].addEventListener('click', () => { el['more-menu'].classList.add('hidden'); openSideTab('people'); });
    el['btn-close-side'].addEventListener('click', () => el['side-panel'].classList.add('hidden'));

    document.querySelectorAll('.side-tab').forEach((tab) => {
      tab.addEventListener('click', () => openSideTab(tab.dataset.tab));
    });

    el['chat-form'].addEventListener('submit', (e) => {
      e.preventDefault();
      const txt = el['chat-input'].value.trim();
      if (!txt) return;
      const myName = (state.lkRoom && state.lkRoom.localParticipant.name) || '自分';
      const time = new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
      appendChatMessage(myName, txt, time);
      sendDataMessage({ type: 'chat', text: txt, time, name: myName });
      el['chat-input'].value = '';
    });

    el['btn-layout-toggle'].addEventListener('click', () => {
      setLayoutMode(state.layoutMode === 'gallery' ? 'focus' : 'gallery');
      renderAllParticipants();
    });

    el['btn-copy-invite'].addEventListener('click', async () => {
      const url = new URL(window.location.href);
      url.searchParams.set('room', state.currentRoom.roomId);
      if (state.settings.gasUrl) url.searchParams.set('gas', state.settings.gasUrl);
      url.searchParams.delete('emp');
      url.searchParams.delete('key');
      await navigator.clipboard.writeText(url.toString());
      showToast('🔗 ゲスト用招待URLをコピーしました', 'ok');
    });

    el['btn-host-mute-all'].addEventListener('click', () => {
      sendDataMessage({ type: 'muteAll' });
      showToast('🔇 全員へミュート指示を送信しました', 'ok');
    });

    el['ctrl-more'].addEventListener('click', () => {
      el['more-menu'].classList.toggle('hidden');
      el['reaction-picker'].classList.add('hidden');
    });
    el['btn-more-flip-cam'].addEventListener('click', async () => {
      el['more-menu'].classList.add('hidden');
      state.facingMode = state.facingMode === 'user' ? 'environment' : 'user';
      if (state.camEnabled && state.lkRoom) await publishLocalCamera();
    });
    el['btn-more-landscape'].addEventListener('click', async () => {
      el['more-menu'].classList.add('hidden');
      state.landscapeMode = !state.landscapeMode;
      el['chk-landscape-mode'].checked = state.landscapeMode;
      showToast('📐 横長(16:9)モード: ' + (state.landscapeMode ? 'ON' : 'OFF'));
    });
    el['btn-more-fullscreen'].addEventListener('click', () => {
      el['more-menu'].classList.add('hidden');
      if (!document.fullscreenElement) document.documentElement.requestFullscreen().catch(() => {});
      else document.exitFullscreen().catch(() => {});
    });

    el['btn-toggle-speech'].addEventListener('click', toggleSpeechRecognition);
    el['btn-ai-summarize'].addEventListener('click', generateAiMinutes);
    el['btn-save-minutes-notion'].addEventListener('click', saveMinutesToNotion);

    el['ctrl-leave'].addEventListener('click', () => el['modal-leave'].classList.remove('hidden'));
    el['btn-leave-only'].addEventListener('click', () => leaveMeetingCleanup(false));
    el['btn-end-for-all'].addEventListener('click', () => leaveMeetingCleanup(true));
  }

  document.addEventListener('DOMContentLoaded', initApp);
})();
