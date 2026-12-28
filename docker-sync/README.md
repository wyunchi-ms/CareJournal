# CareJournal 单机 Docker 云同步版（Single-VM Edition）

只需一台普通的 Linux / macOS / Windows 虚拟机（1C1G 即可运行）+ Docker，即可完整运行：
- **CareJournal 云同步 API**（SQLite WAL + 本地分片文件系统，零外部数据库 / 对象存储依赖）
- **后端自托管二进制流式存储**（支持大体积 DICOM/PDF/影像直传、SHA-256 完整性校验、HTTP Range 断点续传）
- **内置网页版 CareJournal**（`/api/v1/app/`）与独立检查档案检索页（`/api/v1/records`）
- **内置 Swagger UI 交互式接口文档**（`/api/v1/docs` 与 `/api/v1/openapi.yaml`）

## 快速部署（3 步启动）

```bash
cd docker-sync
cp .env.example .env
```

编辑 `.env`，设置强密码与随机密钥（Linux/macOS 可直接生成）：

```bash
sed -i "s|change-me-to-a-strong-password-16chars|$(openssl rand -base64 24)|" .env
sed -i "s|change-me-to-a-random-secret-at-least-32-bytes-long|$(openssl rand -hex 32)|" .env
```

启动服务：

```bash
# 模式 A：局域网 / IP 直接访问（HTTP，端口默认 8787）
docker compose up -d --build

# 模式 B：自有域名自动申请 Let's Encrypt HTTPS 证书（需先在 .env 设置 DOMAIN=你的域名，放行 80/443）
docker compose --profile tls up -d --build
```

> 若你的 VM 无法访问 Docker Hub 下载 OHIF DICOM 阅片资源，可在 `.env` 中设置 `INCLUDE_OHIF=false` 再构建（仍保留完整 Web 应用与同步 API）。

## 访问地址

启动后（假设 VM 地址为 `http://<VM-IP>:8787` 或 `https://<你的域名>`）：

| 功能 | 地址 |
| --- | --- |
| 网页版 CareJournal | `http://<VM-IP>:8787/`（自动跳转 `/api/v1/app/`） |
| Swagger 交互式 API 文档 | `http://<VM-IP>:8787/api/v1/docs` |
| OpenAPI 3.0.3 规范文件 | `http://<VM-IP>:8787/api/v1/openapi.yaml` |
| 独立检查档案查询页 | `http://<VM-IP>:8787/api/v1/records` |
| 健康检查 | `http://<VM-IP>:8787/api/v1/health` |

手机/桌面客户端接入：在 CareJournal **设置 -> 云同步** 中填入：
- 服务器地址：`http://<VM-IP>:8787`（或 `https://<你的域名>`，**不要带 `/api/v1`**）
- 用户名 / 密码：`.env` 中的 `SYNC_USERNAME` / `SYNC_PASSWORD`

## 数据目录与备份

所有持久化数据全部保存在 Docker 卷 `carejournal_data`（容器内 `/data`）：
- `/data/carejournal.db`：SQLite WAL 日志、当前实体索引、附件元数据、检查记录索引
- `/data/blobs/<aa>/<bb>/<sha256>`：内容寻址附件原始文件（自动去重）
- `/data/entities/<kind>/<idHash>/<digest>.json`：实体 JSON 快照

一键备份示例：

```bash
docker run --rm -v docker-sync_carejournal_data:/data:ro -v "$PWD:/backup" alpine \
  tar czf /backup/carejournal-backup-$(date +%F).tar.gz -C /data .
```

## 附件地址暴露策略（存储无关示例）

本服务端支持通过环境变量灵活切换返回的上传/下载 URL 形式，验证客户端完全不依赖特定云存储：
- `BLOB_URL_MODE=relative` + `BLOB_AUTH_MODE=signed`（默认）：返回相对路径签名 URL `/api/v1/blobs/raw/<sha256>?exp=...&sig=...`（`auth: "none"`）
- `BLOB_URL_MODE=relative` + `BLOB_AUTH_MODE=bearer`：返回无签名参数的相对路径 `/api/v1/blobs/raw/<sha256>`（`auth: "bearer"`，客户端自动同源附带 Bearer Token）
- `PUBLIC_BLOB_BASE_URL=https://files.example.com`：可将附件流量指向独立域名/Nginx/CDN
