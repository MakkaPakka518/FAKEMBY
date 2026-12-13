# FAKEMBY

把 czzy 资源源（api.changzhang.tv MacCMS 采集接口）转化成兼容 Emby API 的「假 Emby」，
添加到 Infuse / VidHub / SenPlayer 等支持 Emby 的播放器里逛和播。
零依赖 Node ≥22.5 单文件服务，VPS 部署。

带**增量同步**（类似 Emby 媒体库扫描）：首次启动全量同步各库元数据到本地 SQLite
（Node 内置 `node:sqlite`，无 npm 依赖），之后定时只抓最近变更的头部页；
列表/详情/搜索走本地库，播放地址现取。不会每次全抓源站。

## 一键部署（VPS，推荐）

```bash
curl -fsSL https://raw.githubusercontent.com/MakkaPakka518/FAKEMBY/main/install.sh | bash
```

部署过程会交互询问两件事：

1. **开放端口**（默认 8096）
2. **面板管理密码**（进管理面板用，**不是** Emby 账号密码）

脚本自动装 Node 24（如缺）、下载程序到 `/opt/fakemby`、写配置、注册 systemd
开机自启、尝试放行防火墙并自检。重跑同一命令即升级（保留数据与原配置）。
非交互：`FAKEMBY_PORT=8096 FAKEMBY_PANEL_PASSWORD=xxx bash install.sh`；
只看计划不执行：`bash install.sh --dry-run`。

装完浏览器打开 `http://你的VPSIP:端口`，用面板管理密码登录面板，在面板里
**创建 Emby 账号密码（可创建多个）**，还能看各媒体库条数/同步状态、手动触发同步、
改账号密码、删账号。然后在播放器里添加服务器 `http://你的VPSIP:端口`，
用面板创建的账号登录。云服务器安全组记得放行所选端口。

### Docker

改 `docker-compose.yml` 里的 `PANEL_PASSWORD`（面板管理密码）和端口映射后：

```bash
docker compose up -d --build
```

本地库+账号存在 Docker 卷 `fakemby-data` 里，容器重建不丢；删卷 = 重新全量同步。

### 直接跑

```bash
PANEL_PASSWORD=你的面板密码 node server.js
# 数据目录默认 ./data，可用 DATA_DIR 改；Emby 账号进面板创建
```

### 配置（环境变量）

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `8096` | 监听端口（面板与 Emby API 同端口） |
| `HOST` | `0.0.0.0` | 监听地址 |
| `PANEL_PASSWORD` | 空（面板禁用） | **面板管理密码**，一键部署时询问设置 |
| `EMBY_USERNAME` / `EMBY_PASSWORD` | 空 | 可选：预置一个 Emby 账号（不存在时创建）；日常在面板管理 |
| `SERVER_NAME` | `czzy` | 播放器里显示的服务器名 |
| `CZZY_API` | `https://api.changzhang.tv/api.php/provide/vod/` | czzy 接口地址，域名轮换时改这里 |
| `TOKEN_SECRET` | 由面板密码派生 | 登录 token 密钥，一键部署自动生成随机串 |
| `DATA_DIR` | `./data` | 本地库目录（SQLite，含账号） |
| `SYNC_INTERVAL_MIN` | `30` | 增量同步间隔（分钟） |
| `SYNC_CONCURRENCY` | `4` | 首次全量同步并发页数 |
| `SYNC_OVERLAP_MIN` | `60` | 增量重叠窗口：水位线前 60 分钟内的更新每轮复查，防漏 |
| `SYNC_MAX_PAGES` | `50` | 每库每轮增量最多抓页数，超出下轮继续 |
| `SYNC_FULL_INTERVAL_HOURS` | `0` | 定期全量对账（清理源站已删条目），0=关，如 `168`=每周 |
| `DETAIL_CACHE_MIN` | `60` | 剧集/详情（播放线路）缓存分钟数；PlaybackInfo 始终现取 |
| `SYNC_ONLY_TYPES` | 空 | 只同步指定大类 type（逗号分隔），测试/减负用 |
| `TMDB_BASE` | `https://api.themoviedb.org/3` | TMDB API 地址；一般不用改，调试/代理时用 |
| `TMDB_DELAY_MS` | `320` | TMDB 全量匹配每条间隔（毫秒），默认约 3 条/秒 |

公网部署建议套一层反向代理（Caddy/Nginx）开 HTTPS，并设强面板密码；
播放直链是 czzy CDN 的 m3u8，流量不走你的 VPS（只有接口和海报代理走）。
多用户：每个 Emby 账号的收藏/已看/进度互相隔离；面板改某账号密码后该账号旧登录失效。

## 同步机制

- **首次全量**：6 个库共约 12.6 万条 / 6301 页（电影 51952、连续剧 25231、短剧 33769、
  动漫 10093、综艺 4809、体育 104，2026-12-13 实测），后台并发分页入库，
  每库有页码检查点，重启断点续传。预计约 20–30 分钟（并发 4，视 VPS 到源站速度）。
  同步期间该库列表/搜索自动走源站实时查询，播放器照常能用；同步完自动切本地。
- **增量**：源站列表按 `vod_time` 倒序。每轮从第 1 页抓起，抓到整页都早于
  「水位线 − 重叠窗口」即停——无变更时每库只抓 1 页。新 `vod_id` 记为新入库
  （`first_seen_at`），`Items/Latest` 按入库序出，`DateCreated` = 入库时间；
  `vod_time` 变了的条目更新元数据并失效其播放缓存。
- **本地响应**：列表/详情/搜索/Genres/Years/分页全部查本地 SQLite（毫秒级）。
  只存裁剪元数据（平均约 560B/条，全库约 100–150MB）；`vod_play_url` 不入库，
  剧集列表按需抓取并缓存 60 分钟，PlaybackInfo 每次现取保证直链新鲜。
- **状态查看**：面板首页看各库条数/同步状态/水位线；
  登录后 `GET /Sync/Status` 看 JSON（上次同步时间、增量 added/updated/pages），
  `POST /Sync/Run` 手动触发一轮。日志每轮打印 `[sync] incremental …`。
- **删除对账**：增量抓不到源站删掉的条目；介意就设 `SYNC_FULL_INTERVAL_HOURS=168`
  每周全量对账一次。收藏/已看/进度也存本地库，重启不丢。
- Node <22.5 没有 `node:sqlite` 时自动降级为纯实时模式（无本地库），日志会提示。

## 播放器添加

- 服务器地址：`http://你的VPSIP:部署时选的端口`（或反代域名）
- 用户名/密码：面板里创建的 Emby 账号（不是面板管理密码）
- 媒体库会出现：电影 / 连续剧 / 动漫 / 综艺 / 短剧 / 体育
- 分类筛选走 Genres（动作片/国产剧/日韩动漫…共 37 个子分类）；搜索走本地库

## TMDB 聚合匹配

面板「TMDB 聚合匹配」卡片用于给本地库补 TMDB ID，让 Forward / Rex 这类按
TMDB 作品聚合的播放器能把本服务的内容并进同一部电影/剧集，而不是只显示成一个
独立 Emby 服务器。

- 先填 TMDB API Key（v3 API Key 或 v4 Read Token 都行），再打开开关。
- 第一次开启会从**新入库倒序**跑全量，覆盖电影/连续剧/动漫/综艺；面板可随时
  「停止全量」，当前条目处理完就停，不阻塞之后新入库条目的增量匹配。
- 全量完成后，每次同步结束只补 `first_seen_at` 之后的新条目；全量游标和增量
  游标分开保存在 SQLite，重启不丢，停止全量不会清掉增量进度。
- 面板搜索框可以搜本地库任意电影/剧集，单独「自动匹配」或「指定 ID / 改 ID」；
  自动匹配按标题相似度、年份和季数校验，匹配不到不会硬配。
- 开启后 Emby 的 Movie / Series 会多出 `ProviderIds.Tmdb`；关闭开关只停止输出
  和后续匹配，已保存的映射不会删除。

## 映射设计

- 媒体库 = czzy 大类（type 1/2/4/3/5/8），CollectionType 电影=movies、其余=tvshows
- 电影 → Movie；剧/动漫/综艺/短剧/体育 → Series → 第 1 季 → Episode（采集站按季拆条目，
  每条目一个季；「xxx第二季」是独立 Series）
- 条目 ID 稳定编码：`czzy-lib-<type>` / `czzy-vod-<vod_id>` /
  `czzy-season-<vod_id>` / `czzy-ep-<vod_id>-<序号>` / `czzy-genre-<type>`
- PlaybackInfo 返回多线路 MediaSources，DirectStreamUrl = czzy m3u8 直链
  （share 链接已映射为 /play/.../index.m3u8）；`/Videos/{id}/stream` 302 到直链
- 海报走 `/Items/{id}/Images/Primary` 代理（带 Referer），1 天缓存头
- 收藏/已看/播放进度（Sessions/Playing、Playing/Progress、Playing/Stopped、
  PlayedItems、FavoriteItems、UserData）全部落本地库；剧集进度同时镜像到 Series
- `Items/Resume` 按最近观看倒序返回未看完的电影/剧集（同一部剧只留最近一集），
  `Shows/NextUp` 返回该剧下一集；`PlayedPercentage` 仅在播放器上报过时长时给出
- 开启 TMDB 聚合匹配后，Movie / Series 额外输出 `ProviderIds.Tmdb`；Season /
  Episode 不重复带同一个 Tmdb ID

## 接口覆盖

认证 AuthenticateByName（X-Emby-Token / api_key / Authorization Token 三种传法）、
System/Info(/Public)、System/Ping、Users(/Public)、Users/{id}/Views、
Users/{id}/Items（ParentId/StartIndex/Limit/SearchTerm/GenreIds/IncludeItemTypes/Ids/Years）、
Items/{id}、Shows/{id}/Seasons|Episodes、Genres、Search/Hints、Items/Latest、
Items/{id}/Images/Primary|Backdrop、Items/{id}/PlaybackInfo（GET/POST）、
Videos/{id}/stream|master.m3u8、Sessions/Playing(/Progress|/Stopped)、
PlayedItems/FavoriteItems/UserData、Resume、NextUp、Suggestions/Similar（空）、
Library/VirtualFolders|MediaFolders、LiveTv 空、`/emby` 前缀兼容、
Sync/Status、Sync/Run（本服务自有，非 Emby 标准）。

## 已知限制

- 真播放器（Infuse/VidHub/SenPlayer）尚未实测，接口按 Emby 规范 + curl 全流程验证；
  某个播放器连不上时看服务日志里 `unhandled` 行，把缺的接口补上即可
- 无转码：播放器必须能直放 HLS（主流播放器都可以）；画质由 czzy 线路决定
- 列表排序固定为源站更新序，SortBy 参数忽略；总集数/时长源站不给，不编造
  （播放进度条依赖播放器上报的 RunTimeTicks，播放器没上报时不显示百分比）
- 本地搜索匹配片名/别名；全量同步完成前搜索走源站
- czzy 接口/播放域名轮换时改 `CZZY_API`；播放域名在源数据里，不写死
