# 高血压模拟病人数字人智能体 · 部署说明

前后台分离架构：前端（`public/`）不含任何密钥；后端（`server.js`）代理大模型请求，密钥只保存在服务器环境变量中。
**同一套代码同时支持 Windows 10（开发机）与 Linux（生产服务器）**——`server.js` 已做跨平台适配（路径处理、行尾、BOM、进程退出）。

## 目录结构

```
hypertension-digitaltwin/
├── server.js          # 后端服务（Node.js 原生 http，零依赖，跨平台）
├── public/
│   ├── index.html     # 前端页面（无密钥）
│   └── digital_twin_*_512.png   # 三套 3D 数字人形象
├── certs/             # HTTPS 证书（PEM）。cert.pem + key.pem；不上传代码仓库
├── .env.example       # 环境变量模板
├── .gitignore
├── start.sh           # Linux 启动脚本
├── start.bat          # Windows 启动脚本（双击即可）
└── README.md
```

## 一、Windows 10 运行（开发 / 本机调试）

### 1. 准备环境

安装 **Node.js 18+**（官网 https://nodejs.org/ 下载 LTS 版，一路下一步）。安装后在命令行确认：

```bat
node -v          :: 应显示 v18 或更高
```

> 服务零依赖，**不需要** `npm install`。

### 2. 配置密钥（可选）

在项目目录执行：

```bat
cd /d D:\path\to\hypertension-digitaltwin
copy .env.example .env
```

用记事本打开 `.env`，填入 `DEEPSEEK_API_KEY=sk-你的密钥`。不配置密钥也可以运行，前端自动进入「本地规则模式」。

### 3. 启动

- **方式一（推荐）**：双击 `start.bat`
- **方式二**：命令行启动

```bat
cd /d D:\path\to\hypertension-digitaltwin
node server.js
:: 指定端口：
set PORT=8080 && node server.js
```

看到 `服务已启动` 后，浏览器打开 **http://localhost:3000**（或你指定的端口）。

> Windows 防火墙首次运行会弹窗询问，选择「允许访问」；局域网其他设备访问用 `http://本机IP:3000`。

### 4. 停止

在命令行窗口按 `Ctrl+C`，或直接关闭窗口。

### 5. 开发 / 上线切换

- 开发阶段在 Windows 上改 `public/index.html`、`server.js` 后，重启 `start.bat` 生效
- 上线时把**整个目录**拷到 Linux 服务器（`public/`、`server.js`、`start.sh`、`.env.example` 等，**不要带 `.env`**），按下方 Linux 步骤启动
- 两个平台共用同一份代码与接口，无需改动

## 二、Linux 服务器部署步骤

### 1. 准备环境

服务器需要 **Node.js 18+**（无需 npm install，服务零依赖）：

```bash
node -v          # 确认版本 >= 18
```

如未安装，以 Ubuntu/Debian 为例：

```bash
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs
```

### 2. 上传项目

```bash
# 把整个 hypertension-digitaltwin 目录上传到服务器，例如 /opt/hypertension-digitaltwin
scp -r hypertension-digitaltwin root@你的服务器IP:/opt/
```

### 3. 配置密钥

```bash
cd /opt/hypertension-digitaltwin
cp .env.example .env
vi .env
# 填写 DEEPSEEK_API_KEY=sk-你的真实密钥
# PORT=3000（默认；外网访问用 服务器IP:3000）
# HOST=0.0.0.0（监听所有网卡，外网可访问）
```

### 4. 启动服务

```bash
bash start.sh
# 或：node server.js
# 指定端口：PORT=8080 node server.js
```

看到以下输出即成功：

```
 监听地址: http://0.0.0.0:3000
 本机访问: http://localhost:3000
 大模型  : 已配置密钥（deepseek-chat）
```

### 5. 开放防火墙/安全组

外网访问需要在服务器防火墙和云厂商安全组中放行端口（默认 3000）：

```bash
# Ubuntu ufw
sudo ufw allow 3000/tcp
# CentOS firewalld
sudo firewall-cmd --permanent --add-port=3000/tcp && sudo firewall-cmd --reload
```

> **阿里云/腾讯云/华为云**：还需在控制台「安全组」入站规则中放行对应端口。

### 6. 验证外网访问

浏览器打开：`http://你的服务器IP:3000`

## 三、后台常驻（Linux 推荐 systemd）

```bash
sudo cat > /etc/systemd/system/hypertension-digitaltwin.service <<'EOF'
[Unit]
Description=Hypertension Digital Twin Agent
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/hypertension-digitaltwin
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=3
EnvironmentFile=/opt/hypertension-digitaltwin/.env

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now hypertension-digitaltwin
sudo systemctl status hypertension-digitaltwin
```

## 四、接口说明

| 接口 | 方法 | 说明 |
|---|---|---|
| `/` | GET | 前端页面 |
| `/api/health` | GET | 大模型连通性（返回 `{ok,llm,model}`，不含密钥） |
| `/api/chat` | POST | 大模型流式对话代理（SSE 透传），请求体 `{messages, temperature, max_tokens}` |
| `/api/chat/test` | GET | 同 `/api/health`（兼容旧调用） |

## 四.5、HTTPS 配置（浏览器麦克风必需）

浏览器的语音识别（Web Speech API）和麦克风权限**只允许在 `https://` 或 `http://localhost` 下使用**，`http://服务器IP` 会被浏览器拒绝。因此对外提供语音功能时请启用 HTTPS。

### 工作方式
- `server.js` 读取环境变量 `SSL_CERT` / `SSL_KEY`（PEM 证书与私钥路径，相对路径按项目根目录解析）→ 存在时以 **HTTPS** 启动主服务
- 未配置证书或证书加载失败 → 自动**回退为 HTTP**（给出提示，便于本地调试）
- HTTPS 模式下会额外监听 `HTTP_PORT`（默认 80），把 `http://` 请求 **301 重定向**到 `https://`（可用 `HTTP_REDIRECT=0` 关闭；Linux 下 80 端口需管理员权限，被占用只提示不影响 HTTPS）

### 配置示例（.env）
```env
PORT=3000
SSL_CERT=certs/cert.pem
SSL_KEY=certs/key.pem
HTTP_PORT=80
HTTP_REDIRECT=1
```

### 证书来源

**① 正式证书（外网部署推荐）—— 用 Let's Encrypt 免费申请：**
```bash
# 先用 certbot 签发（nginx 插件或 standalone 方式），证书通常在
#   /etc/letsencrypt/live/你的域名/fullchain.pem
#   /etc/letsencrypt/live/你的域名/privkey.pem
# 然后配置 .env 指向它们：
SSL_CERT=/etc/letsencrypt/live/你的域名/fullchain.pem
SSL_KEY=/etc/letsencrypt/live/你的域名/privkey.pem
```
> 需要你有可解析的域名；证书到期用 `certbot renew` 续签。

**② 自签名证书（仅内部/调试用，浏览器会提示“不安全”）：**
```bash
mkdir -p certs
openssl req -x509 -newkey rsa:2048 -nodes \
  -keyout certs/key.pem -out certs/cert.pem -days 365 \
  -subj "/CN=你的服务器IP" \
  -addext "subjectAltName=IP:你的服务器IP"
```
自签名证书在浏览器里需要手动点「继续访问」；语音麦克风在部分浏览器对自签名证书仍可能受限，**最稳妥是使用正式 HTTPS 证书**。

### 验证
```
https://localhost:3000/api/health   → {"ok":true,"llm":true,...}
http://localhost:3000/              → 301 重定向到 https://
```

## 五、安全说明

- 前端代码与浏览器中**不再包含任何 API Key**，密钥只存在于服务器 `.env` 或环境变量
- 后端对上游错误做了脱敏（不会回显密钥）
- 请求体限制 1MB；模型名由后端固定，前端不可指定（防注入）
- `.env` 已在 `.gitignore` 中，不会被提交
- 默认 HTTPS 由 Node 服务直接提供（`SSL_CERT` / `SSL_KEY`）；如需更完整的证书管理，也可放 Nginx 反向代理做 TLS 终止

## 六、病例库（5 套）

内置 3 套标准病例 + 2 套由教学案例整理：

| key | 名称 | 说明 |
|---|---|---|
| `basic` | 张建国 男 58 岁 | 高血压 2 级，间断服硝苯地平 |
| `advanced` | 李秀兰 女 62 岁 | 高血压 2 级 + 高血脂/轻度动脉硬化 |
| `severe` | 王志成 男 66 岁 | 高血圧 3 级 + 轻度心衰 |
| `teaching_a` | 张某某 男 58→60 岁 | **三段式连续病例**：依那普利→ACEI干咳→氯沙坦→依从性差→心衰急性加重；支持依从性教育分支（理想结局B） |
| `teaching_b` | 赵德明 男 68 岁 | 高血压 2 级 + 急性左心衰 + Ⅲ度房室传导阻滞 + 低钾 + 高尿酸 |

### 三段式连续病例（`teaching_a`）

`teaching_a` 是一套「层层递进」的连续病例，点击顶部病例下拉选择「教学案例A（三段式）」后，顶部会出现阶段进度条：

1. **第一阶段 · 依那普利起步**：停硝苯地平，启动依那普利 5mg qd（+二甲双胍维持）。正确方案 → 服药约3个月血压 132/82、UACR 58、eGFR 89。
2. **第二阶段 · ACEI 干咳 → 换氯沙坦**：出现咽痒、夜间干咳。识别为 ACEI 不良反应 → 停依那普利，换氯沙坦钾 50mg qd。**此阶段若做用药依从性教育（提示"坚持规律服药、不可自行停药、定期复查"）会记为已宣教**，影响结局。
3. **第三阶段 · 依从性差 → 心衰急性加重**：患者自行间断服药、年龄变为 60 岁，出现活动后气促、夜间不能平卧、下肢水肿（血压 168/98、BNP 680、UACR 128 等）。需制定降压+抗心衰+降糖综合方案。

- **分支结局**：阶段2 做过依从性教育 → 结局B（理想结局，避免心衰进展）；未做 → 结局A（可改进）。
- 每个阶段切换时自动更新：年龄、血压/心率、化验指标、症状标签、数字人神态、正在服用药物、主诉。

### 实训复盘模块

顶部工具栏「📋 实训复盘」按钮可打开复盘报告弹窗（Esc / 点遮罩关闭），基于整个实训过程自动生成：

- **综合评分（100分）**：阶段1正确25 + 阶段2识别干咳换ARB 35 + 依从性教育20 + 阶段3综合方案20
- **关键点评价**：是否识别 ACEI 干咳不良反应 / 是否正确更换 ARB（氯沙坦）/ 是否进行用药依从性健康教育 / 是否识别后期心衰、糖尿病肾病进展 / 是否避免禁忌不合理用药
- **实训过程记录**：进入阶段、提交用药、依从性教育的时间线
- **结局判定**：结局B（理想结局）或 结局A（可改进）
- **用药操作记录** 与 **指南知识点引用**

## 七、本地开发 / 测试

**Linux / Mac：**

```bash
# 无密钥（走本地规则模式）
PORT=3000 node server.js
curl http://localhost:3000/api/health

# 带密钥
DEEPSEEK_API_KEY=sk-xxx PORT=3000 node server.js
```

**Windows 10（cmd）：**

```bat
:: 无密钥
set PORT=3000 && node server.js
:: 带密钥
set DEEPSEEK_API_KEY=sk-xxx && set PORT=3000 && node server.js
:: 或直接双击 start.bat
```

> 注意：前端必须通过 `http://localhost:PORT` 访问，不能直接双击 `public/index.html`（file:// 下无法访问 `/api` 接口）。

## 八、跨平台注意事项

| 事项 | 处理 |
|---|---|
| 路径分隔符 | 代码统一用 `path.resolve` / `path.join`，URL 中的反斜杠与多余斜杠也能处理 |
| 静态文件大小写 | Windows 大小写不敏感，已做路径规范化与目录穿越防护 |
| `.env` 的 BOM | Windows 记事本保存的带 BOM 文件已兼容（自动去除） |
| 行尾 | `start.bat` 用 CRLF、`start.sh` 用 LF，可跨平台拷贝 |
| 进程退出 | 同时监听 `SIGINT`（Ctrl+C）/ `SIGTERM`（Linux 服务）/ `SIGBREAK`（Windows 关闭控制台），并强制断开长连接避免卡住 |
| 端口被占用 | 启动时给出中文提示，可用 `PORT=3001` 换端口 |

---

## 九、统一认证（UAA）接入

本系统已接入统一用户管理模块（UAA）作为 **OIDC 标准客户端**（PRD 5.x 模式 A）：

- 未登录访问 → 302 到 UAA `/oauth2/authorize`（带 `state` + PKCE `S256`）
- 回调 `/auth/callback`：code 换 token → **本地验签**（JWKS 缓存 1 小时，校验 `iss/aud`）→ 建本地会话
- 退出 `GET /auth/logout` → 跳 UAA `/oauth2/logout`（带 `id_token_hint`）实现单点登出
- 实现 `/auth/backchannel-logout` 接收 UAA 的登出通知

**配置（`.env`）**：
```env
UAA_ENABLED=1
UAA_ISSUER=https://localhost:4000
UAA_CLIENT_ID=hypertension-digitaltwin
UAA_CLIENT_SECRET=<在 UAA 管理后台注册应用时一次性获取>
UAA_REDIRECT_URI=auto
UAA_POST_LOGOUT_REDIRECT=auto
```

> **公网部署（IP 或域名访问）**：
> 1. 数字人：`UAA_ISSUER` 改成浏览器实际访问 UAA 的地址（如 `https://1.2.3.4:4000`）；`UAA_REDIRECT_URI=auto`、`UAA_POST_LOGOUT_REDIRECT=auto` 会按当前请求的 Host **自动生成**回调地址（本机 localhost、公网 IP、域名都能用）。也可以写死固定地址，但必须与 UAA 注册值完全一致。
> 2. UAA：`.env` 里设置 `UAA_EXTRA_REDIRECT_ORIGINS=https://1.2.3.4:3000,http://1.2.3.4:3000`（逗号分隔，精确到 `协议://主机:端口`），并同步把 `UAA_ISSUER` 改成公网地址。
> 3. 重启 UAA 与数字人，启动日志出现「额外回调来源: ...」即生效。
>
> 注意：`UAA_REDIRECT_URI` 若写固定值，协议必须与数字人实际监听的协议一致（默认 HTTPS 3000 端口）。自动模式下无需再关心协议端口。
> 本地自签名证书：数字人调 UAA（token/JWKS/userinfo）默认不校验证书（`UAA_TLS_VERIFY=0`）；生产设 `UAA_TLS_VERIFY=1` 并配置 `NODE_EXTRA_CA_CERTS` 指向 CA。

**启动顺序**：先启动 UAA（`uaa/`，默认 4000）→ 在 UAA 管理后台「应用接入」注册本应用（应用编码 `hypertension-digitaltwin`，回调 `http://localhost:3000/auth/callback`）→ 把 client_secret 填入 `.env` → 再启动本系统。

> 若设 `UAA_ENABLED=0` 可关闭统一认证（回退为免登录，仅用于本地调试）。
