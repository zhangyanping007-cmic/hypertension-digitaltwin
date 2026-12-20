#!/usr/bin/env node
/**
 * 高血压模拟病人数字人智能体 · 后端服务
 * 零依赖 Node.js 服务：静态托管前端 + 代理 DeepSeek（密钥只存在后端环境变量中）
 *
 * 启动（HTTPS）：
 *   在 .env 或环境变量配置 SSL_CERT / SSL_KEY（PEM 证书与私钥路径）后：
 *   DEEPSEEK_API_KEY=sk-xxx PORT=3443 node server.js
 *   或使用 .env 文件：node server.js（自动读取同目录 .env）
 *   未配置证书时自动回退为 HTTP（便于本地调试）。
 *   HTTPS 同时会启动 HTTP 跳转服务（HTTP_PORT，默认 80），将 http 访问 301 重定向到 https。
 *   浏览器麦克风（Web Speech API）仅在 https:// 或 localhost 下可用。
 *
 * 接口：
 *   GET  /api/health      大模型连接状态（不返回任何密钥信息）
 *   POST /api/chat        DeepSeek 流式对话代理（SSE 透传）
 *   POST /api/chat/test   连通性探测
 * 静态：GET / 及 /public 下文件
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const https = require('https');
const { URL } = require('url');

/* ---------------- 加载 .env（零依赖简易解析） ---------------- */
function loadDotEnv(file) {
  try {
    if (!fs.existsSync(file)) return;
    // 统一处理 BOM（Windows 记事本保存的 UTF-8 带 BOM）与 CRLF
    const content = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    content.split(/\r?\n/).forEach((line) => {
      const s = line.trim();
      if (!s || s.startsWith('#')) return;
      const eq = s.indexOf('=');
      if (eq <= 0) return;
      const key = s.slice(0, eq).trim();
      let val = s.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!(key in process.env)) process.env[key] = val;
    });
  } catch (e) {
    console.warn('[env] 读取 .env 失败：', e.message);
  }
}
loadDotEnv(path.join(__dirname, '.env'));

/* ---------------- 配置 ---------------- */
const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '0.0.0.0';              // 监听所有网卡，外网可访问
const DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY || '';
const DEEPSEEK_BASE = (process.env.DEEPSEEK_BASE || 'https://api.deepseek.com').replace(/\/+$/, '');
const DEEPSEEK_MODEL = process.env.DEEPSEEK_MODEL || 'deepseek-chat';
const MAX_BODY = 1024 * 1024;                             // 1MB 请求体上限
const PUBLIC_DIR = path.join(__dirname, 'public');
/* HTTPS 配置：SSL_CERT / SSL_KEY 为 PEM 证书与私钥路径（相对路径按项目根目录解析） */
const SSL_CERT = process.env.SSL_CERT || '';
const SSL_KEY = process.env.SSL_KEY || '';
const HTTP_PORT = parseInt(process.env.HTTP_PORT || '80', 10);   // HTTP→HTTPS 跳转端口（0 表示不启用跳转）
const HTTP_REDIRECT = String(process.env.HTTP_REDIRECT || '1') !== '0';
const _resolve = (p) => (path.isAbsolute(p) ? p : path.join(__dirname, p));

/* ---------------- 工具 ---------------- */
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('REQUEST_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/* 错误脱敏：绝不回显 key */
function sanitizeError(msg) {
  let out = String(msg || '未知错误');
  if (DEEPSEEK_API_KEY) out = out.split(DEEPSEEK_API_KEY).join('***');
  out = out.replace(/sk-[A-Za-z0-9_-]{6,}/g, 'sk-***');
  return out.slice(0, 300);
}

/* 通过 https 请求 DeepSeek，返回 Promise<{status, headers, stream}> */
function requestDeepSeek(method, pathname, bodyObj) {
  return new Promise((resolve, reject) => {
    const payload = bodyObj ? JSON.stringify(bodyObj) : null;
    const target = new URL(DEEPSEEK_BASE + pathname);
    const req = https.request({
      hostname: target.hostname,
      port: target.port || 443,
      path: target.pathname + target.search,
      method,
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + DEEPSEEK_API_KEY,
        'Accept': bodyObj && bodyObj.stream ? 'text/event-stream' : 'application/json',
        ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {})
      },
      timeout: 60000
    }, (resp) => resolve(resp));
    req.on('timeout', () => { req.destroy(new Error('DeepSeek 请求超时')); });
    req.on('error', (e) => reject(e));
    if (payload) req.write(payload);
    req.end();
  });
}

/* ---------------- /api/health ---------------- */
async function handleHealth(res) {
  if (!DEEPSEEK_API_KEY) {
    return sendJson(res, 200, { ok: false, llm: false, reason: 'no-key', model: DEEPSEEK_MODEL });
  }
  try {
    const resp = await requestDeepSeek('POST', '/chat/completions', {
      model: DEEPSEEK_MODEL,
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 1,
      temperature: 0,
      stream: false
    });
    if (resp.statusCode >= 200 && resp.statusCode < 300) {
      resp.resume();
      return sendJson(res, 200, { ok: true, llm: true, model: DEEPSEEK_MODEL });
    }
    let txt = '';
    resp.on('data', (c) => txt += c);
    resp.on('end', () => {
      let detail = '';
      try { detail = (JSON.parse(txt).error || {}).message || ''; } catch (e) { detail = txt; }
      return sendJson(res, 200, { ok: false, llm: false, reason: 'upstream-' + resp.statusCode, detail: sanitizeError(detail), model: DEEPSEEK_MODEL });
    });
  } catch (e) {
    return sendJson(res, 200, { ok: false, llm: false, reason: 'network', detail: sanitizeError(e.message), model: DEEPSEEK_MODEL });
  }
}

/* ---------------- /api/chat（流式 SSE 透传） ---------------- */
async function handleChat(req, res) {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method Not Allowed' });
  if (!DEEPSEEK_API_KEY) return sendJson(res, 503, { error: 'no-key', message: '后端未配置 DEEPSEEK_API_KEY' });

  let body;
  try {
    const raw = await readBody(req, MAX_BODY);
    body = JSON.parse(raw || '{}');
  } catch (e) {
    if (e.message === 'REQUEST_TOO_LARGE') return sendJson(res, 413, { error: 'too-large' });
    return sendJson(res, 400, { error: 'bad-json' });
  }

  const messages = Array.isArray(body.messages) ? body.messages : null;
  if (!messages || !messages.length) return sendJson(res, 400, { error: 'messages required' });

  // 限制参数范围，模型名由后端决定（防注入）
  const payload = {
    model: DEEPSEEK_MODEL,
    messages: messages.map((m) => ({
      role: ['system', 'user', 'assistant'].includes(m.role) ? m.role : 'user',
      content: String(m.content == null ? '' : m.content).slice(0, 20000)
    })),
    temperature: typeof body.temperature === 'number' ? Math.min(1.5, Math.max(0, body.temperature)) : 0.85,
    max_tokens: typeof body.max_tokens === 'number' ? Math.min(2000, Math.max(1, body.max_tokens)) : 600,
    stream: true
  };

  try {
    const upstream = await requestDeepSeek('POST', '/chat/completions', payload);
    if (upstream.statusCode >= 400) {
      let txt = '';
      upstream.on('data', (c) => txt += c);
      upstream.on('end', () => {
        let detail = '';
        try { detail = (JSON.parse(txt).error || {}).message || ''; } catch (e) { detail = txt; }
        sendJson(res, 502, { error: 'upstream-' + upstream.statusCode, detail: sanitizeError(detail) });
      });
      return;
    }
    // SSE 透传
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    upstream.pipe(res);
    upstream.on('error', () => { try { res.end(); } catch (e) {} });
  } catch (e) {
    return sendJson(res, 502, { error: 'network', detail: sanitizeError(e.message) });
  }
}

/* ---------------- 静态文件 ---------------- */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2'
};

function serveStatic(req, res) {
  let urlPath;
  try { urlPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname); }
  catch (e) { return sendJson(res, 400, { error: 'bad-url' }); }
  if (urlPath === '/') urlPath = '/index.html';

  // 统一把 URL 分隔符转为本地分隔符，并防止目录穿越（Windows 下大小写不敏感，用 resolve 后比较）
  const rel = urlPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const filePath = path.resolve(PUBLIC_DIR, rel);
  const base = path.resolve(PUBLIC_DIR);
  const cmpPath = process.platform === 'win32' ? filePath.toLowerCase() : filePath;
  const cmpBase = process.platform === 'win32' ? base.toLowerCase() : base;
  if (cmpPath !== cmpBase && !cmpPath.startsWith(cmpBase + path.sep)) {
    return sendJson(res, 403, { error: 'forbidden' });
  }

  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404 Not Found');
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600'
    });
    fs.createReadStream(filePath).pipe(res);
  });
}

/* ---------------- 应用请求处理（HTTP / HTTPS 共用） ---------------- */
function handleRequest(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;

  if (p === '/api/health') return handleHealth(res);
  if (p === '/api/chat') return handleChat(req, res);
  if (p === '/api/chat/test') return handleHealth(res);   // 兼容旧的"测试连接"

  if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res);
  return sendJson(res, 405, { error: 'Method Not Allowed' });
}

/* ---------------- 选择 HTTPS 或 HTTP ---------------- */
let useHttps = false;
let certFailed = false;
let server;
if (SSL_CERT && SSL_KEY) {
  try {
    const tlsOptions = {
      cert: fs.readFileSync(_resolve(SSL_CERT)),
      key: fs.readFileSync(_resolve(SSL_KEY))
    };
    server = https.createServer(tlsOptions, handleRequest);
    useHttps = true;
  } catch (e) {
    certFailed = true;
    console.error('[HTTPS 证书加载失败] ' + e.message + '（将回退为 HTTP，请检查 SSL_CERT / SSL_KEY 路径）');
    server = http.createServer(handleRequest);
  }
} else {
  server = http.createServer(handleRequest);
}

function onListenError(err) {
  if (err && err.code === 'EADDRINUSE') {
    console.error('[启动失败] 端口 ' + PORT + ' 已被占用。请换一个端口（例如 PORT=3001）或关闭占用该端口的程序。');
  } else if (err && err.code === 'EACCES') {
    console.error('[启动失败] 没有权限监听端口 ' + PORT + '（请改用 1024 以上端口，或用管理员权限运行）。');
  } else {
    console.error('[启动失败] ' + (err && err.message ? err.message : err));
  }
  process.exit(1);
}
server.on('error', onListenError);

const proto = useHttps ? 'https' : 'http';
server.listen(PORT, HOST, () => {
  console.log('====================================================');
  console.log(' 高血压模拟病人数字人智能体 · 服务已启动');
  console.log(' 运行平台: ' + process.platform + ' / Node ' + process.version);
  console.log(' 协议    : ' + (useHttps ? 'HTTPS（已启用 TLS）' : (certFailed ? 'HTTP（证书加载失败已回退，麦克风功能需要 HTTPS）' : 'HTTP（未配置 SSL_CERT / SSL_KEY，麦克风功能需要 HTTPS）')));
  console.log(' 监听地址: ' + proto + '://' + HOST + ':' + PORT);
  console.log(' 本机访问: ' + proto + '://localhost:' + PORT);
  console.log(' 大模型  : ' + (DEEPSEEK_API_KEY ? '已配置密钥（' + DEEPSEEK_MODEL + '）' : '未配置 DEEPSEEK_API_KEY，前端将使用本地规则模式'));
  console.log('====================================================');
});

/* ---------------- HTTP → HTTPS 301 跳转（HTTPS 模式且允许跳转时） ---------------- */
let httpRedirectServer = null;
if (useHttps && HTTP_REDIRECT && HTTP_PORT > 0 && HTTP_PORT !== PORT) {
  httpRedirectServer = http.createServer((req, res) => {
    let host = req.headers.host || '';
    // 去掉端口，换成 HTTPS 端口
    host = host.replace(/:\d+$/, '');
    const target = 'https://' + host + ':' + PORT + (req.url || '/');
    res.writeHead(301, { 'Location': target, 'Content-Length': 0 });
    res.end();
  });
  httpRedirectServer.on('error', (err) => {
    // 端口 80 常常需要管理员权限/被占用：不影响 HTTPS 主服务，仅提示
    console.warn('[提示] HTTP 跳转端口 ' + HTTP_PORT + ' 未能监听（' + (err.code || err.message) + '），http 访问需手动改为 https://');
  });
  httpRedirectServer.listen(HTTP_PORT, HOST, () => {
    console.log(' HTTP 跳转: http://*:' + HTTP_PORT + ' → https://*:' + PORT + '（301 重定向）');
  });
}

/* 跨平台优雅退出：Windows 下 Ctrl+C 触发 SIGINT、关闭控制台触发 SIGBREAK；Linux 用 SIGTERM */
let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('\n收到 ' + signal + '，正在关闭服务…');
  try { if (httpRedirectServer) httpRedirectServer.close(); } catch (e) {}
  try { server.close(() => process.exit(0)); } catch (e) {}
  // keep-alive 长连接可能让 close 迟迟不返回：主动断开并设置兜底超时
  if (typeof server.closeAllConnections === 'function') {
    try { server.closeAllConnections(); } catch (e) {}
  } else if (typeof server.closeIdleConnections === 'function') {
    try { server.closeIdleConnections(); } catch (e) {}
  }
  setTimeout(() => process.exit(0), 1500).unref();
}
['SIGINT', 'SIGTERM', 'SIGBREAK'].forEach((sig) => {
  try { process.on(sig, () => shutdown(sig)); } catch (e) { /* Windows 不支持 SIGTERM 时忽略 */ }
});
