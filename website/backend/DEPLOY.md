# 官网前后端一体服务部署文档（本地构建 + 上传包）

适用对象：**在本地构建前端**，把产物和后端源码打成 tar 包上传到服务器；服务器不拉 Git、不装前端依赖，只跑 Node 服务，nginx 终结 HTTPS。

## 1. 架构与路径

```
本地构建机                          服务器
----------                          ------
npm run site:build       --scp-->   /opt/novoterminal-site/
  -> website/frontend/dist/           ├── package.json（仅参考）
  -> website/backend/server.js        ├── website/frontend/dist/
  -> package.json                     └── website/backend/
                                          ├── server.js
                                          └── data/  ← 运行时生成，保留

公网 HTTPS -> nginx :443 -> 127.0.0.1:3000 (Node)
                              |-- 静态资源: website/frontend/dist/
                              |-- API: /api/visit、/api/download
                              |-- 日志页: /logs
                              `-- SQLite: website/backend/data/site-logs.db
```

关键约定：

- 前端构建产物：`website/frontend/dist/`，不入库，通过 tar 包上传。
- 后端源码：`website/backend/server.js`，零第三方依赖，Node 直接运行。
- 数据库：`website/backend/data/site-logs.db`，服务器运行时生成，**升级时不要覆盖**。
- 服务器不需要 `node_modules`，也不需要 Git 仓库。
- Node 必须绑定 `127.0.0.1`，不能直接对公网开放。
- 只有确认 Node 在可信 nginx 后面时，才设置 `SITE_TRUST_PROXY=1`。

## 2. 本地打包

在本地仓库根目录执行（Node `>=22.12`，推荐 24）：

```bash
cd /path/to/NovoTerminal

# 首次或依赖变更时安装构建依赖
npm ci

# 构建前端，产物生成在 website/frontend/dist/
npm run site:build
ls -la website/frontend/dist/index.html

# 打部署包（只含必要文件，不含 node_modules、数据库、源码目录）
PKG="novoterminal-site-$(date +%F-%H%M).tar.gz"
tar -czf "$PKG" \
  package.json \
  website/frontend/dist \
  website/backend/server.js

# 记录校验值
sha256sum "$PKG"
ls -lh "$PKG"
```

包内结构应为：

```
package.json
website/frontend/dist/index.html
website/frontend/dist/assets/...
website/frontend/dist/favicon.svg
website/backend/server.js
```

**不要把以下内容打进包**：`node_modules/`、`website/backend/data/`、`.git/`、`.env`。

## 3. 服务器准备

以 Ubuntu/Debian 为例，假定域名为 `site.example.com`。

```bash
# Node 需 >=22.12（node:sqlite 要求）
node --version

# 安装运行时依赖（不需要 git / npm 构建依赖）
apt update
apt install -y nginx curl certbot python3-certbot-nginx

# 建运行用户和目录
useradd -r -s /usr/sbin/nologin novosite
mkdir -p /opt/novoterminal-site /opt/releases
```

上传包到服务器：

```bash
scp novoterminal-site-*.tar.gz root@<服务器IP>:/opt/releases/
```

登录服务器后校验并解压：

```bash
cd /opt/releases
sha256sum novoterminal-site-<时间戳>.tar.gz

mkdir -p /opt/novoterminal-site
tar -xzf /opt/releases/novoterminal-site-<时间戳>.tar.gz -C /opt/novoterminal-site

ls -la /opt/novoterminal-site/website/frontend/dist/index.html
ls -la /opt/novoterminal-site/website/backend/server.js
```

> 解压不会创建 `website/backend/data/`，它会在服务首次启动时自动生成。升级时重复解压也不会删掉已有数据库。

## 4. 环境变量

生成强密码并写入仅 root 可读的环境文件：

```bash
openssl rand -base64 24
```

创建 `/etc/novoterminal-site.env`：

```env
SITE_HOST=127.0.0.1
SITE_PORT=3000
SITE_LOG_USER=admin
SITE_LOG_PASS=<上一步生成的强密码>
SITE_TRUST_PROXY=1
```

赋权：

```bash
chmod 600 /etc/novoterminal-site.env
```

> 若 Node 直连公网（不推荐），必须去掉 `SITE_TRUST_PROXY=1`，否则访客可伪造 `X-Forwarded-For`。

## 5. systemd 服务

确认 Node 实际路径：

```bash
command -v node
```

创建 `/etc/systemd/system/novoterminal-site.service`（把 `ExecStart` 中的 node 路径替换为上一步结果）：

```ini
[Unit]
Description=NovoTerminal site server
After=network.target

[Service]
Type=simple
User=novosite
WorkingDirectory=/opt/novoterminal-site
EnvironmentFile=/etc/novoterminal-site.env
ExecStart=/usr/bin/node --disable-warning=ExperimentalWarning /opt/novoterminal-site/website/backend/server.js
Restart=always
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

数据目录授权并启动：

```bash
mkdir -p /opt/novoterminal-site/website/backend/data
chown -R novosite:novosite /opt/novoterminal-site/website/backend/data

systemctl daemon-reload
systemctl enable --now novoterminal-site
systemctl status novoterminal-site
```

## 6. nginx 反代与 HTTPS

创建 `/etc/nginx/conf.d/novoterminal-site.conf`。`limit_req_zone` 必须放在 `http` 上下文（该文件被 nginx 包含在 `http` 中，所以写在最前面）。

```nginx
limit_req_zone $binary_remote_addr zone=site_api:10m rate=10r/s;
limit_req_zone $binary_remote_addr zone=site_login:10m rate=1r/s;

server {
    listen 80;
    server_name site.example.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl http2;
    server_name site.example.com;

    ssl_certificate     /etc/letsencrypt/live/site.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/site.example.com/privkey.pem;

    client_max_body_size 16k;

    location /api/ {
        limit_req zone=site_api burst=20 nodelay;
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 35s;
        proxy_send_timeout 35s;
    }

    location /logs {
        limit_req zone=site_login burst=10 nodelay;
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

申请证书并检查配置：

```bash
nginx -t
systemctl restart nginx
certbot --nginx -d site.example.com
systemctl reload nginx
```

防火墙只放行 80/443，不要放行 3000：

```bash
ufw allow 80/tcp
ufw allow 443/tcp
ufw enable
```

## 7. 验证

```bash
# 首页
curl -I https://site.example.com/

# 日志页（替换为实际密码），应返回 200
curl -u admin:<密码> -o /dev/null -w '%{http_code}\n' https://site.example.com/logs

# 打点接口，应返回 204
curl -X POST -H 'Content-Type: application/json' -d '{}' \
  -o /dev/null -w '%{http_code}\n' https://site.example.com/api/visit
```

从外部浏览器访问首页后，检查数据库里的 IP 是真实访客 IP，而不是 `127.0.0.1`：

```bash
node --disable-warning=ExperimentalWarning -e \
  "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync('/opt/novoterminal-site/website/backend/data/site-logs.db');console.log(d.prepare('SELECT id,ip,browser,created_at FROM visits ORDER BY id DESC LIMIT 5').all());d.close();"
```

检查服务日志：

```bash
journalctl -u novoterminal-site -f
```

## 8. 备份与清理

创建 `/usr/local/bin/novoterminal-site-backup.sh`：

```bash
#!/usr/bin/env bash
set -euo pipefail
DB=/opt/novoterminal-site/website/backend/data/site-logs.db
DEST=/var/backups/novoterminal-site
mkdir -p "$DEST"
node --disable-warning=ExperimentalWarning -e \
  "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync('$DB');d.exec('PRAGMA wal_checkpoint(TRUNCATE)');d.close();"
cp "$DB" "$DEST/site-logs-$(date +%F).db"
find "$DEST" -name 'site-logs-*.db' -mtime +30 -delete
```

赋权并加定时任务（每天 03:00 备份，可选清理 90 天前记录）：

```bash
chmod +x /usr/local/bin/novoterminal-site-backup.sh
crontab -e
```

加入：

```cron
0 3 * * * /usr/local/bin/novoterminal-site-backup.sh
0 4 * * * node --disable-warning=ExperimentalWarning -e "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync('/opt/novoterminal-site/website/backend/data/site-logs.db');d.prepare(\"DELETE FROM visits WHERE created_at < datetime('now','-90 days')\").run();d.prepare(\"DELETE FROM downloads WHERE created_at < datetime('now','-90 days')\").run();d.close();"
```

> 清理行是可选策略；若需要长期保留原始日志，删掉第二条 cron 即可。

## 9. 更新发布流程

后续每次更新：

```bash
# 本地
cd /path/to/NovoTerminal
npm ci                    # 依赖没变可跳过
npm run site:build
PKG="novoterminal-site-$(date +%F-%H%M).tar.gz"
tar -czf "$PKG" package.json website/frontend/dist website/backend/server.js
sha256sum "$PKG"
scp "$PKG" root@<服务器IP>:/opt/releases/

# 服务器
systemctl stop novoterminal-site
tar -xzf /opt/releases/<新包>.tar.gz -C /opt/novoterminal-site
systemctl start novoterminal-site
systemctl status novoterminal-site
```

前端产物会覆盖 `website/frontend/dist/`，`website/backend/data/` 不在包内，数据库不受影响。

**保留最近一个可用的 tar 包**，用于回滚。

## 10. 回滚

服务器保留旧包时：

```bash
systemctl stop novoterminal-site
tar -xzf /opt/releases/<上一个正常包>.tar.gz -C /opt/novoterminal-site
systemctl start novoterminal-site
```

数据库不随代码回滚；如确需恢复，用 `/var/backups/novoterminal-site/` 下的备份覆盖 `website/backend/data/site-logs.db`（先停服务）。

## 11. 安全边界提醒

- Basic Auth 只在 HTTPS 下使用；不要开 HTTP 明文访问日志页。
- `SITE_TRUST_PROXY=1` 只能在 Node 绑定 `127.0.0.1` 且 nginx 正确设置 `X-Forwarded-For` 时开启。
- Origin 校验只防浏览器跨站请求，不是鉴权；不要把它当成访问控制。
- 大规模流量冲击由 nginx 限流、CDN/WAF 承担，Node 层只做兜底。
- 环境文件、数据库、dist 产物都不要提交到 Git；它们均已被 `.gitignore` 覆盖。
- 本地打包前建议先提交当前未提交改动，保证包内容与仓库记录一致：
  ```bash
  git add AGENTS.md website/backend/server.js website/frontend/vite.config.mjs website/backend/DEPLOY.md
  git commit -m "fix: 调整官网产物路径并加固后台"
  git push origin develop
  ```
  这一步不是服务器运行前提，但便于追溯版本。
