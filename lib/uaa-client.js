'use strict';
/**
 * 高血压数字人智能体 · UAA 接入层（OIDC 标准 OAuth2.1 授权码 + PKCE 客户端）
 * 按 PRD 第 5 章「四种对接模式」——模式 A 标准 OIDC 客户端 + 本地验签
 *
 * 关键约定（PRD 5.1 五条硬性约定）：
 *   1) 账号数据只有一份在 UAA（业务系统不建密码字段、不做本地登录页）
 *   2) 用户唯一标识只用 sub（业务表 user_id 存 sub）
 *   3) 本地验签不逐次回源（JWKS 缓存 1 小时，UAA 故障时已登录用户仍可访问）
 *   4) 登出双向生效（业务退出跳 UAA 登出端点；UAA 退出走 back-channel 回调）
 *   5) 只走标准端点
 *
 * 本地用内存会话（生产可落 Redis）；令牌不落日志、不放 Cookie（放 HttpOnly 会话 cookie 存 SID）
 */
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { URL } = require('url');

/* ---------------- 配置（延迟读取：确保 .env 已加载） ---------------- */
function readCfg() {
  return {
    issuer: (process.env.UAA_ISSUER || 'http://localhost:4000').replace(/\/+$/, ''),
    clientId: process.env.UAA_CLIENT_ID || 'hypertension-digitaltwin',
    clientSecret: process.env.UAA_CLIENT_SECRET || '',
    // 回调地址：可配置固定值；留空（或设为 auto）则按「当前请求的 Host」自动适配（公网 IP / 域名 / localhost 都能用）
    redirectUri: process.env.UAA_REDIRECT_URI && process.env.UAA_REDIRECT_URI !== 'auto' ? process.env.UAA_REDIRECT_URI : '',
    postLogoutRedirect: process.env.UAA_POST_LOGOUT_REDIRECT && process.env.UAA_POST_LOGOUT_REDIRECT !== 'auto' ? process.env.UAA_POST_LOGOUT_REDIRECT : '',
    autoRedirect: !process.env.UAA_REDIRECT_URI || process.env.UAA_REDIRECT_URI === 'auto',
    scope: 'openid profile',
    enabled: String(process.env.UAA_ENABLED || '1') !== '0',
    jwksCacheMs: 60 * 60 * 1000,     // 1 小时
    sessionCookie: 'dt_sid'
  };
}
/* cfg 对象暴露为 getter，任何属性访问时读取最新 env */
const cfg = new Proxy({}, { get: (_t, k) => readCfg()[k] });

/* ---------------- 本地状态 ---------------- */
const pendingStates = new Map();   // state -> { code_verifier, next, exp }
const sessions = new Map();        // sid -> { sub, name, roles, appRoles, accessToken, idToken, refreshToken, exp, ... }
let jwksCache = { keys: [], fetchedAt: 0 };

/* ---------------- 工具 ---------------- */
function httpJson(method, urlStr, body, headers) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const isHttps = u.protocol === 'https:';
    const mod = isHttps ? https : http;
    const payload = body ? (typeof body === 'string' ? body : JSON.stringify(body)) : null;
    const req = mod.request({
      hostname: u.hostname, port: u.port || (isHttps ? 443 : 80), path: u.pathname + u.search, method,
      headers: Object.assign({ 'Accept': 'application/json' }, payload ? { 'Content-Type': typeof body === 'string' ? 'application/x-www-form-urlencoded' : 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}, headers || {}),
      timeout: 10000,
      // 本地/内网自签名证书：默认允许（生产可设 UAA_TLS_VERIFY=1 强制校验证书）
      rejectUnauthorized: String(process.env.UAA_TLS_VERIFY || '0') === '1'
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (e) {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    if (payload) req.write(payload);
    req.end();
  });
}

/* base64url */
function b64url(buf) { return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function b64urlDecode(s) {
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  return Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64');
}

/* ---------------- PKCE + state ---------------- */
/* 计算本次登录使用的 redirect_uri：
 *   - .env 里配了固定值（UAA_REDIRECT_URI 不是 auto/空）→ 用固定值
 *   - 配成 auto / 留空 → 按「当前请求的 origin」自动生成（公网 IP / 域名 / localhost 都能用）
 */
function resolveRedirectUri(originBase) {
  if (!cfg.autoRedirect) return cfg.redirectUri;
  if (originBase) return originBase.replace(/\/+$/, '') + '/auth/callback';
  return cfg.redirectUri || '';
}
function resolvePostLogoutRedirect(originBase, explicit) {
  if (explicit && explicit !== 'auto') return explicit;
  if (!cfg.autoRedirect) return cfg.postLogoutRedirect;
  if (originBase) return originBase.replace(/\/+$/, '') + '/logged-out';
  return cfg.postLogoutRedirect || '';
}
function createAuthRequest(nextPath, originBase) {
  const state = crypto.randomBytes(16).toString('hex');
  const nonce = crypto.randomBytes(16).toString('hex');
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  const redirectUri = resolveRedirectUri(originBase);
  pendingStates.set(state, { code_verifier: codeVerifier, nonce, next: nextPath || '/', redirect_uri: redirectUri, origin: originBase || '', exp: Date.now() + 10 * 60 * 1000 });
  const q = new URLSearchParams({
    client_id: cfg.clientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    scope: cfg.scope,
    state,
    nonce,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256'
  });
  return { authorizeUrl: cfg.issuer + '/oauth2/authorize?' + q.toString(), state };
}

/* 清理过期 state */
function cleanupStates() {
  const now = Date.now();
  for (const [k, v] of pendingStates) if (v.exp < now) pendingStates.delete(k);
}

/* 用 code 换令牌（redirect_uri 必须与发起授权时一致：取发起时存下的值） */
async function exchangeCode(code, codeVerifier, redirectUri) {
  const basic = Buffer.from(cfg.clientId + ':' + cfg.clientSecret).toString('base64');
  const body = new URLSearchParams({
    grant_type: 'authorization_code', code, redirect_uri: redirectUri || cfg.redirectUri, code_verifier: codeVerifier
  }).toString();
  const r = await httpJson('POST', cfg.issuer + '/oauth2/token', body, { 'Authorization': 'Basic ' + basic, 'Content-Type': 'application/x-www-form-urlencoded' });
  if (r.status !== 200 || !r.json || !r.json.access_token) {
    throw new Error('token exchange failed: ' + r.status + ' ' + (r.text || '').slice(0, 100));
  }
  return r.json;
}

/* 用 refresh 换新令牌 */
async function refreshTokens(refreshToken) {
  const basic = Buffer.from(cfg.clientId + ':' + cfg.clientSecret).toString('base64');
  const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }).toString();
  const r = await httpJson('POST', cfg.issuer + '/oauth2/token', body, { 'Authorization': 'Basic ' + basic, 'Content-Type': 'application/x-www-form-urlencoded' });
  if (r.status !== 200 || !r.json || !r.json.access_token) throw new Error('refresh failed: ' + r.status);
  return r.json;
}

/* ---------------- JWKS 缓存 ---------------- */
async function getJwks(force) {
  if (!force && jwksCache.keys.length && (Date.now() - jwksCache.fetchedAt < cfg.jwksCacheMs)) return jwksCache.keys;
  const r = await httpJson('GET', cfg.issuer + '/oauth2/jwks');
  if (r.status === 200 && r.json && Array.isArray(r.json.keys)) {
    jwksCache = { keys: r.json.keys, fetchedAt: Date.now() };
    return jwksCache.keys;
  }
  throw new Error('jwks fetch failed: ' + r.status);
}

/* 把 JWK 转 PEM（用 Node crypto.createPublicKey 接受 jwk 对象） */
function jwkToKey(jwk) {
  return crypto.createPublicKey({ key: jwk, format: 'jwk' });
}

/* ---------------- 本地验签 JWT（PRD 5.5 顺序） ---------------- */
async function verifyAccessToken(token, opts) {
  const o = opts || {};
  let dec;
  try {
    const parts = String(token || '').split('.');
    if (parts.length !== 3) return { valid: false, error: 'invalid_token' };
    dec = { header: JSON.parse(b64urlDecode(parts[0]).toString('utf8')), payload: JSON.parse(b64urlDecode(parts[1]).toString('utf8')), sigPart: parts[2], signingInput: parts[0] + '.' + parts[1] };
  } catch (e) { return { valid: false, error: 'invalid_token' }; }

  // 仅接受 RS256，显式拒绝 none / HS256
  if (!dec.header || dec.header.alg !== 'RS256') return { valid: false, error: 'invalid_alg' };
  // 1) 取 kid 找公钥
  let keys;
  try { keys = await getJwks(); } catch (e) {
    // JWKS 拉取失败：如果本地已有缓存则用缓存
    if (!jwksCache.keys.length) return { valid: false, error: 'jwks_unavailable' };
    keys = jwksCache.keys;
  }
  let jwk = keys.find(k => k.kid === dec.header.kid);
  if (!jwk) {
    // 缓存未命中 → 刷新一次 JWKS（覆盖公钥轮换）
    try { keys = await getJwks(true); jwk = keys.find(k => k.kid === dec.header.kid); } catch (e) {}
    if (!jwk) return { valid: false, error: 'invalid_token' };
  }
  // 2) 验签
  try {
    const pub = jwkToKey(jwk);
    const sig = Buffer.from(dec.sigPart.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    const ok = crypto.verify('RSA-SHA256', Buffer.from(dec.signingInput), pub, sig);
    if (!ok) return { valid: false, error: 'invalid_token' };
  } catch (e) { return { valid: false, error: 'invalid_token' }; }
  // 3) 时间校验（允许 60 秒偏差）
  const now = Math.floor(Date.now() / 1000);
  const p = dec.payload;
  if (p.exp && now > p.exp + 60) return { valid: false, error: 'token_expired' };
  if (p.nbf && now + 60 < p.nbf) return { valid: false, error: 'invalid_token' };
  if (p.iat && p.iat > now + 60 + 300) return { valid: false, error: 'invalid_token' };
  // 4) iss / aud
  if (p.iss !== cfg.issuer) return { valid: false, error: 'invalid_token' };
  const aud = Array.isArray(p.aud) ? p.aud : [p.aud];
  if (!aud.includes(cfg.clientId)) return { valid: false, error: 'invalid_token' };

  // 5) 降级复核：验签失败但未过期 → 调 introspect 一次（这里已在上面验签成功，不需要）
  return { valid: true, payload: p, header: dec.header };
}

/* ---------------- 会话 ---------------- */
function createSession(tokenSet, payload, userinfo) {
  const sid = crypto.randomBytes(24).toString('hex');
  const now = Date.now();
  const sess = {
    sid,
    sub: payload.sub,
    name: (userinfo && userinfo.name) || payload.name || payload.preferred_username || '',
    username: payload.preferred_username || '',
    roles: payload.roles || [],
    appRoles: payload.app_roles || [],
    accessToken: tokenSet.access_token,
    idToken: tokenSet.id_token || '',
    refreshToken: tokenSet.refresh_token || '',
    accessExp: now + ((tokenSet.expires_in || 900) * 1000),
    createdAt: now,
    lastActiveAt: now
  };
  sessions.set(sid, sess);
  return sess;
}

function getSession(sid) {
  if (!sid) return null;
  const s = sessions.get(sid);
  if (!s) return null;
  // 会话绝对时长 8 小时 / 空闲 30 分钟
  const now = Date.now();
  if (now - s.createdAt > 8 * 3600 * 1000 || now - s.lastActiveAt > 30 * 60 * 1000) {
    sessions.delete(sid);
    return null;
  }
  s.lastActiveAt = now;
  return s;
}

function revokeSession(sid) { sessions.delete(sid); }

/** 仅按 sub 撤销（用于 back-channel logout） */
function revokeSessionsBySub(sub) {
  let n = 0;
  for (const [sid, s] of sessions) {
    if (s.sub === sub) { sessions.delete(sid); n++; }
  }
  return n;
}

/* 取会话中的令牌（若过期则用 refresh 换新；失败返回 null） */
async function getValidAccessToken(sess) {
  if (!sess) return null;
  if (sess.accessExp - Date.now() > 30 * 1000) return sess.accessToken;
  if (!sess.refreshToken) return sess.accessToken;
  try {
    const t = await refreshTokens(sess.refreshToken);
    const dec = JSON.parse(b64urlDecode(t.access_token.split('.')[1]).toString('utf8'));
    sess.accessToken = t.access_token;
    sess.refreshToken = t.refresh_token || sess.refreshToken;
    sess.accessExp = Date.now() + ((t.expires_in || 900) * 1000);
    if (t.id_token) sess.idToken = t.id_token;
    if (dec) { sess.roles = dec.roles || sess.roles; sess.appRoles = dec.app_roles || sess.appRoles; }
    return sess.accessToken;
  } catch (e) {
    console.warn('[uaa-client] refresh 失败：', e.message);
    return null;
  }
}

/* 退出：跳 UAA 登出端点（带 id_token_hint + post_logout_redirect_uri） */
function logoutUrl(idToken, postRedirect, originBase) {
  const q = new URLSearchParams();
  if (idToken) q.set('id_token_hint', idToken);
  q.set('post_logout_redirect_uri', resolvePostLogoutRedirect(originBase, postRedirect));
  return cfg.issuer + '/oauth2/logout?' + q.toString();
}

module.exports = {
  cfg, createAuthRequest, cleanupStates, exchangeCode, refreshTokens, getJwks,
  verifyAccessToken, createSession, getSession, revokeSession, revokeSessionsBySub,
  getValidAccessToken, logoutUrl, pendingStates, sessions,
  resolveRedirectUri, resolvePostLogoutRedirect,
  b64urlDecode
};
