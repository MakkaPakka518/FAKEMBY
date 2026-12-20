# 更新日志

## 2.1.5 · 2026-12-20

- 合并 PR #1：同一 TMDB 剧的多季在列表/搜索聚合为单个 Series，`/Shows/:id/Seasons` 一次返回全部季，`/Shows/:id/Episodes` 支持 `SeasonId` 指定季；季/集条目补 `ProviderIds.Tmdb`。
- 电影详情补充 `MediaSources`/`Path`/`Container`/`MediaStreams`，修复 Rex 判断电影无资源；新增 `/Studios` 空响应。
- 修复 `type_id<100` 的库本体（短剧）掉进孤儿库：启动按配置归位，`type_id_1` 为 `"0"` 时也能正确回退父类，纪录片子分类 `type_id=6` 归回电影库。
- 多季聚合改为在分页前按同库同 TMDB 合并并返回合并后的 `TotalRecordCount`，避免翻页重复/空页；Series 详情与列表名称/季数/集数一致，Season/Episode 的 `SeriesId` 统一指向合并代表系列；跨库、年份和筛选条件不再被其他库条目覆盖；新增 TMDB tv 索引避免列表全量扫描，`Latest`/`Search/Hints` 同步支持去重合并。

## 2.1.4 · 2026-12-16

- 修复手动升级或版本变化后在线更新卡片仍显示旧版本状态：`update-state.json` 中上次更新结果的目标版本与当前运行版本不一致时，自动清理旧的 `ok/message/percent/targetVersion/checkedAt` 等状态，不再残留“更新成功，已运行旧版本”。
- 清理旧状态后 `checkedAt` 归零，面板打开会自动触发一次检查更新，无需手动点“检查更新”；正常在线更新成功后的状态记录保持不变。

## 2.1.3 · 2026-12-16

- 修复面板一直停在“加载中”无法登录：在线更新卡片里 `logs.join('\n')` 在模板字符串输出 HTML 时变成真实换行，浏览器解析内联脚本报 `SyntaxError: Invalid or unexpected token`；改为正确输出转义换行。
- 修复海报全部空白/图片请求超时：SSRF 防护的固定 IP 请求 `lookup` 回调未适配 Node 22/24 Happy Eyeballs 的 `{ all: true }`（报 `Invalid IP address: undefined`），并改为在响应回调内立即读取响应体，避免 await 后丢失 body；海报代理恢复正常。

## 2.1.2 · 2026-12-16

- 多源配置补全：`SOURCE_API` 与 `CZZY_API` 均可指向 MacCMS 采集接口；`libraries` 配置自动决定电影/剧集类型，不再写死 type 1；新增 `playRewrite` 正则改写规则（`SOURCE_PLAY_REWRITE_JSON` 或 `source-config.json`），不同源站播放地址格式无需改代码。
- 播放地址指纹 `play_hash` 入库，`vod_time` 与元数据不变但 `vod_play_url` 变化时也会更新并失效详情缓存。
- HLS 探测补齐 VOD 时长（最高码率子列表 `EXTINF` 汇总，需读到 `ENDLIST`）与字幕轨（`#EXT-X-MEDIA` 语言/名称/默认轨/外置地址），`RunTimeTicks`/`MediaStreams` 输出真实信息；探测不到编码时不再写死 h264/aac。
- 旧版 HMAC token 增加 7 天迁移宽限期（`LEGACY_TOKEN_GRACE_DAYS`），到期后强制重新登录换可过期、可吊销的 `sess_` 会话。
- TMDB 失败列表展示每条失败原因与尝试次数，支持单条重试。
- Docker Compose 未设置 `TOKEN_SECRET` 时拒绝启动，避免退化成从面板密码派生密钥。
- 本地 FTS 搜索/媒体库类型过滤适配自定义源站 `libraries` 配置。

## 2.1.1 · 2026-12-16

- 修复旧库升级后 FTS5 索引未实际重建导致同步/更新条目报 `database disk image is malformed`：改为检查 `items_fts_docsize` 影子表数量并做完整性校验，缺失或不一致时自动 rebuild；启动迁移后所有条目可正常写入和搜索。
- 同步异常日志附带堆栈，方便定位数据库问题。

## 2.1.0 · 2026-12-16

- 新增面板在线更新：独立后台进程执行下载、校验、备份、原子替换、重启与健康检查；失败自动回滚。离开面板或锁屏不会中断，重新打开自动恢复进度条与实时日志。
- 修复增量同步达到页数上限后水位线越过未抓内容：现在保存断点页码与截止时间，下一轮续跑，追平后才推进水位线。
- 修复全量对账不删除源站已删条目；`vod_time` 未变但元数据变化也会更新并失效播放缓存。
- 修复 TMDB 季数始终输出第 1 季；新增 TMDB 失败条目记录与面板重试入口。
- TMDB API Key 支持环境变量注入并改为 AES-GCM 加密存储；旧明文自动迁移。
- 面板与 Emby 登录增加失败限流；`/Users/Public` 默认不再泄露用户名（可用 `ALLOW_PUBLIC_USERS=1` 开启）。
- Emby 账号不再标记管理员；新登录使用可过期、可按设备吊销的会话 token，面板可查看和踢下线设备。
- 海报代理增加协议/端口限制、内网地址拦截、DNS 固定、类型校验、10MB 大小上限与超时。
- 搜索接入 SQLite FTS5 trigram 中文索引；列表支持 `SortBy` 白名单排序。
- 播放源探测 HLS master 分辨率/码率/编码信息，减少播放器误判。
- 库分类、子分类、Referer 与播放域名改写改为可配置，便于接入其它 MacCMS 源。
- Docker Compose 补充 `TOKEN_SECRET`；安装脚本锁定版本标签并校验 SHA256，systemd 改用专用低权限用户与 `KillMode=process`。
