/**
 * 複数人参加型・全社会議対応「遠隔ミーティング＆AI議事録」Webアプリ
 * バックエンド API (Google Apps Script + LiveKit SFU JWT + Notion + Gemini)
 * Version: v1.0.0
 *
 * スクリプトプロパティ（プロジェクトの設定 > スクリプト プロパティ）:
 * - LIVEKIT_URL              : [必須] LiveKit WebSocket URL (例: wss://your-project.livekit.cloud)
 * - LIVEKIT_API_KEY          : [必須] LiveKit API Key
 * - LIVEKIT_API_SECRET       : [必須] LiveKit API Secret
 * - DRIVE_ROOT_FOLDER_ID     : [必須] キャプチャ・録画クリップを保存するGoogle Drive親フォルダID
 * - NOTION_TOKEN             : [必須] Notion Integration Token
 * - RECORD_DATA_SOURCE_ID    : [任意] 会議・議事録DBのデータソースID（未設定時はデフォルトを使用）
 * - SITE_DATA_SOURCE_ID      : [任意] 現場_DBのデータソースID
 * - EMPLOYEE_DATA_SOURCE_ID  : [任意] 社員_DBのデータソースID
 * - GEMINI_API_KEY           : [任意] AI議事録要約用のGemini APIキー
 * - GEMINI_MODEL             : [任意] 使用するGeminiモデル名 (既定: gemini-2.5-flash)
 * - API_ACCESS_TOKEN         : [任意] フロントエンドからのアクセス認証用パスコード
 * - DRIVE_SHARE_ANYONE       : [任意] "true" でDrive保存ファイルにリンク閲覧権限を付与
 * - FRONTEND_BASE_URL        : [任意] GitHub Pages 等のフロントエンド公開URL
 * - GAS_WEBAPP_URL           : [任意] 本番デプロイ済みの /exec URL
 */

const NOTION_API_BASE = 'https://api.notion.com/v1';
const NOTION_API_VERSION = '2025-09-03';
const DEFAULT_MEETING_DS = '438def9d-5bfb-8154-a287-000be593c2bf'; // 会議・議事録DB
const DEFAULT_SITE_DS = '9e3ca07f-af99-48c0-8744-8f7e2f415f0b';    // 現場_DB
const DEFAULT_EMPLOYEE_DS = 'f148b45f-dcc2-4b60-8129-2a64fe2aeae6'; // 社員_DB
const ACTIVE_ROOMS_CACHE_KEY = 'ACTIVE_MEETING_ROOMS_V1';
const ACCESS_MAP_PROP = 'MEETING_ACCESS_MAP';
const ROOM_TTL_MS = 60 * 60 * 1000; // 60分無通信で一覧から自動期限切れ

function extractGoogleId_(val) {
  const s = String(val || '').trim();
  if (!s) return '';
  const folderMatch = s.match(/\/folders\/([a-zA-Z0-9_-]+)/);
  if (folderMatch) return folderMatch[1];
  const sheetMatch = s.match(/\/d\/([a-zA-Z0-9_-]+)/);
  if (sheetMatch) return sheetMatch[1];
  const idParamMatch = s.match(/[?&]id=([a-zA-Z0-9_-]+)/);
  if (idParamMatch) return idParamMatch[1];
  return s;
}

function extractNotionId_(val) {
  const s = String(val || '').trim();
  if (!s) return '';
  const clean = s.split('?')[0];
  const uuidMatch = clean.match(/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|[0-9a-fA-F]{32})/);
  return uuidMatch ? uuidMatch[1] : s;
}

function getConfig_() {
  const props = PropertiesService.getScriptProperties();
  return {
    livekitUrl: (props.getProperty('LIVEKIT_URL') || '').trim(),
    livekitApiKey: (props.getProperty('LIVEKIT_API_KEY') || '').trim(),
    livekitApiSecret: (props.getProperty('LIVEKIT_API_SECRET') || '').trim(),
    driveRootFolderId: extractGoogleId_(props.getProperty('DRIVE_ROOT_FOLDER_ID')),
    apiAccessToken: (props.getProperty('API_ACCESS_TOKEN') || '').trim(),
    driveShareAnyone: (props.getProperty('DRIVE_SHARE_ANYONE') || '').trim().toLowerCase() === 'true',
    notionToken: (props.getProperty('NOTION_TOKEN') || '').trim(),
    recordDataSourceId: extractNotionId_(props.getProperty('RECORD_DATA_SOURCE_ID') || DEFAULT_MEETING_DS),
    siteDataSourceId: extractNotionId_(props.getProperty('SITE_DATA_SOURCE_ID') || DEFAULT_SITE_DS),
    employeeDataSourceId: extractNotionId_(props.getProperty('EMPLOYEE_DATA_SOURCE_ID') || DEFAULT_EMPLOYEE_DS),
    geminiApiKey: (props.getProperty('GEMINI_API_KEY') || '').trim(),
    geminiModel: (props.getProperty('GEMINI_MODEL') || 'gemini-2.5-flash').trim(),
    frontendBaseUrl: (props.getProperty('FRONTEND_BASE_URL') || '').trim(),
    gasWebappUrl: (props.getProperty('GAS_WEBAPP_URL') || '').trim(),
  };
}

function createJsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function safeEqual_(a, b) {
  const s1 = String(a || '');
  const s2 = String(b || '');
  if (!s1 || s1.length !== s2.length) return false;
  let diff = 0;
  for (let i = 0; i < s1.length; i++) {
    diff |= s1.charCodeAt(i) ^ s2.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * 個人専用URLの社員認証
 * 遠隔会議アクセスキー / MEETING_ACCESS_MAP / 遠隔臨場アクセスキー(互換) のいずれかで照合
 */
function getVerifiedEmployeeProfile_(config, empId, empKey) {
  const cleanId = extractNotionId_(empId);
  const cleanKey = String(empKey || '').trim();
  if (!cleanId || !cleanKey || !config.notionToken) return null;

  // ローカルキャッシュマップ照合（キー列追加前でも即利用可能）
  let mapValid = false;
  try {
    const rawMap = PropertiesService.getScriptProperties().getProperty(ACCESS_MAP_PROP);
    if (rawMap) {
      const map = JSON.parse(rawMap);
      if (map[cleanKey] && extractNotionId_(map[cleanKey].pageId) === cleanId.replace(/-/g, '').replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5')) {
        mapValid = true;
      }
      if (map[cleanKey] && map[cleanKey].pageId && map[cleanKey].pageId.replace(/-/g, '') === cleanId.replace(/-/g, '')) {
        mapValid = true;
      }
    }
  } catch (_) {}

  try {
    const page = notionRequest_(config, '/pages/' + encodeURIComponent(cleanId), 'get');
    if (!page || page.archived || page.in_trash) return null;
    const props = page.properties || {};

    const meetingKey = extractNotionPlainText_(props['遠隔会議アクセスキー']);
    const rinjoKey = extractNotionPlainText_(props['遠隔臨場アクセスキー']);
    const isMatched = mapValid
      || (meetingKey && safeEqual_(meetingKey, cleanKey))
      || (rinjoKey && safeEqual_(rinjoKey, cleanKey));
    if (!isMatched) return null;

    const name = extractNotionPlainText_(props['氏名']);
    const siteIds = (props['担当現場'] && props['担当現場'].relation)
      ? props['担当現場'].relation.map(function (r) { return r.id; })
      : [];
    const email = (props['E-Mail'] && props['E-Mail'].email) ? String(props['E-Mail'].email).trim() : '';

    return {
      pageId: page.id,
      name: name,
      email: email,
      siteIds: siteIds,
    };
  } catch (e) {
    Logger.log('個人認証エラー: ' + e.message);
    return null;
  }
}

function verifyRequestAuth_(config, payload) {
  const empId = payload && payload.empId ? String(payload.empId).trim() : '';
  const empKey = payload && payload.empKey ? String(payload.empKey).trim() : '';
  if (empId && empKey) {
    const profile = getVerifiedEmployeeProfile_(config, empId, empKey);
    if (profile) {
      return { authorized: true, mode: 'employee', profile: profile };
    }
  }
  const token = payload && payload.apiToken ? String(payload.apiToken).trim() : '';
  if (!config.apiAccessToken) {
    return { authorized: true, mode: 'open', profile: null };
  }
  if (token && safeEqual_(token, config.apiAccessToken)) {
    return { authorized: true, mode: 'token', profile: null };
  }
  // 招待URLからのゲスト参加用（待機ルームに登録済みの有効なroomIdに対するトークン要求のみ許可）
  return { authorized: false, mode: 'denied', profile: null };
}

function doGet(e) {
  const action = (e && e.parameter && e.parameter.action) ? String(e.parameter.action) : '';
  if (action === 'ping') {
    return createJsonResponse_({
      status: 'ok',
      service: 'remote-meeting-gas',
      version: '1.0.0',
      timestamp: new Date().toISOString(),
    });
  }
  return createJsonResponse_({
    status: 'ok',
    service: 'remote-meeting-gas',
    version: '1.0.0',
    message: '遠隔ミーティング＆AI議事録 GASバックエンド稼働中',
  });
}

function doPost(e) {
  try {
    const raw = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
    const payload = JSON.parse(raw);
    const action = String(payload.action || '').trim();
    const config = getConfig_();

    const auth = verifyRequestAuth_(config, payload);

    // ゲスト参加時（個人URLやパスコードを持たない社外ゲスト）の例外許可：有効なroomIdへの参加トークン取得のみ
    if (!auth.authorized && action === 'getLiveKitToken' && payload.roomId) {
      const rooms = loadActiveRooms_();
      const targetRoom = rooms.find(function (r) { return r.roomId === String(payload.roomId).trim(); });
      if (!targetRoom) {
        return createJsonResponse_({ status: 'error', message: '指定された会議ルームが見つからないか、既に終了しています。' });
      }
      return createJsonResponse_(handleGetLiveKitToken_(config, payload, null));
    }

    if (!auth.authorized) {
      return createJsonResponse_({
        status: 'error',
        message: '認証エラー：個人専用URLから開くか、設定画面のAPIパスコードを確認してください。',
      });
    }

    if (action === 'testConnection') {
      return createJsonResponse_(handleTestConnection_(config));
    }
    if (action === 'getMasterOptions') {
      return createJsonResponse_(handleGetMasterOptions_(config));
    }
    if (action === 'getPersonalContext') {
      return createJsonResponse_(handleGetPersonalContext_(config, payload, auth));
    }
    if (action === 'getLiveKitToken') {
      return createJsonResponse_(handleGetLiveKitToken_(config, payload, auth));
    }
    if (action === 'registerRoom') {
      return createJsonResponse_(handleRegisterRoom_(payload, auth, config));
    }
    if (action === 'updateRoomStatus' || action === 'heartbeatRoom') {
      return createJsonResponse_(handleUpdateRoomStatus_(payload));
    }
    if (action === 'getActiveRooms') {
      return createJsonResponse_({ status: 'ok', rooms: loadActiveRooms_() });
    }
    if (action === 'saveMeetingMedia') {
      return createJsonResponse_(handleSaveMeetingMedia_(config, payload, auth));
    }
    if (action === 'summarizeMeeting') {
      return createJsonResponse_(handleSummarizeMeeting_(config, payload));
    }
    if (action === 'saveMeetingMinutes') {
      return createJsonResponse_(handleSaveMeetingMinutes_(config, payload, auth));
    }
    if (action === 'getMeetingHistory') {
      return createJsonResponse_(handleGetMeetingHistory_(config, payload));
    }

    return createJsonResponse_({ status: 'error', message: '不明なアクションです: ' + action });
  } catch (err) {
    return createJsonResponse_({
      status: 'error',
      message: err && err.message ? err.message : String(err),
    });
  }
}

/**
 * LiveKit Access Token (HS256 JWT) 生成
 * GAS標準の Utilities.computeHmacSha256Signature のみで完結
 */
function createLiveKitJwt_(apiKey, apiSecret, identity, displayName, roomId, canPublish, isHost, metadataObj) {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = { alg: 'HS256', typ: 'JWT' };
  const payload = {
    iss: apiKey,
    sub: identity,
    name: displayName,
    nbf: nowSec - 10,
    exp: nowSec + 14400, // 4時間
    metadata: JSON.stringify(metadataObj || {}),
    video: {
      roomJoin: true,
      room: roomId,
      canPublish: canPublish !== false,
      canSubscribe: true,
      canPublishData: true,
      roomAdmin: Boolean(isHost),
    },
  };

  function b64url_(input) {
    const bytes = (typeof input === 'string')
      ? Utilities.newBlob(input, 'text/plain; charset=utf-8').getBytes()
      : input;
    return Utilities.base64EncodeWebSafe(bytes).replace(/=+$/, '');
  }

  const signingInput = b64url_(JSON.stringify(header)) + '.' + b64url_(JSON.stringify(payload));
  const sigBytes = Utilities.computeHmacSha256Signature(signingInput, apiSecret, Utilities.Charset.UTF_8);
  return signingInput + '.' + b64url_(sigBytes);
}

function handleGetLiveKitToken_(config, payload, auth) {
  if (!config.livekitUrl || !config.livekitApiKey || !config.livekitApiSecret) {
    throw new Error('GAS側の LiveKit 設定（LIVEKIT_URL / LIVEKIT_API_KEY / LIVEKIT_API_SECRET）が未設定です。');
  }
  const roomId = sanitizeText_(payload.roomId, 80);
  if (!roomId) throw new Error('roomId が必要です。');

  const profile = auth && auth.profile ? auth.profile : null;
  const displayName = sanitizeText_(
    (profile && profile.name) ? profile.name : (payload.userName || 'ゲスト'),
    60
  );
  const identity = profile
    ? 'emp_' + profile.pageId.replace(/-/g, '').slice(0, 16) + '_' + Utilities.getUuid().slice(0, 4)
    : 'guest_' + Utilities.getUuid().slice(0, 12);

  const joinMode = String(payload.joinMode || 'normal'); // normal | audio | viewer
  const canPublish = joinMode !== 'viewer';
  const isHost = Boolean(payload.isHost);

  const jwt = createLiveKitJwt_(
    config.livekitApiKey,
    config.livekitApiSecret,
    identity,
    displayName,
    roomId,
    canPublish,
    isHost,
    {
      empPageId: profile ? profile.pageId : '',
      joinMode: joinMode,
      isHost: isHost,
    }
  );

  return {
    status: 'ok',
    livekitUrl: config.livekitUrl,
    token: jwt,
    identity: identity,
    displayName: displayName,
    roomId: roomId,
  };
}

/**
 * 接続診断
 */
function handleTestConnection_(config) {
  const result = {
    status: 'ok',
    livekit: { ok: false, message: '' },
    drive: { ok: false, message: '' },
    notion: { ok: false, message: '' },
    gemini: { ok: false, message: '' },
  };

  if (config.livekitUrl && config.livekitApiKey && config.livekitApiSecret) {
    result.livekit = { ok: true, message: '設定済み (' + config.livekitUrl + ')' };
  } else {
    result.livekit = { ok: false, message: 'LIVEKIT_URL / API_KEY / API_SECRET が未設定です' };
  }

  try {
    if (!config.driveRootFolderId) {
      result.drive.message = 'DRIVE_ROOT_FOLDER_ID が未設定です';
    } else {
      const folder = DriveApp.getFolderById(config.driveRootFolderId);
      result.drive = { ok: true, message: '接続OK（フォルダ名: ' + folder.getName() + '）' };
    }
  } catch (e) {
    result.drive.message = 'Drive接続エラー: ' + e.message;
  }

  try {
    if (!config.notionToken) {
      result.notion.message = 'NOTION_TOKEN が未設定です';
    } else {
      const ds = fetchNotionDataSource_(config, config.recordDataSourceId);
      const dsName = (ds.title || []).map(function (t) { return t.plain_text || ''; }).join('') || '会議・議事録DB';
      result.notion = { ok: true, message: '接続OK（' + dsName + '）' };
    }
  } catch (e) {
    result.notion.message = 'Notion接続エラー: ' + e.message;
  }

  result.gemini = config.geminiApiKey
    ? { ok: true, message: '設定済み（' + config.geminiModel + '）' }
    : { ok: false, message: '未設定（AI議事録要約は利用不可）' };

  return result;
}

/**
 * 個人コンテキスト取得
 */
function handleGetPersonalContext_(config, payload, auth) {
  const profile = auth && auth.profile ? auth.profile : null;
  if (!profile) {
    return { status: 'ok', authenticated: false, user: null, personalSites: [] };
  }

  const personalSites = [];
  if (config.notionToken && profile.siteIds && profile.siteIds.length > 0) {
    profile.siteIds.forEach(function (siteId) {
      try {
        const sp = notionRequest_(config, '/pages/' + encodeURIComponent(siteId), 'get');
        if (!sp || sp.archived || sp.in_trash) return;
        const p = sp.properties || {};
        const name = extractNotionPlainText_(p['工事名']);
        const shortName = extractNotionPlainText_(p['略称']);
        if (name) {
          personalSites.push({ id: sp.id, name: name, shortName: shortName });
        }
      } catch (_) {}
    });
  }

  return {
    status: 'ok',
    authenticated: true,
    user: {
      pageId: profile.pageId,
      name: profile.name,
      email: profile.email,
      siteIds: profile.siteIds,
    },
    personalSites: personalSites,
  };
}

/**
 * 現場_DB・社員_DB マスタ取得
 */
function handleGetMasterOptions_(config) {
  const sites = [];
  const employees = [];

  if (config.notionToken && config.siteDataSourceId) {
    try {
      const siteRows = queryAllNotionDataSource_(config, config.siteDataSourceId, {
        property: 'ステータス',
        select: { equals: '施工中' },
      }, 200);
      siteRows.forEach(function (page) {
        const props = page.properties || {};
        const name = extractNotionPlainText_(props['工事名']);
        const shortName = extractNotionPlainText_(props['略称']);
        const isMain = Boolean(props['メイン現場'] && props['メイン現場'].checkbox);
        const supRels = (props['上司'] && props['上司'].relation) ? props['上司'].relation.map(function (r) { return r.id; }) : [];
        const subRels = (props['部下'] && props['部下'].relation) ? props['部下'].relation.map(function (r) { return r.id; }) : [];
        if (name) {
          sites.push({
            id: page.id,
            name: name,
            shortName: shortName,
            isMain: isMain,
            memberIds: supRels.concat(subRels),
          });
        }
      });
      sites.sort(function (a, b) {
        if (a.isMain !== b.isMain) return a.isMain ? -1 : 1;
        return a.name.localeCompare(b.name, 'ja');
      });
    } catch (e) {
      Logger.log('現場_DB取得エラー: ' + e.message);
    }
  }

  if (config.notionToken && config.employeeDataSourceId) {
    try {
      const empRows = queryAllNotionDataSource_(config, config.employeeDataSourceId, null, 200);
      empRows.forEach(function (page) {
        const props = page.properties || {};
        const name = extractNotionPlainText_(props['氏名']);
        const email = (props['E-Mail'] && props['E-Mail'].email) ? String(props['E-Mail'].email).trim() : '';
        const dept = (props['部署'] && props['部署'].multi_select)
          ? props['部署'].multi_select.map(function (o) { return o.name; }).join('・')
          : '';
        const siteRels = (props['担当現場'] && props['担当現場'].relation)
          ? props['担当現場'].relation.map(function (r) { return r.id; })
          : [];
        const active = Boolean(props['DX_Station有効'] && props['DX_Station有効'].checkbox);
        if (name) {
          employees.push({
            id: page.id,
            name: name,
            email: email,
            dept: dept,
            siteIds: siteRels,
            active: active,
          });
        }
      });
      employees.sort(function (a, b) {
        return a.name.localeCompare(b.name, 'ja');
      });
    } catch (e) {
      Logger.log('社員_DB取得エラー: ' + e.message);
    }
  }

  return { status: 'ok', sites: sites, employees: employees };
}

/**
 * 待機・開催中会議ルーム管理
 */
function loadActiveRooms_() {
  const props = PropertiesService.getScriptProperties();
  const raw = props.getProperty(ACTIVE_ROOMS_CACHE_KEY);
  if (!raw) return [];
  try {
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return [];
    const now = Date.now();
    return list.filter(function (r) {
      return r && r.roomId && (now - (r.updatedAt || r.createdAt || 0)) < ROOM_TTL_MS;
    });
  } catch (_) {
    return [];
  }
}

function saveActiveRooms_(list) {
  PropertiesService.getScriptProperties().setProperty(ACTIVE_ROOMS_CACHE_KEY, JSON.stringify(list));
}

function handleRegisterRoom_(payload, auth, config) {
  const roomId = sanitizeText_(payload.roomId, 80);
  if (!roomId) throw new Error('roomId が必要です。');

  const now = Date.now();
  const list = loadActiveRooms_().filter(function (r) { return r.roomId !== roomId; });
  const profile = auth && auth.profile ? auth.profile : null;

  const targetUserIds = Array.isArray(payload.targetUserIds)
    ? payload.targetUserIds.map(function (id) { return extractNotionId_(id); }).filter(Boolean)
    : [];

  const record = {
    roomId: roomId,
    title: sanitizeText_(payload.title || 'Web会議', 120),
    meetingType: sanitizeText_(payload.meetingType || '全社会議', 40),
    siteName: sanitizeText_(payload.siteName || '', 100),
    siteId: extractNotionId_(payload.siteId || ''),
    hostName: sanitizeText_((profile && profile.name) ? profile.name : (payload.hostName || '主催者'), 60),
    hostUserId: profile ? profile.pageId : '',
    visibility: String(payload.visibility || 'all'), // all | site | person
    targetUserIds: targetUserIds,
    participantCount: Number(payload.participantCount) || 1,
    status: 'active',
    createdAt: now,
    updatedAt: now,
  };

  list.unshift(record);
  saveActiveRooms_(list.slice(0, 30));

  let mailResult = { sentCount: 0, skipped: true, reason: '' };
  if (payload.sendEmail && config && config.notionToken) {
    mailResult = sendMeetingInviteEmails_(config, record);
  }

  return { status: 'ok', room: record, mail: mailResult };
}

function handleUpdateRoomStatus_(payload) {
  const roomId = sanitizeText_(payload.roomId, 80);
  if (!roomId) throw new Error('roomId が必要です。');
  const status = String(payload.status || 'active');
  let list = loadActiveRooms_();
  if (status === 'ended') {
    list = list.filter(function (r) { return r.roomId !== roomId; });
  } else {
    const idx = list.findIndex(function (r) { return r.roomId === roomId; });
    if (idx >= 0) {
      list[idx].status = status;
      list[idx].updatedAt = Date.now();
      if (payload.participantCount !== undefined) {
        list[idx].participantCount = Number(payload.participantCount) || 1;
      }
    }
  }
  saveActiveRooms_(list);
  return { status: 'ok' };
}

function sendMeetingInviteEmails_(config, record) {
  try {
    if (!config.employeeDataSourceId) {
      return { sentCount: 0, skipped: true, reason: 'EMPLOYEE_DATA_SOURCE_ID 未設定' };
    }
    const baseUrl = config.frontendBaseUrl || 'https://nichiaioono1212.github.io/remote-meeting-gas/';
    const empRows = queryAllNotionDataSource_(config, config.employeeDataSourceId, null, 200);
    const recipients = [];
    const targetUserSet = {};
    (record.targetUserIds || []).forEach(function (id) { targetUserSet[id] = true; });
    const hasTargetUsers = Object.keys(targetUserSet).length > 0;

    empRows.forEach(function (page) {
      const props = page.properties || {};
      const email = (props['E-Mail'] && props['E-Mail'].email) ? String(props['E-Mail'].email).trim() : '';
      if (!email) return;
      if (record.hostUserId && page.id === record.hostUserId) return;

      const empName = extractNotionPlainText_(props['氏名']) || '担当者';
      const active = Boolean(props['DX_Station有効'] && props['DX_Station有効'].checkbox);
      const siteRels = (props['担当現場'] && props['担当現場'].relation)
        ? props['担当現場'].relation.map(function (r) { return r.id; })
        : [];

      let matched = false;
      if (record.visibility === 'all') {
        matched = active;
      } else if (record.visibility === 'site' && record.siteId) {
        matched = siteRels.indexOf(record.siteId) >= 0;
      } else if (record.visibility === 'person' && hasTargetUsers) {
        matched = Boolean(targetUserSet[page.id]);
      }

      if (matched) {
        // もし個人専用URLが発行済みならそれを使えるリンク形式に、無ければ共通URL+?room=...
        const personalKey = extractNotionPlainText_(props['遠隔会議アクセスキー']) || extractNotionPlainText_(props['遠隔臨場アクセスキー']);
        let joinUrl = baseUrl + (baseUrl.indexOf('?') >= 0 ? '&' : '?') + 'room=' + encodeURIComponent(record.roomId);
        if (personalKey) {
          joinUrl += '&emp=' + encodeURIComponent(page.id) + '&key=' + encodeURIComponent(personalKey);
        }
        if (config.gasWebappUrl) {
          joinUrl += '&gas=' + encodeURIComponent(config.gasWebappUrl);
        }
        recipients.push({ email: email, name: empName, joinUrl: joinUrl });
      }
    });

    if (recipients.length === 0) {
      return { sentCount: 0, skipped: true, reason: '対象者のメールアドレスが見つかりません' };
    }

    const subject = '【遠隔会議】' + record.title + '（' + record.hostName + 'より招待）';
    let sentCount = 0;
    recipients.forEach(function (r) {
      const body = [
        r.name + ' 様',
        '',
        record.hostName + ' さんからWeb会議への参加招待が届きました。',
        '',
        '■ 会議名：' + record.title,
        '■ 種別：' + record.meetingType + (record.siteName ? '（' + record.siteName + '）' : ''),
        '',
        '▼ 下のURLをタップして会議に参加してください（番号入力不要）',
        r.joinUrl,
        '',
        '※ カメラ・マイクなし（視聴のみ）での参加も入室画面から選択できます。',
      ].join('\n');
      MailApp.sendEmail(r.email, subject, body);
      sentCount++;
    });
    return { sentCount: sentCount, skipped: false, reason: '' };
  } catch (e) {
    return { sentCount: 0, skipped: true, reason: e.message };
  }
}

/**
 * 画面キャプチャ / 短時間録画クリップ 保存
 */
function handleSaveMeetingMedia_(config, payload, auth) {
  if (!config.driveRootFolderId) {
    throw new Error('GAS側の DRIVE_ROOT_FOLDER_ID が設定されていません。');
  }
  const base64Data = String(payload.mediaBase64 || '');
  if (!base64Data) throw new Error('ファイルデータが空です。');

  const mediaType = String(payload.mediaType || 'capture'); // capture | clip
  const cleanB64 = base64Data.replace(/^data:[^;]+;base64,/, '');
  const mimeMatch = base64Data.match(/^data:([^;]+);base64,/);
  const mimeType = mimeMatch ? mimeMatch[1] : (mediaType === 'clip' ? 'video/webm' : 'image/png');
  const ext = mimeType.indexOf('webm') >= 0 ? 'webm' : (mimeType.indexOf('jpeg') >= 0 ? 'jpg' : 'png');

  const now = new Date();
  const dateFolderName = Utilities.formatDate(now, 'Asia/Tokyo', 'yyyy-MM-dd');
  const timeStamp = Utilities.formatDate(now, 'Asia/Tokyo', 'yyyyMMdd_HHmmss');
  const title = sanitizeText_(payload.title || 'Web会議', 80);
  const siteName = sanitizeText_(payload.siteName || '', 80);
  const subFolderName = sanitizeFileName_(siteName || title || '全社会議');
  const fileName = timeStamp + '_' + sanitizeFileName_(title) + (mediaType === 'clip' ? '_clip.' : '_cap.') + ext;

  const rootFolder = DriveApp.getFolderById(config.driveRootFolderId);
  const dateFolder = getOrCreateSubFolder_(rootFolder, dateFolderName);
  const targetFolder = getOrCreateSubFolder_(dateFolder, subFolderName);

  const bytes = Utilities.base64Decode(cleanB64);
  const blob = Utilities.newBlob(bytes, mimeType, fileName);
  const file = targetFolder.createFile(blob);

  if (config.driveShareAnyone) {
    try {
      file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    } catch (_) {}
  }

  const fileUrl = file.getUrl();
  let notionPageUrl = '';
  let notionFileId = '';

  if (config.notionToken && config.recordDataSourceId) {
    if (mediaType === 'capture') {
      try {
        notionFileId = uploadFileToNotion_(config, blob, fileName, mimeType);
      } catch (e) {
        Logger.log('Notion画像アップロードエラー: ' + e.message);
      }
    }

    const hostName = (auth && auth.profile && auth.profile.name) ? auth.profile.name : (payload.userName || '');
    const recordType = mediaType === 'clip' ? '録画クリップ' : '画面キャプチャ';
    const created = createNotionMeetingRecordPage_(config, {
      title: (mediaType === 'clip' ? '[録画] ' : '[キャプチャ] ') + title,
      meetingType: payload.meetingType || '全社会議',
      recordType: recordType,
      siteName: siteName,
      hostName: hostName,
      participantNames: Array.isArray(payload.participants) ? payload.participants : [],
      roomId: payload.roomId || '',
      summaryText: sanitizeText_(payload.comment || '', 1500),
      driveUrl: fileUrl,
      notionFileId: notionFileId,
      isoDate: now.toISOString(),
    });
    notionPageUrl = created.url || '';
  }

  return {
    status: 'ok',
    fileUrl: fileUrl,
    fileName: fileName,
    notionPageUrl: notionPageUrl,
  };
}

/**
 * Gemini AI 議事録要約生成（プレビュー返却）
 */
function handleSummarizeMeeting_(config, payload) {
  if (!config.geminiApiKey) {
    throw new Error('GAS側の GEMINI_API_KEY が未設定のためAI要約を実行できません。');
  }
  const transcript = String(payload.transcript || '').trim();
  const chatLogs = String(payload.chatLogs || '').trim();
  if (!transcript && !chatLogs) {
    throw new Error('文字起こしまたはチャットログが空です。');
  }

  const title = sanitizeText_(payload.title || 'Web会議', 100);
  const meetingType = sanitizeText_(payload.meetingType || '全社会議', 40);
  const siteName = sanitizeText_(payload.siteName || '', 80);
  const participants = Array.isArray(payload.participants) ? payload.participants.join('、') : '';

  const prompt = [
    'あなたは建設会社の優秀なプロジェクト秘書です。',
    '以下のWeb会議（遠隔ミーティング）の文字起こしとチャット履歴をもとに、実務でそのまま使える見やすい議事録を日本語で作成してください。',
    '',
    '【会議情報】',
    '- 会議名: ' + title,
    '- 会議種別: ' + meetingType,
    siteName ? '- 関連現場: ' + siteName : '',
    participants ? '- 参加者: ' + participants : '',
    '',
    '【出力フォーマット（Markdown見出し使用）】',
    '### 1. 会議サマリー（3行以内）',
    '### 2. 決定事項・合意内容',
    '### 3. 宿題・アクションアイテム（担当者・期限があれば明記）',
    '### 4. 共有事項・今後の課題',
    '',
    '【音声文字起こし・メモ】',
    transcript.slice(0, 12000) || '（音声メモなし）',
    '',
    '【会議チャットログ】',
    chatLogs.slice(0, 6000) || '（チャットなし）',
  ].filter(Boolean).join('\n');

  const summary = callGeminiApi_(config.geminiApiKey, config.geminiModel || 'gemini-2.5-flash', prompt);
  return { status: 'ok', summary: summary };
}

/**
 * AI議事録・チャットログを Notion「会議・議事録DB」へ保存
 */
function handleSaveMeetingMinutes_(config, payload, auth) {
  if (!config.notionToken || !config.recordDataSourceId) {
    throw new Error('Notion連携（NOTION_TOKEN / RECORD_DATA_SOURCE_ID）が未設定です。');
  }
  const now = new Date();
  const title = sanitizeText_(payload.title || 'Web会議 議事録', 120);
  const summary = String(payload.summary || '').trim();
  const transcript = String(payload.transcript || '').trim();
  const chatLogs = String(payload.chatLogs || '').trim();
  if (!summary && !transcript && !chatLogs) {
    throw new Error('保存する議事録内容がありません。');
  }

  const hostName = (auth && auth.profile && auth.profile.name) ? auth.profile.name : (payload.hostName || '');
  const participants = Array.isArray(payload.participants) ? payload.participants : [];

  const created = createNotionMeetingRecordPage_(config, {
    title: title,
    meetingType: payload.meetingType || '全社会議',
    recordType: 'AI議事録',
    siteName: sanitizeText_(payload.siteName || '', 80),
    hostName: hostName,
    participantNames: participants,
    roomId: payload.roomId || '',
    summaryText: (summary || transcript).slice(0, 1900),
    fullTranscript: transcript,
    chatLogs: chatLogs,
    isoDate: now.toISOString(),
  });

  return {
    status: 'ok',
    notionPageUrl: created.url || '',
    pageId: created.id || '',
  };
}

/**
 * 過去の会議・議事録一覧取得
 */
function handleGetMeetingHistory_(config, payload) {
  if (!config.notionToken || !config.recordDataSourceId) {
    return { status: 'ok', items: [] };
  }
  const limit = Math.min(Number(payload.limit) || 30, 50);
  const reqBody = {
    page_size: limit,
    sorts: [{ timestamp: 'created_time', direction: 'descending' }],
  };
  const res = notionRequest_(config, '/data_sources/' + encodeURIComponent(config.recordDataSourceId) + '/query', 'post', reqBody);
  const items = (res.results || []).map(function (page) {
    const p = page.properties || {};
    const files = (p['画像'] && p['画像'].files) ? p['画像'].files : [];
    const imageUrl = files.length > 0
      ? ((files[0].file && files[0].file.url) || (files[0].external && files[0].external.url) || '')
      : '';
    return {
      id: page.id,
      url: page.url,
      title: extractNotionPlainText_(p['会議タイトル']),
      meetingType: (p['会議種別'] && p['会議種別'].select) ? p['会議種別'].select.name : '',
      recordType: (p['記録タイプ'] && p['記録タイプ'].select) ? p['記録タイプ'].select.name : '',
      date: (p['開催日時'] && p['開催日時'].date) ? p['開催日時'].date.start : page.created_time,
      summary: extractNotionPlainText_(p['AI要約・メモ']),
      driveUrl: (p['DriveファイルURL'] && p['DriveファイルURL'].url) ? p['DriveファイルURL'].url : '',
      imageUrl: imageUrl,
    };
  });
  return { status: 'ok', items: items };
}

/**
 * Notion 会議・議事録DB ページ作成ヘルパー
 */
function createNotionMeetingRecordPage_(config, data) {
  const dsMeta = fetchNotionDataSource_(config, config.recordDataSourceId);
  const propsSchema = (dsMeta && dsMeta.properties) ? dsMeta.properties : {};

  const sitePageId = data.siteName ? findNotionSitePageId_(config, data.siteName) : '';
  const hostIds = data.hostName ? findNotionEmployeePageIds_(config, data.hostName) : [];
  const participantIds = [];
  (data.participantNames || []).forEach(function (name) {
    findNotionEmployeePageIds_(config, name).forEach(function (id) {
      if (participantIds.indexOf(id) < 0) participantIds.push(id);
    });
  });

  const properties = {};
  if (propsSchema['会議タイトル']) {
    properties['会議タイトル'] = { title: [{ type: 'text', text: { content: String(data.title || 'Web会議').slice(0, 120) } }] };
  }
  if (propsSchema['開催日時'] && data.isoDate) {
    properties['開催日時'] = { date: { start: data.isoDate } };
  }
  if (propsSchema['会議種別'] && data.meetingType) {
    properties['会議種別'] = { select: { name: String(data.meetingType) } };
  }
  if (propsSchema['記録タイプ'] && data.recordType) {
    properties['記録タイプ'] = { select: { name: String(data.recordType) } };
  }
  if (propsSchema['主催者'] && hostIds.length > 0) {
    properties['主催者'] = { relation: [{ id: hostIds[0] }] };
  }
  if (propsSchema['参加者'] && participantIds.length > 0) {
    properties['参加者'] = { relation: participantIds.slice(0, 20).map(function (id) { return { id: id }; }) };
  }
  if (propsSchema['関連現場'] && sitePageId) {
    properties['関連現場'] = { relation: [{ id: sitePageId }] };
  }
  if (propsSchema['ルームID'] && data.roomId) {
    properties['ルームID'] = { rich_text: [{ type: 'text', text: { content: String(data.roomId).slice(0, 100) } }] };
  }
  if (propsSchema['AI要約・メモ'] && data.summaryText) {
    properties['AI要約・メモ'] = { rich_text: [{ type: 'text', text: { content: String(data.summaryText).slice(0, 1900) } }] };
  }
  if (propsSchema['DriveファイルURL'] && data.driveUrl) {
    properties['DriveファイルURL'] = { url: data.driveUrl };
  }
  if (propsSchema['画像'] && data.notionFileId) {
    properties['画像'] = { files: [{ type: 'file_upload', file_upload: { id: data.notionFileId } }] };
  }

  const children = [];
  if (data.notionFileId) {
    children.push({
      object: 'block',
      type: 'image',
      image: { type: 'file_upload', file_upload: { id: data.notionFileId } },
    });
  }
  if (data.summaryText) {
    children.push({
      object: 'block',
      type: 'heading_2',
      heading_2: { rich_text: [{ type: 'text', text: { content: 'AI要約・メモ' } }] },
    });
    splitTextChunks_(data.summaryText, 1800).forEach(function (chunk) {
      children.push({
        object: 'block',
        type: 'paragraph',
        paragraph: { rich_text: [{ type: 'text', text: { content: chunk } }] },
      });
    });
  }
  if (data.fullTranscript) {
    children.push({
      object: 'block',
      type: 'heading_2',
      heading_2: { rich_text: [{ type: 'text', text: { content: '音声文字起こし・記録' } }] },
    });
    splitTextChunks_(data.fullTranscript, 1800).forEach(function (chunk) {
      children.push({
        object: 'block',
        type: 'paragraph',
        paragraph: { rich_text: [{ type: 'text', text: { content: chunk } }] },
      });
    });
  }
  if (data.chatLogs) {
    children.push({
      object: 'block',
      type: 'heading_2',
      heading_2: { rich_text: [{ type: 'text', text: { content: '会議チャットログ' } }] },
    });
    splitTextChunks_(data.chatLogs, 1800).forEach(function (chunk) {
      children.push({
        object: 'block',
        type: 'paragraph',
        paragraph: { rich_text: [{ type: 'text', text: { content: chunk } }] },
      });
    });
  }

  return notionRequest_(config, '/pages', 'post', {
    parent: { type: 'data_source_id', data_source_id: config.recordDataSourceId },
    properties: properties,
    children: children.slice(0, 95),
  });
}

/**
 * Gemini API 呼び出し
 */
function callGeminiApi_(apiKey, modelName, promptText) {
  const endpoint = 'https://generativelanguage.googleapis.com/v1beta/models/'
    + encodeURIComponent(modelName)
    + ':generateContent?key=' + encodeURIComponent(apiKey);
  const reqBody = {
    contents: [{ role: 'user', parts: [{ text: promptText }] }],
    generationConfig: { temperature: 0.3, maxOutputTokens: 2048 },
  };
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) Utilities.sleep(1000 * attempt);
    const res = UrlFetchApp.fetch(endpoint, {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify(reqBody),
      muteHttpExceptions: true,
    });
    const code = res.getResponseCode();
    const bodyText = res.getContentText();
    if (code >= 200 && code < 300) {
      const json = JSON.parse(bodyText);
      const candidates = json.candidates || [];
      if (candidates.length && candidates[0].content && candidates[0].content.parts) {
        return candidates[0].content.parts.map(function (p) { return p.text || ''; }).join('\n').trim();
      }
      throw new Error('Gemini APIから有効なテキストが返却されませんでした。');
    }
    lastErr = new Error('Gemini APIエラー (HTTP ' + code + '): ' + bodyText.slice(0, 260));
    if (code !== 429 && code < 500) break;
  }
  throw lastErr;
}

/**
 * Notion File Upload API
 */
function uploadFileToNotion_(config, blob, fileName, mimeType) {
  const initRes = notionRequest_(config, '/file_uploads', 'post', {
    mode: 'single_part',
    filename: fileName,
    content_type: mimeType,
  });
  const uploadId = initRes && initRes.id ? initRes.id : '';
  if (!uploadId) throw new Error('Notion file_upload ID取得失敗');

  const sendUrl = NOTION_API_BASE + '/file_uploads/' + encodeURIComponent(uploadId) + '/send';
  const res = UrlFetchApp.fetch(sendUrl, {
    method: 'post',
    headers: {
      Authorization: 'Bearer ' + config.notionToken,
      'Notion-Version': NOTION_API_VERSION,
    },
    payload: { file: blob },
    muteHttpExceptions: true,
  });
  if (res.getResponseCode() < 200 || res.getResponseCode() >= 300) {
    throw new Error('Notion file_uploads/send エラー: HTTP ' + res.getResponseCode());
  }
  return uploadId;
}

/**
 * 共通 Notion / Drive ヘルパー
 */
function notionRequest_(config, path, method, payloadObj) {
  const url = NOTION_API_BASE + path;
  const options = {
    method: method || 'get',
    headers: {
      Authorization: 'Bearer ' + config.notionToken,
      'Notion-Version': NOTION_API_VERSION,
    },
    muteHttpExceptions: true,
  };
  if (payloadObj !== undefined) {
    options.contentType = 'application/json';
    options.payload = JSON.stringify(payloadObj);
  }
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) Utilities.sleep(800 * Math.pow(2, attempt - 1));
    const res = UrlFetchApp.fetch(url, options);
    const code = res.getResponseCode();
    const text = res.getContentText();
    if (code >= 200 && code < 300) return JSON.parse(text);
    lastErr = { code: code, text: text };
    if (code !== 429 && code < 500) break;
  }
  throw new Error(lastErr ? ('HTTP ' + lastErr.code + ': ' + lastErr.text.slice(0, 260)) : 'Notion APIエラー');
}

function fetchNotionDataSource_(config, dataSourceId) {
  return notionRequest_(config, '/data_sources/' + encodeURIComponent(dataSourceId), 'get');
}

function queryAllNotionDataSource_(config, dataSourceId, filterObj, maxItems) {
  const results = [];
  let cursor = null;
  const limit = maxItems || 200;
  do {
    const body = { page_size: 100 };
    if (filterObj) body.filter = filterObj;
    if (cursor) body.start_cursor = cursor;
    const res = notionRequest_(config, '/data_sources/' + encodeURIComponent(dataSourceId) + '/query', 'post', body);
    (res.results || []).forEach(function (p) { results.push(p); });
    cursor = res.has_more ? res.next_cursor : null;
  } while (cursor && results.length < limit);
  return results;
}

function extractNotionPlainText_(prop) {
  if (!prop) return '';
  if (prop.title) return prop.title.map(function (t) { return t.plain_text || ''; }).join('').trim();
  if (prop.rich_text) return prop.rich_text.map(function (t) { return t.plain_text || ''; }).join('').trim();
  return '';
}

function findNotionSitePageId_(config, siteName) {
  if (!siteName || !config.siteDataSourceId) return '';
  try {
    const res = notionRequest_(config, '/data_sources/' + encodeURIComponent(config.siteDataSourceId) + '/query', 'post', {
      page_size: 5,
      filter: { property: '工事名', title: { contains: siteName } },
    });
    return (res.results && res.results.length > 0) ? res.results[0].id : '';
  } catch (_) { return ''; }
}

function findNotionEmployeePageIds_(config, nameInput) {
  if (!nameInput || !config.employeeDataSourceId) return [];
  try {
    const res = notionRequest_(config, '/data_sources/' + encodeURIComponent(config.employeeDataSourceId) + '/query', 'post', {
      page_size: 5,
      filter: { property: '氏名', title: { contains: String(nameInput).trim() } },
    });
    return (res.results && res.results.length > 0) ? [res.results[0].id] : [];
  } catch (_) { return []; }
}

function getOrCreateSubFolder_(parentFolder, folderName) {
  const iter = parentFolder.getFoldersByName(folderName);
  return iter.hasNext() ? iter.next() : parentFolder.createFolder(folderName);
}

function splitTextChunks_(text, maxLen) {
  const s = String(text || '');
  const out = [];
  for (let i = 0; i < s.length; i += maxLen) out.push(s.slice(i, i + maxLen));
  return out;
}

function sanitizeText_(str, maxLen) {
  return String(str || '').replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, maxLen || 200);
}

function sanitizeFileName_(str) {
  return String(str || 'file').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 60);
}

/**
 * 個人専用URLマップ同期（GASエディタから手動実行）
 */
function syncMeetingAccessMap() {
  const config = getConfig_();
  if (!config.notionToken) throw new Error('NOTION_TOKEN が未設定です。');
  const baseUrl = config.frontendBaseUrl || 'https://nichiaioono1212.github.io/remote-meeting-gas/';
  const empRows = queryAllNotionDataSource_(config, config.employeeDataSourceId, {
    property: 'DX_Station有効',
    checkbox: { equals: true },
  }, 200);

  const rawExisting = PropertiesService.getScriptProperties().getProperty(ACCESS_MAP_PROP);
  const existingMap = rawExisting ? JSON.parse(rawExisting) : {};
  const nextMap = {};

  empRows.forEach(function (emp) {
    const p = emp.properties || {};
    const name = extractNotionPlainText_(p['氏名']) || '名称未設定';
    let key = extractNotionPlainText_(p['遠隔会議アクセスキー']) || extractNotionPlainText_(p['遠隔臨場アクセスキー']);
    if (!key) {
      const found = Object.keys(existingMap).find(function (k) { return existingMap[k].pageId === emp.id; });
      key = found || Utilities.getUuid().replace(/-/g, '').slice(0, 24);
    }
    nextMap[key] = { pageId: emp.id, name: name };
  });

  PropertiesService.getScriptProperties().setProperty(ACCESS_MAP_PROP, JSON.stringify(nextMap));
  Logger.log('MEETING_ACCESS_MAP 同期完了: ' + Object.keys(nextMap).length + '名');
}

/**
 * 診断用（GASエディタから手動実行）
 */
function diagnoseMeetingBackend() {
  const config = getConfig_();
  const res = handleTestConnection_(config);
  Logger.log(JSON.stringify(res, null, 2));
}
