# PixWit Fork 研发看板（待办与功能对齐）

> Fork：`Raing5Days/PixWit`（默认/开发分支：`perf/optimization`，最新发布：`v2.1.7-nsh.2`）｜上游：`yun-cun-li/PixWit`｜历史闭源 Target：`C:\Users\wty80\AppData\Local\PixWit\PixWit.exe`（已按用户授权卸载清理，仅作历史基准记录，不再保留；不含扫码能力）
> 工程知识库与约束库：[KNOWLEDGE_BASE.md](docs/KNOWLEDGE_BASE.md)、[CONSTRAINTS.md](docs/CONSTRAINTS.md)
> 已解决的问题与技术避坑已沉淀至知识库：[NSH_KNOWLEDGE_BASE.md](docs/NSH_KNOWLEDGE_BASE.md)
> 状态标记：`[x]` 已完成并实机验收；`[/]` 已实现且无头自验通过、待用户实机验收；`[ ]` 待处理。

---

## P0 — 当前阻塞项

> 暂无（P0 已清零；`v2.1.7-nsh.2` 已实机验收并归档至 Done）。

---

## P1 — 下一阶段功能与体验优化（不含扫码）

- [x] **Windows CI 重复冷编译 NSH 运行器（2026-12-21）** 用户反馈 CI 过慢。run `50769619398` 原 Windows job 约 29 分 29 秒，其中 `nsh test` 约 26 分 22 秒，native crate 构建约 8 分钟、headless runner 构建约 18 分钟。NSH 0.10.0 在标准 CI 使用 `app/target`，原缓存遗漏实际 runner 产物，且默认分支没有运行对应 CI。
  - PR [#41](https://github.com/Raing5Days/PixWit/pull/41) 已合并，合并提交 `28773d7`。修正实际缓存路径，保留生成 workspace 与 NSH 版本键，让默认分支 push 建立后续运行可复用的缓存，并增加 5 项缓存配置回归测试；移除 GitHub Pages 部署工作流与部署说明。
  - PR 热缓存 run `50783123934` 完整命中 1.69 GiB 缓存，Windows job 2分24秒；合并后默认分支热缓存 run `50794293811` 再次完整命中，Windows job 2分16秒，其中缓存恢复 72 秒、`nsh check` 15 秒、`nsh test` 17 秒（148/148）、native crate tests 3 秒（101/101），JUnit 报告已上传。两次 Docs build 及 Windows 检查全部通过。对比原约 29分29秒，热缓存 Windows job 约快 13 倍。
  - 首轮冷缓存 run `50783123934` Windows job 约 33分35秒，其中 `nsh test` 约 23分34秒，包含 runner 全量构建与 1.69 GiB 缓存首次保存。合并后默认分支冷缓存 run `50788986474` job 约 29分41秒，其中 `nsh test` 约 23分48秒。PR 与默认分支缓存相互隔离，各自需要一次冷构建。对应 KB-13/C-20。

- [x] **查看器内图片拖拽剧烈抖动并可能飞出窗口（2026-12-20 实机反馈）**：拖动查看器内图片时发生剧烈高频抖动，有概率瞬间把图片甩出当前窗口/视口。（Issue [#24](https://github.com/Raing5Days/PixWit/issues/24)）
  - 已实现并实机验收（PR [#25](https://github.com/Raing5Days/PixWit/pull/25) / merge `e06fd4c`）：根因是 `viewerPan` 使用相对于命中子视图的 `locationX/Y`，被拖拽图片容器本身带 translate/scale/rotate 变换且参与命中测试，位移被反馈进下一次坐标差形成振荡；改为使用 surface 坐标 `pageX/Y` 计算拖拽偏移、图片变换容器设置 `pointerEvents: "none"` 保持舞台为稳定命中目标，并修复双击缩放后拖拽起点快照刷新；`nsh check` 通过，`nsh test` 125/125 通过（含 surface 坐标回归测试）；用户实机确认普通/缩放/切项后拖拽均流畅、无抖动且不再飞出窗口，条目收口。
- [x] **看图 OCR 结果与当前图片不一致（2026-12-20 实机反馈）**：查看 `20261220_114143_070.png`（第 2/188 项）点击 OCR 时显示 `64ms` 输出 `enhancement`，与当前中文任务卡片截图内容完全不符；用户怀疑读取了剪贴板或旧图。（Issue [#27](https://github.com/Raing5Days/PixWit/issues/27) / PR [#32](https://github.com/Raing5Days/PixWit/pull/32)）
  - 已实现并用户确认：根因是异步 `refreshGallery` / 直开合并替换列表和 `selectedIndex`，新截图插入后索引落到别的文件，OCR 按所选路径识别导致画面与结果不一致（Rust 仅按传入路径解码，不读剪贴板）。新增 `viewerLogic.ts` 按当前显示路径重映射索引，OCR 请求及结果应用前校验路径/requestId，导出 `.md` 绑定同一会话路径；补齐串图与过期结果回归测试。PR #32 已合并；用户回复 pass，Issue 已关闭。
- [x] **回归：视频查看器进度条可点击跳转，但无法拖动（2026-12-20 实机反馈）**：视频查看器进度条点击可跳转，但按住滑块拖动时位置不跟随指针。（Issue [#20](https://github.com/Raing5Days/PixWit/issues/20) / PR [#33](https://github.com/Raing5Days/PixWit/pull/33)）
  - 三次修复后已实机验收：前两次只修命中与坐标映射仍未通过实机；最终确认更深层根因是进度条宿主位于读取 `viewerVideoTime()` 的响应式 IIFE 中，按下后的首次 seek 会重建宿主并中断鼠标/手势会话，同时视频舞台与底部 HUD 为兄弟节点，舞台 `onMouseLeave` 会提前终止拖动。现将轨道事件宿主稳定挂载，仅让填充/滑块视觉子树随时间重绘；将 `onMouseMove`/`onMouseUp` 提升到覆盖舞台与 HUD 的公共父容器，并按 `pressedButton`、固定 `pageX - locationX` 原点与最后目标提交处理；统一轨道初始宽度为 150，移除同节点重复触摸回调。`nsh check` 通过，`nsh test` 131/131；用户已用真实鼠标拖动验证成功，条目收口。
- [x] **录屏停止后的封装/落盘速度变慢（2026-12-20 实机反馈）**：#3 临时文件与原子落盘方案已验收，后续用户反馈停止录屏后的收尾变慢。（Issue [#26](https://github.com/Raing5Days/PixWit/issues/26) / PR [#34](https://github.com/Raing5Days/PixWit/pull/34)）
  - 已实现并经独立审查、无头测试和正式版实机验收：根因包含原 MP4 校验每 64 KiB 重扫文件、阶段耗时缺失及 finalize 生命周期边界未覆盖。现校验器顺序解析顶层 box 并验证 `ftyp/moov/mvhd/trak/mdat`；视频 worker 与 WASAPI flush 并行等待并检查编码器退出码；成功提升后先发布有效文件路径，再延迟清理专属 staging；下一次录制、启动残留清理和进程退出均受 cleanup/log 屏障保护。native/UI 日志记录排队、worker、独立音频 flush、mux、验证、保存、清理和停止到 UI 完成时长。独立审查修正了启动空闲态清理门槛、阶段计时和退出等待边界。真实本机 MP4 容器校验 warm-cache 中位值（9 次）优化前→后为 1.74 MB：1.97→0.084 ms，25.2 MB：27.45→0.151 ms，236.4 MB：214.11→0.077 ms；该数据仅代表容器校验，不代表整体停止延迟。`nsh check` 通过，`nsh test` 138/138，Rust 单测 96/96；PR #34 已合并至 `perf/optimization`（merge `9c0eef2`）。2026-12-20 已替换正式安装版 exe 与 NSH bundle，本机 hash 与 release 产物一致，用户已实机验证并确认此版本。审查后续分别跟踪于 [#35](https://github.com/Raing5Days/PixWit/issues/35)（成功后异步清理失败提示）和 [#36](https://github.com/Raing5Days/PixWit/issues/36)（panic/spawn 失败路径计时准确性），不阻碍本项收口。命中 KB-08/C-05/C-16。
- [x] **视频查看器进度条拖动无效（v2.1.7 实机反馈）**：在统一视频查看器播放录屏文件（如 `rec_20261219_181648.mp4`，时长 `01:48`）时，拖动底部进度条不会改变播放位置/当前时间（界面显示 `00:51 / 01:48`）。（Issue [#1](https://github.com/Raing5Days/PixWit/issues/1)）
  - 已实现（已实机验收，PR [#9](https://github.com/Raing5Days/PixWit/pull/9) / merge `3805b2d`）：根因是 NSH 触摸 `locationX` 相对命中的最内层视图计算，拖到 10px 滑块时坐标退化为相对滑块而非 150px 轨道；进度条外层补 `pointerEvents: "box-only"` 后统一按轨道坐标映射。seek 回写改为目标匹配门控（引擎回报接近目标前忽略旧进度，600ms 兜底），并在停止、切项、离开查看器和重试时清理 pending 与门控。`nsh check` 通过；`nsh test` 85/85 通过（新增 seek 门控回归测试）；用户实机确认拖动与切项状态正常。
- [x] **设置页录制截图快捷键时按 Esc 直接关闭整个设置窗口（Esc 分级未生效）**：录制态第一次 `Esc` 应只取消快捷键录制并保留设置页，非录制态才允许关闭窗口。（Issue [#11](https://github.com/Raing5Days/PixWit/issues/11)）
  - 已实现（已实机验收，PR [#13](https://github.com/Raing5Days/PixWit/pull/13) / merge `15ecda8`）：关闭设置窗口宿主级 `closeOnEscape`，由设置页根节点通过 `captureKeys={["escape"]}` + `onKeyDown` 分层处理：录制态第一次 `Esc` 清空录制/提示并保留窗口，普通状态才调用窗口关闭；打开设置页后主动聚焦根节点。抽出 `resolveSettingsEscapeAction` 纯逻辑并补充回归测试；用户实机确认 Esc 分级正常。
- [x] **视频画廊卡片与边缘/相邻项缺少间距且没有封面**：视频卡片与画廊边缘及相邻卡片完全贴合、没有留白，且仅显示大块黑色播放占位、无真实视频封面。（Issue [#12](https://github.com/Raing5Days/PixWit/issues/12)）
  - 已实现（已实机验收，PR [#13](https://github.com/Raing5Days/PixWit/pull/13) / merge `15ecda8`）：画廊 `List` 改为通过 `contentStyle` 设置统一 `padding: 16` 与行 `gap: 14`，行容器使用 `flexDirection: "row"` + `gap: 14` 并移除会被列表忽略的 `style.padding`/`marginBottom`；`computeGridColumns` 使用同一间距常量。视频卡片接入异步封面链路，按路径 + mtime + 尺寸缓存，优先提取 1.0s 帧、失败回退首帧 0.0s，统一 `objectFit: cover` 并叠加播放标识/时长角标；缩略图后台队列回报失败路径，前端过滤失败项避免重复请求，失败/生成中显示克制占位。新增缓存键、视频封面缓存、坏视频失败回报与网格间距回归测试，`nsh check` 通过，`nsh test` 105/105 通过；用户实机确认真实封面与间距正常。
- [x] **默认图片查看器冷启动首次打开卡死（2026-12-19 实机反馈）**：PixWit 后台未运行时，通过系统默认图片查看器（关联到 PixWit）打开图片，首次会卡在加载/预览阶段无法显示；再次打开同一图片才恢复正常。（Issue [#14](https://github.com/Raing5Days/PixWit/issues/14)）
  - 已实现（已实机验收，PR [#15](https://github.com/Raing5Days/PixWit/pull/15) / merge `d7df8ca`）：根因是首次冷启动直开后，`ViewerWindow.openDirectMediaFile` 以 `setTimeout(..., 0)` 同步调用 `listGalleryImages`，Rust 在 UI 线程同步执行 `gallery::sync_folder` 全目录遍历 + 未索引图片尺寸解码 + SQLite 写入；QQ 原图目录（1316 文件约 665 MB）未建索引时阻塞事件循环约 15 秒，二次打开因已有索引而正常。修复：Rust 新增 latest-wins 后台画廊工作线程 `request_gallery_list` / `poll_gallery_list`（后台完成目录索引与查询，旧同步导出保留兼容）；查看器画廊刷新与直开合并改为异步请求 + 24ms 轮询并按 requestId 忽略过期/进行中响应，图片首帧仍立即显示且不覆盖直读/内存命中状态，关闭查看器即作废轮询；空画廊显示后台索引提示。新增 Rust 异步索引/过滤回归测试与前端响应判定测试，`nsh check` 通过、`nsh test` 107/107 通过；正式版本地替换后用户实机确认未索引目录冷启动首次打开正常。
- [x] **统一查看器（图片/视频）与编辑链路体验问题（抽象待细化）**：用户反馈视频查看（包括图片查看）与编辑功能仍存在问题，具体复现场景与期望行为待用户后续补充；暂作为一个统一的质量跟踪项保留，细化后再拆分具体缺陷与验收条件，不提前臆测范围。（Issue [#2](https://github.com/Raing5Days/PixWit/issues/2)）
  - 实机验收（2026-12-20）：用户确认当前查看器与编辑链路状态可接受，抽象项关闭；后续具体问题继续按独立 Issue 跟踪（如图片拖拽抖动 [#24](https://github.com/Raing5Days/PixWit/issues/24)）。
- [x] **GitHub Issues 入口与公开协作配置（已完成）**：仓库 `Raing5Days/PixWit` 为公开仓库（`visibility=PUBLIC`、`private=false`），默认分支 `perf/optimization`；fork 的 Issues 开关曾为关闭状态（`has_issues=false`），已于 2026-12-19 由管理员开启（`has_issues=true`，Discussions 暂未开启）；开启后看板中 8 个未关闭条目已同步创建 GitHub Issues #1–#8，后续以 Issues 跟踪并保留本看板。上游 `yun-cun-li/PixWit` 的 Issues 为开启状态。
  - 处理记录：执行 `PATCH repos/Raing5Days/PixWit -F has_issues=true` 成功，Issues 入口已可用；后续无需再执行启用步骤。
- [x] **录屏 `.tmp` 临时文件与原子落盘（类 Firefox 下载体验）**：录制/封装阶段先写入临时文件，成功校验后再切换为最终 `.mp4`，失败或取消时清理临时文件；避免半成品以最终文件名出现在目录中，让停止与保存过程更丝滑。（Issue [#3](https://github.com/Raing5Days/PixWit/issues/3)）
  - 设计要点：目标目录写临时文件（如 `.rec_<stamp>.mp4.tmp`）或独立 staging 目录 + 同卷原子改名；后台封装完成后校验时长/流信息，再原子替换为最终 `rec_<stamp>.mp4`，成功后才 reveal 与写入历史；失败/取消清理 tmp 并提示；启动时扫描清理残留 tmp（或提供恢复入口）；保留当前停止非阻塞与退出时同步收尾，补充阶段状态（录制中 → 封装中 → 校验 → 完成）与磁盘空间/并发检查。
  - 验收：停止后界面立即响应；资源管理器/历史中只在成功时出现最终文件；取消/失败/异常退出不残留半成品；同名文件不静默覆盖；无头单测覆盖临时命名、原子替换、清理与失败分支。
  - 实现（已实机验收）：[media.rs](app/ext/pixwit-native/src/media.rs) 录制输出改为先写 `Videos/PixWit/.pixwit-tmp/<stamp>/recording.mp4` 与 `audio.wav`；停止后后台 `pixwit-record-finalize` 按 `muxing → validating → saving → done/failed` 上报阶段（前端状态条显示「正在封装音频… / 正在校验 MP4 完整性… / 正在保存到目标目录…」）。`validate_mp4_container` 对暂存文件做体积 + `ftyp` + `moov` 轻量校验，通过后再次检查目标重名并用同卷 `fs::rename` 原子提升为最终 `rec_*.mp4`（失败回退 copy+delete），仅成功后 reveal/写历史；任何失败路径清理 staging 目录。启动时调用 `cleanupStaleRecordingTemps` 清理 `.pixwit-tmp` 残留；退出时 `stopRecordingBlocking` 等待后台收尾。限制：当前为容器级轻量校验而非完整时长/音轨探测，未添加磁盘空间预检。`nsh check` 通过；`nsh test` 124/124 通过（含 Rust 媒体校验/导出配置与既有录屏单测）；待实机完成录屏与异常退出验收。
  - 实机验收（2026-12-20）：用户确认临时文件与原子落盘功能可用，条目关闭；同时反馈停止录制后的收尾速度比之前变慢，另建性能回归 Issue [#26](https://github.com/Raing5Days/PixWit/issues/26) 跟踪分段耗时与优化。
- [x] **自定义全局截图快捷键（默认 `Alt+W`，可更换）**：当前 `CAPTURE_SHORTCUTS = ["alt+w"]` 固定，不便于不同键位习惯；改为默认仍为 `Alt+W`，允许用户按自己习惯在偏好设置中录制并替换唯一的全局捕获热键。（Issue [#4](https://github.com/Raing5Days/PixWit/issues/4)）
  - 设计要点：保持单一全局捕获热键（不新增第二个采集热键）；设置页支持录制新组合、冲突检测、注册失败提示并回退 `Alt+W`、恢复默认；持久化到 `settings.json`，启动与设置变更时注销旧键/注册新键；校验修饰键组合是否合法及是否被系统占用；同步更新 `AGENTS.md` 约束（按本需求放开固定 `Alt+W`）、NSH 知识库、手册/快捷键页与单测。
  - 实现（已实机验收）：新增 [captureShortcut.ts](app/captureShortcut.ts) 统一规范化（只接受至少一个修饰键 + 主键，排序为 `ctrl/alt/shift/win+key`，非法输入回退 `alt+w`）与键盘事件转换；偏好设置新增快捷键录制按钮（`Esc` 取消、记录新组合、非默认时显示恢复默认），`Settings`/Rust `AppSettings` 新增并持久化 `captureShortcut`（Rust `normalize_capture_shortcut` 同步兜底）。[App.tsx](app/App.tsx) 启动加载后只注册当前唯一采集键，180ms 主循环检测设置变化时注销旧键再注册新键；`GlobalShortcut.register` 拒绝时记录日志、提示并自动回退注册 `Alt+W`（同步写回设置），退出时注销。托盘 tooltip/菜单与胶囊 tooltip 使用动态快捷键标签；已同步更新 `AGENTS.md`、`app/README.md`、`README*`、`docs/USER_GUIDE.md` 与 `docs/guide/*`。`nsh check` 通过；`nsh test` 124/124 通过（含快捷键规范化/事件转换/冲突退避单测）；待实机验证录制按键焦点、实际注册/注销与冲突回退行为。
  - 实机验收（2026-12-20）：用户确认自定义全局截图快捷键可用，条目关闭。
- [/] **OCR 文档化输出（Markdown / LaTeX / 类飞书文档级版面识别）**：在现有本地离线纯文本 OCR 基础上升级结构化输出，保持离线优先与现有快速纯文本路径。（Issue [#5](https://github.com/Raing5Days/PixWit/issues/5)）
  - 阶段 A（Markdown + LaTeX）：还原标题、段落、列表与阅读顺序；公式输出为行内或块级 LaTeX；支持 Markdown 复制与导出。
  - 阶段 B（类飞书文档级）：版面块分析（标题、正文、表格、代码、公式、图片区）；识别并裁剪内嵌图片区块，导出 Markdown 资产或富文本；探索表格/公式/图片组合的结构化文档输出。全程本地离线、不上传云端，补充模型体积/性能/降级策略与黄金样例回归测试。
  - 阶段 A + B 实现（无头自验通过，待实机验收）：新增/扩展 [ocr_markdown.rs](app/ext/pixwit-native/src/ocr_markdown.rs) 与 [ocr.rs](app/ext/pixwit-native/src/ocr.rs)，基于 OCR 行块坐标启发式还原标题层级、段落、无序/有序列表、GFM 表格、代码围栏、阅读顺序与版式块（标题/正文/表格/代码/公式/图区块），并做常见 Unicode 数学符号到基础 LaTeX 的转换；查看器 OCR 改为后台异步任务（`request_ocr_image_async` / `poll_ocr_image`），浮层支持 Markdown / 纯文本切换、复制当前视图与导出 `.md`/含图区块资源文档（`export_ocr_document` 裁剪内嵌图区块到伴生资产）。全程本地离线、不联网、不调用云模型。限制：公式识别为符号启发式而非通用公式 OCR，版式块与表格/图区块为规则推断而非类飞书富文本编辑器级模型；`nsh check` 通过；`nsh test` 124/124 通过（含 `ocr_markdown` 标题/段落/列表/表格/代码/LaTeX/非公式防误判单测，以及异步 OCR 与图区块裁剪导出单测）；实机查看器验收待完成。
  - 实机反馈（2026-12-20）：用户表示尚未测试完全，保持打开；Markdown 实用性有限由 #19 跟踪；另发现 OCR 输出与当前图片不一致（疑似串图/旧结果），由 #27 跟踪。
  - 实机复测（2026-12-21）：确认截图选区菜单 OCR 尚未提供 Markdown / LaTeX 结构化输出；图片查看器/编辑器 OCR 已能识别表格等结构，但输出质量仍不够好。该功能使用频率不高，先记录并延期，Issue 保持开放。
- [x] **MSAA / UIA 控件级选区探测**：在现有 DWM 顶层窗口吸附基础上，补齐窗口内子控件边界探测（输入框、按钮、侧栏、标签页等精细吸附）。
  - 已实现（已实机验收）：新增 [ui_probe.rs](app/ext/pixwit-native/src/ui_probe.rs)（UIA → MSAA `accHitTest` → HWND 回退）与 `requestUiProbe`/`pollUiProbe` 异步 FFI（同步 `probeUiControls` 导出已移除）；悬停顶层窗口时按 80ms/6px 节流探测，在窗口紫框内叠加主题色子控件高亮与类型/名称标签，点击优先吸附到最深子控件；子控件框内复用上次命中跳过重复 UIA/MSAA 探测，空结果退避至 160ms/12px，Rust 侧缓存线程内 `IUIAutomation`/cache request 并以线程内懒加载控件树缓存复用已发现的 rect 与子节点，降低悬停响应延迟；单测覆盖控件拾取/去重/格式化/复用节流与缓存 TTL 策略。
  - 性能修复（已实机复测）：控件探测改由 Rust 后台工作线程执行（`requestUiProbe`/`pollUiProbe`，latest-wins 合并请求 + 结果缓存），overlay 的 `onMouseMove` 只发请求并用 16ms 定时器异步取结果，不再在 UI 线程同步阻塞 UIA/MSAA 跨进程 COM 调用；移出窗口/开始拖拽/关闭 overlay 即取消等待，忽略过期结果。实机确认异步化后截图悬停不再卡顿；同步 `probeUiControls` FFI 导出已移除，`nsh check` 可拦截旧同步调用，经验已沉淀至知识库。
  - 性能优化（已实现，已实机验收）：定位 UIA 热路径瓶颈为 provider `FindAllBuildCache`（Chromium/OpenBitFun 每子项约 0.5–1 ms：n=21 约 11–16 ms、n=55 约 16–18 ms、n=35 约 25–28 ms）及逐节点元数据查询；改为 `rect_req` 只缓存 `BoundingRectangle` 做遍历、命中链按需 `BuildUpdatedCache(meta_req)` 取类型/名称/标签/HWND，并新增线程内 `tree_cache`（懒加载子节点列表、沿光标最小包含矩形下钻、最多 4 个窗口、空闲 TTL 600 ms 滑动续期 + 1.8 s 硬上限以限制陈旧布局）。临时桌面基准：同窗口后续探测 OpenBitFun 0.5–1.9 ms（此前单次 44.8–118.3 ms）、Windows 输入体验 1.2–1.6 ms（此前 9.1–34.2 ms）、Program Manager 约 0–0.1 ms（此前 59.3–63.4 ms）；以 100 ms 间隔连续扫描已缓存窗口 0–2.2 ms，无 600 ms 到期重建尖峰；首次冷探测仍约 25–67 ms（provider 首次建树，已由异步线程隔离）。本次验证：`nsh check` 通过；`nsh test` 75/75 通过（含新增缓存 TTL 策略单测）；用户实机确认控件吸附与悬停高亮已非常快、优化方向正确，条目收口为 `[x]`，后续若发现特定应用/控件特例再续开。
- [x] **贴图增强（局部裁剪 & 快捷键）**：在已完成的「剪贴板图文直贴」与「去底透明」基础上，补齐贴图二次局部裁剪；评估是否开放剪贴板直贴快捷键（需先核准热键规则）。
  - 已实现（已实机验收）：新增 `cropCurrentPin` FFI（裁剪结果入撤销栈并返回预览），贴图悬浮栏新增「裁剪」按钮，贴图内 `Ctrl+X` 进入/取消框选裁剪（`Esc` 取消），拖拽出矩形后按原始像素裁剪、同步窗口比例与尺寸并显示像素尺寸浮标。
  - 修复（已实机复测通过）：裁剪覆盖层补 `pointerEvents: "box-only"` 避免子遮罩拦截指针事件，释放时按起点与释放坐标重算选区，裁剪期间隐藏悬浮工具栏并聚焦贴图根节点；失败信息写入 `viewer_launch.log` 便于续查。用户已实机验证裁剪成功，条目收口为 `[x]`。
  - 热键评估结论：不开放新的全局剪贴板直贴快捷键，保持 `CAPTURE_SHORTCUTS = ["alt+w"]` 为唯一全局捕获热键；贴图内二次裁剪使用窗口本地 `Ctrl+X`。（注：P1 新增“自定义全局截图快捷键”条目后，仍只保留一个全局捕获键，但允许用户替换默认 `Alt+W`；已同步更新 `AGENTS.md` 与手册/快捷键文档。）
- [x] **WGC 硬件帧捕获 & WASAPI 双轨混音录屏**：升级 GDI 抓帧为 Windows Graphics Capture + 硬件编码、支持系统声/麦克风混音、录制红框闪烁、鼠标点击/按键高亮特效与录制实时标注。
  - 已实现（已实机验收）：新增 [wgc_capture.rs](app/ext/pixwit-native/src/wgc_capture.rs)（D3D11 帧池 + staging 裁剪，失败自动回退 GDI）与 [wasapi_audio.rs](app/ext/pixwit-native/src/wasapi_audio.rs)（WASAPI PCM16 48k 系统声 loopback + 麦克风混音，暂停补静音，停止后 ffmpeg AAC 封装进 MP4）；`start_recording` 探测 `h264_amf`/`h264_qsv`/`h264_nvenc`/`libx264` 并按可用硬件编码；录制区外侧 5px 新增闪烁红框（暂停转琥珀色）与指针穿透实时标注层；标注激活期间临时注册全局 `Esc`（仅标注模式生效，退出/停止即注销，不作为采集热键；被占用时回退标注层焦点）以支持 `Esc` 或右键退出，状态条标记与贴图裁剪/子控件高亮均跟随当前主题色；状态条显示 `采集 · 编码 · 音频` 元数据并提供标注/撤销/清空/暂停/停止，轮询状态/元数据更新去重；画面内叠加左/中/右键点击波纹与按键组合徽标；偏好设置新增「录制系统声 / 录制麦克风」开关。
  - 音画同步与性能改造（已实现，已实机复测通过）：新增 [recording_clock.rs](app/ext/pixwit-native/src/recording_clock.rs) 作为音视频共享 QPC 活动时钟，`StartGate` 让 WASAPI 采集线程与视频 worker 就绪后同一起点开闸；WASAPI 数据包与视频帧统一映射到活动时间线（暂停区间不计时，恢复分段衔接，起点前/暂停中旧包裁掉），视频按 `floor(active*fps)+1` 网格补齐，停止时先冻结同一时间戳再 flush 音频尾部与视频尾帧，随后仍以 `-c:v copy -c:a aac` 封装；`wasapi_audio.rs` 150ms 预缓冲、按 QPC 对齐/补静音/裁重叠、暂停/恢复分段与最终 flush 保留。
  - 响应速度改造（已实现，已实机复测通过）：`wgc_capture.rs` 移除每帧整帧 `fill(0)` 清零（保留上一帧缓冲，抓帧失败不再输出黑帧），帧等待 120ms→30ms、帧池轮询 4ms→2ms；按键特效采样线程轮询 4ms→8ms；前端拆分 `recElapsedSec` 与 `recState`，状态条计时每秒刷新不再触发全区域录制红框重绘，去掉红框透明层的 `boxShadow` 模糊层；录制实时标注的透明 Canvas 窗口改为首次点击「标注」时才懒创建（关闭录制仍清理）。
  - 停止流程改造（已实现，已实机复测通过）：`stop_recording` 改为非阻塞，先冻结共享时钟并置停止标志后立即返回「正在保存录屏…」，后台线程 `pixwit-record-finalize` 完成视频 worker join、WASAPI flush、WAV 与 MP4 封装；新增 `pollRecordingFinalize` FFI（前端 100ms 轮询）完成后才 reveal 文件并更新状态；新增 `stopRecordingBlocking` FFI 供应用退出时同步等待保存完成。
  - 实机反馈（已修并实机验收通过）：
    - **音视频不同步**：改用共享活动时钟统一音视频起止与暂停边界（原 WAV 独立时间线与视频帧率近似定时存在漂移/起止错位）；实机复测已正常。
    - **录制界面响应速度过慢**：WGC 抓帧热路径降开销、红框 overlay 去整区重绘/阴影、标注层懒加载；实机复测录制流畅性与交互响应正常。
    - **结束录制响应过慢**：停止按钮立即关闭录屏窗口并恢复胶囊，保存与封装转后台异步、轮询完成后提示与 reveal；实机复测停止响应与文件保存正常。
  - 录屏验收时验证：`nsh check` 通过；`nsh test` 74/74 通过（含新增 `recording_clock` 4 项共享时钟/开闸/帧音时长对齐单测与既有 Rust 探测/异步探测/音频/编码特效/时间线混音单测及前端控件吸附、贴图裁剪、录屏元数据/DPI 测试）；录屏三项已经用户实机验收通过（含流畅性），条目收口为 `[x]`，后续若发现问题再续开；截图悬停异步化已实机确认不卡顿，UIA 控件探测自身性能优化已在上一 P1 条目实机确认（当前全量基线 `nsh test` 75/75）。
- [x] **高性能查看器补齐 MP4 及常见基础视频格式（统一内置图片/视频编辑器）**：当前高性能查看器仅覆盖部分图片格式，需将 MP4 及常见基础视频格式纳入同一打开/查看链路；视频格式暂未覆盖的根因是内置视频编辑器尚未完善，目标是把视频编辑能力作为内置查看器的一部分，而非独立入口。
  - 交互形态：打开图片或视频时默认以展示/播放为主，仅当用户主动点击编辑选项后才进入编辑模式；保持查看/播放主链路的高性能，编辑界面不默认挤占大部分空间（多数场景无需编辑）。
  - 进展（已实现并实机验收）：查看器扩展 MP4/M4V/MKV/MOV/AVI/WebM 的目录合并、网格标识与本机原生 `<Video>` 播放（Space/←→/进度条拖动/倍速/静音/全屏/切项）；视频默认直接进入查看模式且不触发 ffprobe/抽帧/缩略图请求，打开失败提供重试、系统播放器与编辑回退。编辑器改为查看器内嵌 `MediaEditorPanel`（`MediaEditor.tsx`），保留异步 probe、原生播放、区间剪辑与后台导出，仅在点击「编辑」/`E` 后进入；已移除独立 `MediaStudioWindow` 窗口与托盘旧入口，退出/关闭统一清理会话；`nsh.json` 授予本地读取能力。最终无头验证：`nsh check` 通过；`nsh test` 84/84 通过（含媒体分类/参数提取/视频播放纯函数/目录合并、关联桥接与 Rust 单测）。
  - 实机问题修复（已实机确认）：修复视频预览一直停在「正在加载视频...」：根因是 `<Video>` 的 `onLoad` 已成功拿到 8s/640×360 后，加载回调里更新 `galleryItems` 与 `currentIsVideo()` 分支/`src` 依赖触发 `<Video>` 重新加载，随即 `onLoadStart` 将 `viewerVideoLoaded` 重置为 false，形成约 150ms 一次的重载死循环。现改为独立稳定信号 `viewerVideoSrc`/`viewerShowsVideo` 驱动 `<Video>`（不随画廊元数据更新重算），加载成功仅在宽高/时长确有变化时回写画廊、且不再无条件 `seek(0)`；实测测试视频 `onLoadStart → onLoad` 仅一次（打开到就绪约 0.6s），可直接显示首帧并播放（进度 00:06/00:08）。
  - 实机复测（2026-12-21）：正式安装版打开视频实际大概不到 1 秒，速度可接受，但仍有明显顿挫感。按 enhancement 保留，暂不启动专项优化；后续需用分段耗时确认慢点。
  - 文件关联补齐（已实机验证）：Rust 新增统一 `MEDIA_EXTENSIONS`（图片 7 + 视频 MP4/M4V/MKV/MOV/AVI/WebM）替换原仅图片后缀表，`get/setFileAssociations` 的注册/取消/检测与 HKCU 操作覆盖全部 13 项；ProgID 显示名与描述更新为「PixWit 媒体查看器」；设置页改为「图片 / 视频查看器与默认文件关联」，按「图片」「视频」分组展示可勾选后缀并更新提示文案；单测新增媒体后缀表完整性与视频后缀归一化/关联条目断言。
  - 开发宿主直开终端警告修复（已实机验证）：根因是开发宿主 `nsh-app-pixwit-native-windows-host.exe` 为控制台子系统且不读取 `singleInstance`/`fileTypes`，右键「打开方式 → PixWit」把 `%1` 直接传给它会弹出终端并打印 `WARN nsh_windows_host unknown argument <path>`，同时另起第二个开发实例。现 `assoc.rs` 在开发模式下生成 `%LOCALAPPDATA%/PixWit/dev-open-bridge.vbs` 并通过 `wscript.exe //nologo` 静默写入 `open_queue`（UTF-16LE，Rust 端兼容 UTF-8/UTF-16LE 读取），由当前 `nsh run` 实例在 180ms 轮询内打开查看器；若开发实例未运行则提示先 `nsh run`；正式 `PixWit.exe` 仍直接注册自身路径。已同步当前 HKCU 关联命令并用测试视频实测：命令由 `wscript` 静默执行，`ipcPendingOpen`/`openImageFileInViewer` 生效且弹出视频查看器，进程仍只有原宿主 PID 26576，无新增宿主/终端窗口；条目收口为 `[x]`。（注：本机已安装正式版并切换 HKCU 13 项关联至正式版 exe，同时清理 `dev-open-bridge.vbs`、`open_queue` 与旧 Applications 宿主注册；下述开发桥接仅保留给 `nsh run` 实机调试使用。）

---

## P2 — 进阶编辑与扩展工具

- [x] **看图编辑补全（打印与编辑保存体验）**：用户确认系统打印正常；按用户决定移除透视校正。调整尺寸和快速裁剪改为生成未保存预览，由用户选择覆盖原图、新建图片或取消。（Issue [#6](https://github.com/Raing5Days/PixWit/issues/6)）
  - 用户反馈四角可点击但无法持续拖动，类似此前视频进度条问题。用户决定不再投入修复透视校正，已删除四角交互、几何逻辑和 native 实现，仅保留正常工作的系统打印入口。
  - 本地改为编辑预览流程。resize/crop 通过后台 worker 生成预览，不立即写文件，预览条提供「覆盖原图」「新建图片」「取消预览」。新文件采用唯一文件名创建，覆盖使用 Windows 原子替换，并检查源文件是否被外部修改。确认保存也走后台，切图不撤销已确认的保存，保存失败保留当前预览供重试。PNG/JPEG/静态 WebP 可覆盖，其他不支持安全覆盖的格式只提供新建。
  - 查看器旋转后复制使用当前图像像素，未保存预览也可直接复制。解码和 DIB 内存准备在后台完成，切图、旋转、预览变化和关闭会作废旧复制请求。预览期间 OCR、打印、导出、贴图和删除会提示先保存或取消，避免处理到磁盘原图。同秒内修改会刷新索引、原图与缩略图缓存。
  - 无头验证已完成，`nsh check` 通过，`nsh test` 148/148，`cargo +1.100.1 test --manifest-path app/ext/pixwit-native/Cargo.toml` 101/101，文档站构建通过。回归覆盖四个旋转方向的像素、取消与过期复制、预览不落盘、确认保存后切图、文件占用失败重试、外部修改保护和同秒缓存刷新。已于 2026-12-21 更新并启动正式安装版 `C:\Users\wty80\AppData\Local\Programs\PixWit\PixWit.exe`，31 个程序与资源文件均与本轮打包产物 SHA-256 一致，旧安装文件已备份，保留设置、历史与离线依赖。已打开独立的 2400×1440 测试图。用户随后确认「预览保存和旋转后复制都没问题了」，本轮正式安装版实机验收通过，并授权提交 PR，在 CI 全部通过后合并并关闭 #6。
- [x] **专业音视频 / GIF 剪辑增强**：在已完成的单段/中间删段 + 胶片时间轴 + 异步进度导出基础上，补齐多段删减、音频波形与关键帧吸附、倍速调速与 GIF 逐帧编辑。（Issue [#7](https://github.com/Raing5Days/PixWit/issues/7)）
  - 实现（已实机验收）：[mediaStudioLogic.ts](app/mediaStudioLogic.ts) 新增多段删减区间校验/保留片段求补集、关键帧吸附（0.35s 容差）、倍速范围规范化（0.25x–4x）、成片时长估算与 `audioWaveformBars` 音频波形时间对齐；Rust [media.rs](app/ext/pixwit-native/src/media.rs) 导出请求支持 `segments`/`speed`（trim/concat 滤镜拼接 + `setpts`/`atempo` 倍速），新增异步 `request_video_timeline_async` / `poll_video_timeline`、`request_video_filmstrip_async` / `poll_video_filmstrip`、`request_gif_frames_async` / `poll_gif_frames`、`start_gif_frame_export` / `get_gif_frame_export_status`。[MediaEditor.tsx](app/MediaEditor.tsx) 时间线扩展为缩略图胶片 + 音频波形条 + 关键帧刻度 + 多段删减/保留区间可视化，提供倍速、多段删减、关键帧吸附并异步导出。新增 [GifFrameEditor.tsx](app/GifFrameEditor.tsx) 与 [gifEditorLogic.ts](app/gifEditorLogic.ts)，查看器可打开 GIF 逐帧编辑：异步解码帧、重排/复制/删除、逐帧延迟编辑、导出进度与结果卡片；`buildGifEditRequest` 序列化 payload。限制：波形/关键帧提取时长与大型 GIF 帧数受 `GIF_MAX_EDIT_FRAMES=600` 上限；`nsh check` 通过；`nsh test` 124/124 通过（含多段校验/吸附/倍速/波形条/GIF 帧时间线与 Rust 段/倍速/GIF 导出/时间线单测）；待实机确认剪辑面板交互、倍速/多段导出成片和 GIF 逐帧导出。
  - 实机验收（2026-12-20）：用户确认按键帧级剪辑功能已实现，条目关闭；实机发现的「吸附关键帧始终吸最左」问题由 #21 跟踪。
- [/] **编辑器开启「吸附关键帧」后始终吸附到最左侧关键帧（2026-12-20 实机反馈）**：时间线拖动开启吸附后，播放头/边界始终跳到最左关键帧（如 4.0s），无法吸附到指针附近的关键帧。（Issue [#21](https://github.com/Raing5Days/PixWit/issues/21) / PR [#32](https://github.com/Raing5Days/PixWit/pull/32)）
  - 实现（无头自验通过，待实机验收）：根因有两层，一是时间线 `onPanResponderMove` 用 `locationX`，命中缩略图/胶片条子视图时退化为子视图局部坐标导致映射落回左侧并吸附最左关键帧；二是 `I/O` 设点取 `playheadSec()` 未走吸附。修复为轨道外层 `pointerEvents: "box-only"`、胶片条容器与每个缩略图 `pointerEvents: "none"`，并用 `pointerTrackLogic` 在 Grant 时冻结 `timelineTrackOriginPageX`、Move 按 `pageX - origin` 映射（`stopAllEditorWorkers`/Release/Terminate 清零）；新增 `resolveEditorSnapTime` 统一轨道拖动与 `setInPointFromPlayhead`/`setOutPointFromPlayhead`（按钮与 I/O 快捷键）的吸附/限幅逻辑。补齐轨道原点与吸附回归测试，`nsh test` 130/130，待实机验收。
- [x] **扩展与效率工具**：多语言翻译、AI 图像解读、多语言 i18n 与明暗主题切换（表格识别/公式识别已并入上方 OCR 文档化输出条目）。（Issue [#8](https://github.com/Raing5Days/PixWit/issues/8)，已关闭）
  - 实现（部分已实机验收，Issue 已关闭）：[theme.ts](app/theme.ts) 支持 `dark/light/system` 与 6 套预设浅色配色（`LIGHT_THEMES`），`getSystemLightTheme` 读取 Windows 应用明暗，`system` 模式主循环约每 1.5s 刷新并响应变化；主题变更仅在真实配色/模式变化时通知，避免无效重绘。偏好设置新增模式切换与简体中文 / English 切换并持久化 `themeMode`/`locale`。[i18n.ts](app/i18n.ts) 提供完整双语目录 `EN`/`ZH`（`isCatalogComplete()` 保证 key 对齐）、`t`/`tr`/`translateWithLocale`/`interpolate`；主要文案已接入偏好设置、托盘菜单/悬浮胶囊/录屏状态条、媒体查看器（网格/标题栏/HUD/OCR/解读/透视/状态提示）、内嵌视频编辑器、GIF 逐帧编辑器、目录/视频选择器与窗口标题，语言切换时托盘与已打开窗口标题同步刷新。本地离线图像解读通过 `request_image_insight_async` / `poll_image_insight` 后台执行（缩略色板、亮度/对比度/边缘密度、结构/版式提示；本机 OCR 可用时附带离线 OCR Markdown），界面明确无联网、无外部大模型、不写入历史。限制：未实现在线翻译/云端 AI 解读；截图选区/标注浮层与贴图/长截图等次要界面仍以中文为主，未全量接入 i18n；`nsh check` 通过；`nsh test` 124/124 通过（含主题模式/浅色调色板/主题变更去抖/i18n 完整性与动态文案/本地解读 async 单测）。
  - 实机验收（2026-12-20）：用户确认明暗主题、浅色适配与界面语言 i18n；保留「本地离线解读」现状不变，明确不需要 AI 图像解读/在线翻译，Issue #8 已关闭。
- [x] **截图选区工具栏 OCR 旁新增「翻译」入口**已在 OCR 后、录屏前接入 `SelectionTranslateButton`，使用 SVG 与响应式 `tintColor`，保持 28px 高度、边框、圆角和交互样式。工具栏按实测尺寸定位并允许窄屏换行。（Issue [#31](https://github.com/Raing5Days/PixWit/issues/31)）
  - 点击显示「翻译功能待接入，当前选区保持不变」，不调用 OCR 或网络。翻译链路、源/目标语言及结果交互由 [#37](https://github.com/Raing5Days/PixWit/issues/37) 单独跟踪。已补无头交互和深浅主题回归，用户于 2026-12-21 开发版本机验收后反馈「目前没问题」，本轮入口范围验收通过，未替换正式版。
- [ ] **落实截图选区翻译链路与结果交互**由 [#37](https://github.com/Raing5Days/PixWit/issues/37) 跟踪。后续明确语言选择、翻译提供方、结果展示、取消及失败处理，本轮只登记需求。
- [x] **录屏已保存后的暂存清理失败提示**通过独立警告队列与 `pollRecordingCleanup` 一次性送达，复用后台检查并在退出屏障后消费。保留已保存状态与 reveal，提示最终文件和残留目录，队列不被下次录制重置。（Issue [#35](https://github.com/Raing5Days/PixWit/issues/35)）
  - 已补清理失败注入、成功状态保持、跨录制队列与前端消费回归。2026-12-21 开发版正常录屏成功保存并发起打开，用户反馈「目前没问题」，本轮验收通过。清理失败的独立系统通知与退出异常边界由故障注入/契约测试覆盖，本轮未在桌面实机触发。
- [x] **录屏 panic/spawn 失败路径计时准确性**通过固定入口 queue、显式回收 worker/audio 后同步清理一次实现。分别测量回收与 cleanup，中断阶段记录 null/na，保留已完成阶段耗时。（Issue [#36](https://github.com/Raing5Days/PixWit/issues/36)）
  - 已补 panic、阶段中断、spawn 失败与清理失败故障注入测试。2026-12-21 开发版实机正常录屏日志显示 finalize 成功，总耗时 196.4 ms，停止请求至 UI 完成 209.7 ms，各阶段计时正常输出。用户反馈「目前没问题」，本轮验收通过。panic/spawn 失败本轮未实机触发。本次为自行复核，未进行独立代理审查。
  - 实现已由 PR [#38](https://github.com/Raing5Days/PixWit/pull/38) 合并至 `perf/optimization`，合并提交 `7c7c5bb2`。首轮 CI 测试 147/147，但报告目录缺失导致写入失败，已补目录创建并执行 JUnit 回归验证；修复后远端 Docs build、Windows `nsh check`、`nsh test` 147/147、Rust 单测 101/101 全部通过。
  - #31/#35/#36 本地验证通过，`nsh check`、`nsh test` 147/147、`cargo +1.100.1 test --manifest-path app/ext/pixwit-native/Cargo.toml` 101/101、`npm run build` 与 `git diff --check`。文档构建发现并修正 6 处既有失效链接。用户已完成本轮开发版本机验收。PR 检查流程新增文档构建、Windows `nsh check`、`nsh test` 与 Rust 单测，远端 CI 结果以 PR Checks 为准。正式版尚未部署。
- [x] **浅色模式截图选区菜单文字不可见（2026-12-20 实机反馈）**：截图选区浮层在浅色主题下出现深色文字压在硬编码深底上，以及工具栏/提示/拾色器等仍使用硬编码深色背景导致文字难以辨认。（Issue [#17](https://github.com/Raing5Days/PixWit/issues/17)）
  - 实现（无头自验通过；PR [#29](https://github.com/Raing5Days/PixWit/pull/29) / commit `11fcff3`，merge `04e4fc4`）：`RegionSelectorOverlay` 移除顶层 `getTheme()` 捕获，改为动态闭包读取当前主题；尺寸胶囊、初始操作提示、拾色器 HUD、主工具栏、OCR/录屏/长截图胶囊、二级样式条、toast 统一改用 `glassToolbar/glassSubBar/borderHairline/borderDivider/textPrimary/textSecondary/violetTint/dangerText/successText/accent*` 等语义 token；同步修复悬浮胶囊截图图标/拖拽条及便签悬停工具条/toast。`nsh check` 通过，`nsh test` 126/126 通过。
  - 实机验收（2026-12-20）：用户确认截图菜单栏等浅色对比正常；Issue 已由 PR #29 合并自动关闭，条目收口。
- [x] **浅色设置界面失去随主题色变化的轻微色调（2026-12-20 实机反馈）**：浅色模式下 6 套预设折叠为同一套中性白，`bgCanvas/bgSurface/bgCard` 与边框缺少各自主题色相的浅色氛围。（Issue [#18](https://github.com/Raing5Days/PixWit/issues/18)）
  - 实现（无头自验通过；PR [#29](https://github.com/Raing5Days/PixWit/pull/29) / commit `11fcff3`，merge `04e4fc4`）：`theme.ts` 新增每套预设独立的 `LIGHT_SURFACES`（`bgCanvas/bgSurface/bgElevated/bgWell/bgFooter/bgDialog/bgBar/bgSidebar/bgList/glass*/canvasBacking/bgCard/borderHairline/borderCard/borderDivider`），保留低饱和同色相浅色 tint；偏好设置既有的 `S.bgCanvas/S.bgSurface/S.borderHairline` 直接生效。新增 6 套浅色主题分色断言。
  - 实机验收（2026-12-20）：用户确认其余浅色主题对比正常；Issue 已由 PR #29 合并自动关闭，条目收口。
- [x] **浅色模式视频/媒体浮层徽标黑字压深底（2026-12-20 实机反馈）**：浅色主题下视频卡片类型/时长角标、加载/缓冲与透视提示等使用 `textPrimary` 变深色，但背景仍是硬编码深色遮罩，出现黑字压深底不可读。（Issue [#23](https://github.com/Raing5Days/PixWit/issues/23)）
  - 实现（无头自验通过；PR [#29](https://github.com/Raing5Days/PixWit/pull/29) / commit `11fcff3`，merge `04e4fc4`）：`ThemePalette` 新增成对遮罩 token `overlaySurface/overlaySurfaceStrong/overlayForeground/overlayDangerForeground`，深浅主题均保持深底浅字；应用于 `ViewerWindow` 视频卡片徽标、加载/缓冲、透视提示及 `MediaEditor` 缓冲浮层。新增遮罩底亮度与前景对比度回归测试（对白底合成后对比度 > 4.5）。
  - 实机验收（2026-12-20）：用户确认其余浅色主题对比正常；Issue 已由 PR #29 合并自动关闭，条目收口。
- [x] **浅色主题视频加载态禁用播放/暂停按钮白字压浅底（2026-12-20 实机反馈）**：视频加载中按钮禁用态背景为近白 `V.bgCard`，文字仍固定 `V.textOnAccent`，浅色主题下几乎不可见，只剩空白按钮。（Issue [#30](https://github.com/Raing5Days/PixWit/issues/30) / PR [#32](https://github.com/Raing5Days/PixWit/pull/32)）
  - 已实现并用户确认 pass：`theme.ts` 新增成对禁用态颜色 `resolveDisabledControlColors`（底色 `bgSubtle` + 前景 `textSecondary`）；`ViewerWindow` 播放/暂停按钮按禁用态成对切换背景与文字，禁用时 hover 也保持禁用底色；新增 12 套深浅调色板的对比度回归测试。PR #32 已合并，Issue 已关闭。

---

## Done（已收口里程碑）

- [x] **v2.1.7-nsh.2 — PR #39 合并后的本地正式版发布（2026-12-21）**
  - 已确认当前开放 Issue 只有 #5、#19、#22、#37，均为 enhancement 或待定方案，没有可直接修复的 bug 类型 Issue。
  - 发布内容：PR #39 合并后的预览编辑确认保存、旋转后复制当前显示像素、系统打印保留、透视校正入口移除，以及对应回归测试和文档同步。
  - `nsh check`、`nsh test` 148/148、Rust 101/101、`npm run build` 均通过。便携包 `PixWit-v2.1.7-nsh.2-windows-x64.zip` SHA-256 为 `374cacfde82c93a3159d69829995177a11a748aff136245da297759a37df5baf`，包内 `PixWit.exe` FileVersion 为 `2.1.7.2`。
  - 已从 `app/.nsh/out/PixWit` 替换正式版 `C:\Users\wty80\AppData\Local\Programs\PixWit`，替换前确认目录均为 31 个文件且当时无 PixWit 进程。设置、历史和 `%LOCALAPPDATA%\PixWit` 离线依赖未触碰。

- [x] **正式版安装清理、文档对齐与仓库分支收敛（2026-12-19）**
  - **正式版安装与关联切换**：本机正式版位于 `C:\Users\wty80\AppData\Local\Programs\PixWit\PixWit.exe`（ProductVersion `2.1.7` / FileVersion `2.1.7.1`），bundle 含 `nsh/`、`dxcompiler.dll` 与许可证；登录启动项 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 的 `io.github.raing5days.pixwit` 及开始菜单快捷方式 `Start Menu\Programs\PixWit\PixWit.lnk` 均指向新目录。图片 7 + 视频 6 共 13 项后缀的 HKCU 关联、`PixWit.Image`、`PixWit.exe`、`Applications\PixWit.exe` 的 `shell\open\command` 均已切换正式版；清理了 `dev-open-bridge.vbs`、`open_queue` 与 `Applications\nsh-app-pixwit-native-windows-host.exe` 旧注册。Windows 视频 `UserChoice` 仍由系统媒体 AppX 占据，Open With 已指向新版 PixWit。
  - **旧闭源版卸载**：按用户明确授权卸载旧闭源版 1.22.3；`C:\Users\wty80\AppData\Local\PixWit\PixWit.exe`、旧 Qt DLL、快捷方式、卸载注册表项与临时备份已清除；保留共享依赖 `ffmpeg.exe`、`ffprobe.exe`、`onnxruntime.dll`（含 `models/` 离线 OCR 模型与字典）及用户数据（`settings.json`、`history.db`、`ScreenshotHistory`、`icons`、`thumb_cache`、`viewer_launch.log`）。
  - **文档与站点对齐**：重写 `README.md`、`README_EN.md`、`README_WEB.md`、`app/README.md`、`docs/USER_GUIDE.md`；重写 VitePress 配置、首页组件与全部 guide/faq/tips 手册页，删除旧 `scripts/` Qt/CapStep 构建发布脚本、顶层 `.vitepress/`、`docs/USER_GUIDE.html`、根 `latest.json`、`start_server.sh` 与未实现的 AI 解读/表格提取/翻译页面；`docs/public/latest.json` 更新至 `v2.1.7-nsh.1`，`.github/workflows/deploy.yml` 触发分支改为 `perf/optimization`。
  - **分支收敛**：GitHub 默认分支切换为 `perf/optimization`，删除已完全合入的远端与本地旧 `main`（`7d4a5ad`）；本地保留 `upstream` 远端作为 GPL 归属参考。
- [x] **v2.1.7-nsh.1 — 高性能视频查看器、WGC/WASAPI 异步录屏、贴图裁剪与媒体文件关联**
  - 统一高性能查看器纳入 MP4/M4V/MKV/MOV/AVI/WebM 原生播放与按需内嵌 `MediaEditorPanel` 编辑，移除独立 MediaStudio 窗口，修复 `<Video>` 重载死循环；
  - 录屏升级 WGC 硬件帧捕获 + WASAPI 系统声/麦克风双轨混音 + 硬件编码探测、共享 QPC 音画同步时钟、非阻塞停止与后台封装、实时标注 Esc/右键退出与响应性能优化；
  - 扩展图片/视频共 13 项文件关联，开发宿主通过 `dev-open-bridge.vbs` 静默转发打开队列，消除控制台警告与双实例；
  - 完成 UIA/MSAA 子控件级吸附异步化与缓存性能优化、贴图局部裁剪与本地 `Ctrl+X`；`nsh check` 通过，`nsh test` 84/84 通过，均已经实机验收。
- [x] **v2.1.6-nsh.1 — 1:1 极速 `Alt+W`、滚动长截图重做与全窗口即时主题 (`bdaf8ea`)**
  - 新增 [gdiplus_jpeg.rs](app/ext/pixwit-native/src/gdiplus_jpeg.rs) 原生 `gdiplus.dll` SIMD Q90 JPEG 编码，严格保留 1:1 清晰度；`2560×1600` 实测编码 `1,052.7ms → 36.8–44.2ms`，`Alt+W` 端到端 `1,143ms → 137–150ms`（提速 ~8.3×），并修复 `--icon` 启动参数误弹看图器；
  - 彻底重做 [scroll_capture.rs](app/ext/pixwit-native/src/scroll_capture.rs)（纵/横）：独立 Rust 后台线程自动监听手动滚轮并两阶段拼接（纹素加权 + 2D 像素对齐），自动滚配备 `ESC`/点击/移出选区/连续 2 帧无进展三重安全停机，搭配四角穿透范围框与非阻塞控制条；
  - 修复全应用 6 个窗口主题切换即时刷新、贴图拖动全局坐标零抖动、录屏与剪辑解耦及后台异步抽帧/胶片队列；
  - 补齐折线标注、谐波智能涂抹、自定义平铺水印与看图器单页 PDF 导出/比例压缩/快速裁剪；补齐 `PerMonitorV2` + `longPathAware` 清单、渐进式披露 `AGENTS.md` 与安全 Hook 护栏（53/53 无头测试通过）。
- [x] **v2.1.5-nsh.1 — MediaStudio 可视化重构、跨屏录屏与屏幕拾色器 (`2b6df41`)**
  - 完成 [MediaEditor.tsx](app/MediaEditor.tsx) 影院预览区、8 帧缩略图胶片双滑块时间轴、MP4/GIF 剪辑语义统一、异步 `-progress` 导出与取消、导出估算与快捷键；
  - 完成全屏跨屏/副屏录屏、自研暗色 [VideoPickerWindow.tsx](app/VideoPickerWindow.tsx)、便携依赖诊断与 `finalize-release.ps1`；
  - 完成选区 8× 像素放大镜拾色器（`C` 复制 `#HEX` / `Shift+C` 复制 `RGB`）、自由画笔/序号步标/局部模糊、剪贴板图文直贴与贴图去底、看图收藏与多格式导出及 [BENCHMARK_V2.md](docs/BENCHMARK_V2.md)（空载内存 `~10.1 MB` vs 闭源 `~141.4 MB`，降低 ~93%）。
- [x] **v2.1.4-nsh.1 — 6 套颜色主题预设与 4 层动态图标切换 (`1392ede`, `40ef9c2`)**
  - 完成紫罗兰/钴蓝/翠绿/琥珀/绯红/极简灰 6 套主题与托盘/标题栏/任务栏 `WM_SETICON`/关联后缀 `.ico` 四层联动切色；
  - 完成单实例队列 IPC 原子化、文件关联路径精确校验、SQLite `busy_timeout`、全应用暗色无边框窗框与 `ESC` 分级回退。
- [x] **v2.1.2-nsh.1 — 独立图片预览器 + HKCU 免 UAC 后缀关联 (`d764a1f`)**
  - 新增 [assoc.rs](app/ext/pixwit-native/src/assoc.rs) 注册 `.png/.jpg/.jpeg/.webp/.bmp/.gif/.ico` 并检测 Win11 24H2 `UserChoiceLatest\ProgId`；打通单实例直开/拖放打开与全套看图快捷键。
- [x] **v2.1.1 — 自研暗紫目录选择器 & HiDPI / 贴图体验修复**
  - 替换 WinForms 目录窗为 [FolderPickerWindow.tsx](app/FolderPickerWindow.tsx)；修复全屏遮罩挤压与箭头 1:1 比例；支持贴图滚轮等比缩放与双击关闭。
- [x] **v2.1.0-nsh.1 — 超高效图片查看器 + 本地离线 OCR + 屏幕录制 + 偏好设置**
  - SQLite WAL 索引 + 零重编码原图 LRU + mpsc 缩略图队列；`ort` 本地离线 PaddleOCR；GDI `rawvideo` 无窗录屏与高清 GIF 导出；持久化偏好设置。
- [x] **v2.0.0-nsh.1 — NSH Mixed 核心闭环与紫色品牌重构**
  - 完成 Win32 GDI/DWM 抓图、剪贴板去重、悬停窗口吸附、8 手柄精调、`Alt+W` 唯一热键、`<Canvas>` 实时标注预览与 1:1 原地贴图，移除旧版 Qt6/C++ 源码。
- [x] **v1.22.3-perf.1 — Fork 与 Qt6/C++ 首批性能优化发版**
