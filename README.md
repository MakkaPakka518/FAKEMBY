# FAKEMBY

把 MacCMS 资源站（默认 czzy / `api.changzhang.tv`）转成兼容 Emby API 的「假 Emby」，
添加到 Infuse / VidHub / SenPlayer / Rex 等支持 Emby 的播放器里浏览和播放。
零 npm 依赖，Node ≥22.5 即可运行（`server.js` + `updater.js` + 内置 `node:sqlite`）。

主要能力：本地 SQLite 全量/增量同步、增量断点续跑、定期全量删除对账、元数据变更更新、
FTS5 中文搜索、播放器 SortBy 排序、TMDB 聚合匹配（季数/失败重试/密钥加密）、
多用户设备级会话、海报代理 SSRF 防护、播放流探测，以及面板一键**事务式在线更新**。

## 一键部署（VPS，推荐）

```bash
curl -fsSL https://raw.githubusercontent.com/MakkaPakka518/FAKEMBY/main/install.sh | bash
```

脚本会锁定到带 `SHA256SUMS` 的发布 tag，下载源码包后**校验 SHA256**，再安装到
`/opt/fakemby`，自动装 Node 24（如缺）。交互会询问两件事：

1. **开放端口**（默认 8096）
2. **面板管理密码**（进管理面板用，**不是** Emby 账号密码）

首次安装会生成随机 `TOKEN_SECRET` 写入权限 600 的 `.env`，创建专用低权限用户
`fakemby`，systemd 服务用 `User=fakemby` 运行（`KillMode=process`、`NoNewPrivileges`、
`ProtectSystem=strict`，只放开 `/opt/fakemby` 可写），并尝试放行防火墙、自检。
重跑同一命令可升级（保留数据与原 `.env`）。
非交互：`FAKEMBY_PORT=8096 FAKEMBY_PANEL_PASSWORD=xxx bash install.sh`；
指定版本：`FAKEMBY_VERSION=2.1.5 bash install.sh`；
只看计划不执行：`bash install.sh --dry-run`。

装完打开 `http://你的VPSIP:端口`，用面板管理密码登录，在面板里
**创建 Emby 账号密码（可创建多个）**，并查看库条数、同步状态、TMDB 匹配、账号/设备会话、
在线更新进度。播放器里添加服务器 `http://你的VPSIP:端口` 并用面板创建的账号登录。
云服务器安全组记得放行所选端口。

> **公网安全提醒**：面板和 Emby 共用端口且默认是明文 HTTP。公网部署请务必套一层
> HTTPS 反向代理（Caddy / Nginx），并保留强面板密码；面板和 Emby 登录已内置按 IP +
> 用户名失败限流（5 次失败锁 10 分钟），但仍不能替代 HTTPS。

### 在线更新（面板一键）

`install.sh` 安装或直接 `node server.js` 运行后，面板首页有「版本与在线更新」卡片：

- 「检查更新」读取 GitHub 仓库 `main` 最新提交与 `VERSION`，显示更新日志。
- 「立即更新」会启动**独立于 Web 进程的后台更新 helper**：下载固定 commit →
  校验 `VERSION` 与 `package.json`、`node --check` 语法检查 → 备份当前版本 →
  原子替换 `server.js` / `updater.js` / `package.json` / `VERSION` → 重启 →
  连续健康检查（要求 `/System/Info/Public` 的 `FakembyVersion` 等于目标版本）；
  失败自动回滚到旧版本并拉起旧进程。
- 进度状态持久化在 `DATA_DIR/update-state.json`。**离开面板、锁屏、熄屏或关闭页面，
  更新仍会在服务端继续**；重新打开面板会自动恢复进度条、动画、百分比、阶段文案和日志。
  更新时页面顶部有运行中动画和日志区，不会出现“点完毫无反应”。
- 每台服务器保留最近 3 份更新备份（`DATA_DIR/update-backups/`）。
- 支持 systemd（root 用 `systemd-run` 独立执行；普通用户服务要求 `KillMode=process`，
  由 systemd `Restart=always` 拉起）、直接运行 nohup、Docker（新版 entrypoint 循环拉起
  node；旧版 PID1 容器也能替换后触发重启并由新进程确认）。其他受管 cgroup 会拒绝更新并提示，
  不会改坏文件。
- Docker 说明：面板在线更新写入的是当前容器的可写层；`docker compose down && up`
  重建容器会回到镜像版本，长期使用建议重建前 `--build` 或直接拉新版本。

### Docker

改 `docker-compose.yml` 里的 `PANEL_PASSWORD`（或写入项目目录 `.env` 让 compose 读取），
并设置随机 `TOKEN_SECRET`（例如 `openssl rand -hex 32`），然后：

```bash
TOKEN_SECRET=$(openssl rand -hex 32) docker compose up -d --build
```

本地库+账号存在 Docker 卷 `fakemby-data` 里，容器重建不丢；删卷 = 重新全量同步。

### 直接跑

```bash
PANEL_PASSWORD=你的面板密码 TOKEN_SECRET=$(openssl rand -hex 32) node server.js
# 数据目录默认 ./data，可用 DATA_DIR 改；Emby 账号进面板创建
```

### 配置（环境变量）

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `8096` | 监听端口（面板与 Emby API 同端口） |
| `HOST` | `0.0.0.0` | 监听地址 |
| `PANEL_PASSWORD` | 空（面板禁用） | **面板管理密码**，一键部署时询问设置 |
| `TOKEN_SECRET` | 由面板密码派生（会警告） | 会话 token 密钥，安装脚本自动生成随机串；请显式设置，Compose 未设置会拒绝启动 |
| `EMBY_USERNAME` / `EMBY_PASSWORD` | 空 | 可选：预置一个 Emby 账号（不存在时创建）；日常在面板管理 |
| `SERVER_NAME` | `czzy` | 播放器里显示的服务器名（面板也可改） |
| `SOURCE_API` / `CZZY_API` | `https://api.changzhang.tv/api.php/provide/vod/` | MacCMS 采集接口地址（`SOURCE_API` 优先，`CZZY_API` 兼容旧配置） |
| `DATA_DIR` | `./data` | 本地库目录（SQLite、账号、更新状态） |
| `SYNC_INTERVAL_MIN` | `30` | 增量同步间隔（分钟） |
| `SYNC_CONCURRENCY` | `4` | 全量同步并发页数（1–16） |
| `SYNC_OVERLAP_MIN` | `60` | 增量重叠窗口（分钟） |
| `SYNC_MAX_PAGES` | `50` | 每库每轮增量最多抓页数；超限保存断点，下轮接着抓，水位线追平才推进 |
| `SYNC_FULL_INTERVAL_HOURS` | `168` | 定期全量对账周期（小时）；全量完成时删除源站已删条目，0=关闭对账 |
| `DETAIL_CACHE_MIN` | `60` | 详情/播放线路缓存分钟数；PlaybackInfo 始终现取 |
| `SYNC_ONLY_TYPES` | 空 | 只同步指定大类 type（逗号分隔），测试/减负用 |
| `TOKEN_TTL_DAYS` | `180` | 新登录会话有效期（天），使用中滑动续期 |
| `LEGACY_TOKEN_GRACE_DAYS` | `7` | 旧版 HMAC token 兼容宽限期（天）；首次升级后开始计时，到期后必须重新登录拿可吊销会话，设为 `0` 立即失效 |
| `ALLOW_PUBLIC_USERS` | `0` | 默认 `/Users/Public` 返回空；设 `1` 才允许未登录列出用户名（仅最小字段） |
| `IMAGE_MAX_BYTES` | `10485760` | 海报代理单张最大字节数（1–30MB） |
| `IMAGE_TIMEOUT_MS` | `15000` | 海报代理超时（毫秒） |
| `TMDB_API_KEY` | 空 | 可用环境变量注入 TMDB Key（优先于面板保存值） |
| `TMDB_BASE` | `https://api.themoviedb.org/3` | TMDB API 地址；调试/代理时用 |
| `TMDB_DELAY_MS` | `320` | TMDB 全量匹配每条间隔（毫秒） |
| `FAKEMBY_SERVICE` | `fakemby` | systemd 服务名（在线更新检测用） |
| `FAKEMBY_DEPLOY_MODE` | 自动 | 可强制 `direct` / `systemd` / `docker` |
| `FAKEMBY_UPDATE_REPO` | `MakkaPakka518/FAKEMBY` | 在线更新仓库（fork 可覆盖） |
| `FAKEMBY_UPDATE_BRANCH` | `main` | 在线更新分支 |
| `FAKEMBY_UPDATE_GITHUB_BASE` / `FAKEMBY_UPDATE_RAW_BASE` | GitHub 官方 | 更新源镜像地址（自建镜像时用） |
| `SOURCE_REFERER` | 源站 origin | 请求源站/海报时带的 Referer |
| `SOURCE_PLAY_DOMAINS` | `czzyplay.com` | 逗号分隔；未配置 `playRewrite` 时，匹配这些播放域名并按内置 `/share`/`/play` 规则改写成 m3u8 直链 |
| `SOURCE_PLAY_REWRITE_JSON` | 空 | JSON 数组，自定义播放地址改写规则 `[{ "pattern": "正则", "replace": "替换串" }]` |
| `SOURCE_CONFIG_JSON` | 空 | 覆盖源站库分类/子分类/Referer/播放地址改写；也可放 `DATA_DIR/source-config.json` |

#### 接入其它 MacCMS 源

默认配置是 czzy（6 个库、37 个子分类、Referer、`czzyplay` 播放域名改写）。换源时不用改代码：
写 `DATA_DIR/source-config.json` 或设置 `SOURCE_CONFIG_JSON`，可覆盖：

```json
{
  "referer": "https://example.com/",
  "playDomains": ["exampleplay.com", "cdn.example.com"],
  "playRewrite": [
    { "pattern": "^https://exampleplay\\.com/share/([0-9]+)/([A-Za-z0-9_-]+)\\.html$",
      "replace": "https://exampleplay.com/play/$1/$2/index.m3u8" }
  ],
  "libraries": [
    { "type": 1, "name": "电影", "collection": "movies", "tmdb": true },
    { "type": 2, "name": "连续剧", "collection": "tvshows", "tmdb": true }
  ],
  "subgenres": { "1": [[101, "动作片"]], "2": [[201, "国产剧"]] }
}
```

- 未提供的字段沿用默认值；`libraries` 里 `collection: "movies"` 的 type 会被识别为电影，
  其余为剧集，不再写死 type 1；`tmdb: false` 的库不参与 TMDB 匹配。
- 把 `SOURCE_API`（或兼容的 `CZZY_API`）指向新源采集接口即可。
- 播放地址改写规则 `playRewrite` 按顺序用正则匹配，`replace` 支持 `$1` 等分组；
  留空时使用 `playDomains` 的内置 czzyplay 规则。其它 MacCMS 源的路径格式不同，
  在这里写一条规则即可，无需改代码。

## 同步机制

- **首次全量**：默认 6 个库约 12.6 万条 / 6301 页（2026-12-13 实测：电影 51952、
  连续剧 25231、短剧 33769、动漫 10093、综艺 4809、体育 104），后台并发分页入库，
  每库有页码检查点，重启断点续传；预计约 20–30 分钟（并发 4，视 VPS 到源站速度）。
  同步期间该库列表/搜索自动走源站实时查询，播放器照常能用；同步完自动切本地。
- **增量**：按 `vod_time` 倒序抓头部页。每轮有抓取页数上限（`SYNC_MAX_PAGES`，默认 50）；
  **超过上限时保存续跑页码/截止时间/本轮见过的最大时间，不推进水位线**，下一轮从断点继续，
  直到追平才推进水位线，避免“超 50 页的老条目永久丢失”。
- **元数据/播放地址变更**：即使 `vod_time` 没变，只要条目元数据 JSON 变化或源站
  `vod_play_url` 指纹变化，也会更新本地记录并失效详情/播放缓存。
- **定期全量对账**：默认每 168 小时（可关）重新全量扫描一次，扫描完成后删除源站已删条目及其
  详情缓存/TMDB 映射以及这些被删媒体对应的用户数据（收藏/播放进度）。旧版未带
  全量会话标记的从中途续跑时会跳过删除步骤，防止误删。
- **本地响应**：列表/详情/搜索/Genres/Years/分页全部查本地 SQLite（毫秒级）。
  只存裁剪元数据；`vod_play_url` 不入库，剧集列表按需抓取并缓存 60 分钟，
  PlaybackInfo 每次现取保证直链新鲜。
- **搜索与排序**：搜索长度 ≥3 走 SQLite FTS5 trigram 全文索引（短词回退 LIKE）；
  `Items` 支持 `SortBy` 白名单：`SortName`（标题）、`DateCreated`（入库时间）、
  `CommunityRating`（评分）、`ProductionYear`（年份）、`PremiereDate`/`DateModified`
  （源站更新时间）、`Random`；`SortOrder` 支持 Ascending/Descending，未知值回落源站更新序。
- **状态查看**：面板首页看各库条数/同步状态/水位线；登录后 `GET /Sync/Status` 看 JSON，
  `POST /Sync/Run` 手动触发一轮。日志每轮打印 `[sync] ...`。
- Node <22.5 没有 `node:sqlite` 时自动降级为纯实时模式（无本地库、无后台同步），日志会提示。

## 账号与会话安全

- 面板密码登录与 Emby 登录都按 IP（Emby 再加用户名）做失败限流：失败计数窗口内达到阈值
  返回 429/401，成功后清零。
- 面板创建多个 Emby 账号；每个账号的收藏/已看/进度互相隔离。**所有账号的
  `Policy.IsAdministrator=false`**（只是播放用，不再全部标记管理员）。
- 新登录会话 token（`sess_` 前缀，数据库只存 SHA-256），
  默认 180 天有效并滑动续期；面板账号行可查看「设备」数，进入设备列表可**单设备踢下线**
  或**全部设备踢下线**。删除账号/重置密码会同步吊销该账号全部会话。
- 旧版无时间戳 HMAC token 只在 `LEGACY_TOKEN_GRACE_DAYS`（默认首次升级后 7 天）内兼容，
  到期后一律拒绝，必须重新登录换 `sess_` 会话；改密码/踢下线会立即失效（`legacy_revoked`）。
- `/Users/Public` 默认返回 `[]`，不向未登录者泄露用户名。
- 海报代理只允许 http/https + 80/443，拒绝 localhost/内网/链路本地/保留地址，
  DNS 解析后固定已验证公网 IP 防 DNS rebinding，最多 3 次重定向，要求响应为 `image/*`，
  限制大小（默认 10MB）与超时（默认 15s）。

## 播放器添加

- 服务器地址：`http://你的VPSIP:部署时选的端口`（或反代域名）
- 用户名/密码：面板里创建的 Emby 账号（不是面板管理密码）
- 媒体库会出现：电影 / 连续剧 / 动漫 / 综艺 / 短剧 / 体育
- 分类筛选走 Genres（默认 37 个子分类）；搜索走本地库
- 播放信息：`PlaybackInfo` / 详情会并发探测 m3u8：
  master 解析 `RESOLUTION`、`BANDWIDTH`、`CODECS`、`#EXT-X-MEDIA` 字幕轨，
  再拉取最高码率子播放列表汇总 `#EXTINF` 得到 VOD 时长（读到 `#EXT-X-ENDLIST` 才算完整），
  结果缓存 30 分钟；返回真实宽高、码率、编码、`RunTimeTicks` 与字幕 `MediaStreams`
  （含语言、默认轨、外置 `DeliveryUrl`）。探测不到编码时不再伪造 h264/aac 写死值。

## TMDB 聚合匹配

面板「TMDB 聚合匹配」卡片用于给本地库补 TMDB ID，让 Forward / Rex 这类按
TMDB 作品聚合的播放器能把本服务的内容并进同一部电影/剧集。

- 先填 TMDB API Key（v3 API Key 或 v4 Read Token 都行），再打开开关。
  保存前会调用 TMDB `/configuration` 校验有效性。Key 用 `TOKEN_SECRET` 派生密钥的
  AES-256-GCM 加密存 SQLite（`tmdb_api_key_enc`），旧版明文 `tmdb_api_key` 启动时自动迁移并删除；
  也可用 `TMDB_API_KEY` 环境变量注入（优先）。
- 第一次开启会从**新入库倒序**跑全量（电影/连续剧/动漫/综艺，可配置哪些库参与），
  面板可随时「停止全量」；后台匹配失败条目写入 `tmdb_failed` 表，不再“游标越过后永久漏掉”：
  面板显示失败列表（最多 20 条，含失败原因/尝试次数），每条可**单独重试**，也提供
  「重试失败项」「停止重试」批量处理失败表里的条目。
- 全量完成后，每次同步结束只补 `first_seen_at` 之后的新条目；全量游标和增量游标分开保存，
  重启不丢。
- 面板搜索框可以搜本地库任意电影/剧集，单独「自动匹配」或「指定 ID / 改 ID」；
  自动匹配按标题相似度、年份和季数校验，匹配不到不会硬配。同一作品后台匹配进行中时，
  手动匹配会等后台完成再执行。
- **季数输出**：源站把第二季单列为独立条目时（如「xxx 第二季」），匹配时保存源站季数，
  输出到 Emby `Season.IndexNumber` / `Episode.ParentIndexNumber` / `SeasonName`，
  不会所有条目都挤在第 1 季导致集号撞车；未识别季数默认第 1 季。
- 开启后 Emby 的 Movie / Series 会多出 `ProviderIds.Tmdb`；关闭开关只停止输出和后续匹配，
  已保存的映射不删除。

## 映射设计

- 媒体库 = 配置的大类（默认 czzy type 1/2/4/3/5/8），CollectionType 电影=movies、其余=tvshows
- 电影 → Movie；剧/动漫/综艺/短剧/体育 → Series → 季（按 TMDB 匹配季数，默认 1）→ Episode
- 条目 ID 稳定编码：`czzy-lib-<type>` / `czzy-vod-<vod_id>` /
  `czzy-season-<vod_id>` / `czzy-ep-<vod_id>-<序号>` / `czzy-genre-<type>`
- PlaybackInfo 返回多线路 MediaSources，DirectStreamUrl = m3u8 直链
  （share 链接按配置的播放域名改写为 `/play/.../index.m3u8`）；`/Videos/{id}/stream` 302 到直链
- 海报走 `/Items/{id}/Images/Primary` 代理（带 Referer、SSRF/大小/超时保护），1 天缓存头
- 收藏/已看/播放进度（Sessions/Playing、Playing/Progress、Playing/Stopped、
  PlayedItems、FavoriteItems、UserData）全部落本地库；剧集进度同时镜像到 Series
- `Items/Resume` 按最近观看倒序返回未看完的电影/剧集（同一部剧只留最近一集），
  `Shows/NextUp` 返回该剧下一集；`PlayedPercentage` 仅在播放器上报过时长时给出
- 开启 TMDB 聚合匹配后，Movie / Series 额外输出 `ProviderIds.Tmdb`；Season /
  Episode 不重复带同一个 Tmdb ID

## 接口覆盖

认证 AuthenticateByName（X-Emby-Token / api_key / Authorization Token 三种传法）、
System/Info(/Public)（含 `FakembyVersion`）、System/Ping、Users(/Public)、Users/{id}/Views、
Users/{id}/Items（ParentId/StartIndex/Limit/SearchTerm/GenreIds/IncludeItemTypes/Ids/Years/SortBy/SortOrder）、
Items/{id}、Shows/{id}/Seasons|Episodes、Genres、Search/Hints、Items/Latest、
Items/{id}/Images/Primary|Backdrop、Items/{id}/PlaybackInfo（GET/POST）、
Videos/{id}/stream|master.m3u8、Sessions/Playing(/Progress|/Stopped)、
PlayedItems/FavoriteItems/UserData、Resume、NextUp、Suggestions/Similar（空）、
Library/VirtualFolders|MediaFolders、LiveTv 空、`/emby` 前缀兼容、
Sync/Status、Sync/Run（本服务自有，非 Emby 标准）。

面板自有接口：`/panel/api/status`、`/panel/api/version`、`/panel/api/update`、
`/panel/api/sessions`、`/panel/api/users/:id/sessions`、`/panel/api/tmdb/*` 等。

## 真播放器实测

- **Rex**：已在真机验证通过（含播放进度上报、Continue Watching、TMDB ID 聚合反查、
  详情页直接读取 MediaSources 判断资源）；本版按 Rex 行为继续保留对应兼容逻辑。
- **Infuse / VidHub / SenPlayer**：接口按 Emby 规范实现并做了全流程 HTTP 验证，但尚未
  逐台真机回归；如某个播放器连不上或字段不对，欢迎带服务日志（`unhandled` 行）反馈。
- 无转码：播放器必须能直放 HLS（主流播放器都可以）；画质由源站线路决定。

## 已知限制

- 列表总集数/时长依赖源站或 m3u8 探测，源站不给且探测不到时不编造
  （播放进度条依赖播放器上报的 RunTimeTicks，播放器没上报时不显示百分比）。
- 搜索使用 FTS5 trigram，要求 SQLite 支持 FTS5（Node 自带 SQLite 一般都有；不支持时自动回退 LIKE）；
  超短关键词（<3 字符）走 LIKE。
- 源站播放域名改写默认匹配 `czzyplay.com`；换源需按上方「接入其它 MacCMS 源」配置域名/Referer/库。
- 海报代理限制 80/443 端口；若源站图片使用非常规端口会被拒绝。
- Docker 在线更新写入容器可写层，重建容器会回到镜像版本（见上方 Docker 说明）。

[End of file.]