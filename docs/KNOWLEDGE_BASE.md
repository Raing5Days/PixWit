# PixWit 本地研发知识库

> 适用范围：`D:\Proj\PixWit_2开`（`perf/optimization` 及后续分支）。
> 配套硬约束见 [CONSTRAINTS.md](CONSTRAINTS.md)，领域词汇见 [GLOSSARY.md](../GLOSSARY.md)，工程速查（编号、命令、坐标与日志字段）见 [WORKFLOW_REFERENCE.md](WORKFLOW_REFERENCE.md)，NSH 平台细节见 [NSH_KNOWLEDGE_BASE.md](https://github.com/Raing5Days/PixWit/blob/perf/optimization/docs/NSH_KNOWLEDGE_BASE.md)，任务状态与验收记录统一见 [GitHub Issues](https://github.com/Raing5Days/PixWit/issues)。
> 最近更新于 2026-12-27。

## 1. 使用方式

1. **修 Issue / 提 PR 前**：先按关键词搜索本文件和 `CONSTRAINTS.md`，确认是否命中已有缺陷模式或硬约束。
2. **定位完成后**：判断根因是否能归入已有条目；若是新类型，新增 `KB-xx` 条目，不要只写一次性补丁说明。
3. **修复完成后**：
   - 在 PR 中注明命中的 `KB-xx` / 约束条目（编号或名称均可，速查见 [WORKFLOW_REFERENCE.md](WORKFLOW_REFERENCE.md)）；
   - 补充可复现该根因的回归测试（纯函数或状态机测试优先）；
   - 实机可见行为必须给出用户实机验收步骤，无头测试通过不能替代实机验收；
   - 如果一条新约束能防止同类问题再次发生，同步写入 `CONSTRAINTS.md`，而不是只留在聊天记录里。
4. 收口时在对应条目的「证据」中补充 Issue、PR、commit 与测试数，并同步 GitHub Issue 中的进度和验收记录。

## 2. 缺陷模式索引

| ID | 模式 | 高发区域 | 典型后果 |
| --- | --- | --- | --- |
| KB-01 | 变换视图上的手势使用局部坐标 | 查看器、贴图、选区、滑块 | 抖动、飞出窗口、拖动失效 |
| KB-02 | 指针命中目标错误或被视觉子层拦截 | 图片容器、遮罩、滑块、浮层 | 可点击但不可拖、事件穿透失效 |
| KB-14 | 查看器显示变换与导出/复制数据源脱节 | 查看器旋转、临时编辑预览、复制 | 复制到剪贴板的内容仍是未变换原图 |
| KB-03 | UI 线程同步执行跨进程/重计算任务 | UIA/MSAA、目录索引、OCR、媒体探测 | 卡死、假死、首开无响应 |
| KB-04 | 异步结果缺少版本/生命周期门控 | OCR、画廊、probe、导出、打印 | 旧图结果串到新图、竞态闪回 |
| KB-05 | 查看器与编辑器资源未解耦 | `<Video>`、缩略图、时间线、导出 | 重载死循环、打开慢、编辑占用主链路 |
| KB-06 | 主题 token 被组件顶层捕获或只反色一半 | 设置页、选区工具条、视频徽标 | 浅色下白字白底/黑字黑底、主题不刷新 |
| KB-07 | 多层级 `Esc` 由宿主窗口统一关闭 | 设置页录制、浮层、弹窗 | 退不出子模式或误关整个窗口 |
| KB-08 | 录制收尾阻塞或临时/最终文件语义混淆 | 录屏停止、封装、校验、原子落盘 | 停止慢、半成品文件、丢音画 |
| KB-09 | 开发宿主与正式版文件关联路径混用 | `assoc.rs`、HKCU、单实例 | 控制台弹窗、额外实例、打不开文件 |
| KB-10 | OCR 请求与当前选中项/浮层状态脱节 | 查看器 OCR、切项、浮层导出 | 识别旧图或无关图片 |
| KB-11 | 坐标/DPI/窗口边界假设只在单屏单缩放成立 | 多屏截图、DWM 吸附、UIA 矩形 | 选区偏移、命中错误、模糊预览 |
| KB-12 | 列表间距/封面缓存逻辑散落 | 画廊网格、视频缩略图 | 内容贴边重叠、重复抽帧、占位不消失 |
| KB-13 | 只做无头自验或只改代码不更新记录 | 所有桌面可见功能 | 假完成、回归无人知晓、Issue 状态失真 |
| KB-15 | 混沌测试用放宽探针/oracle 或触发真实副作用来换取"全绿" | `nsh-chaos.toml`、`chaos.ts`、`pixwit-native` 调用 | 无头假通过、真实抓屏/热键被触发、不变量形同虚设 |
| KB-16 | 平铺类渲染用固定像素步长/固定数量上限，不量测实际绘制尺寸 | 水印平铺、图章、网格标注、GDI 文字 | 大图只铺一角、文字互相重叠、密度随分辨率突变 |
| KB-17 | 浮层视口用硬编码分辨率常量/估算尺寸，或热复用覆盖实测尺寸、忽略任务栏 `visibleBounds` | 选区工具条、二级样式条、OCR 卡片、裁剪换算 | 工具条跑到屏幕外、落入任务栏、右缘被裁 |
| KB-18 | 把 `nsh test` 原生模块函数桩当同步返回值使用 | `updates.ts` 等调用 `PixWitCore` 同步导出的前端代码 | 桩函数返回 Promise（恒真），走错分支且无头测试超时 |
| KB-19 | 长截图拼接缺少零位移/反向检测与双阶段 2D 校验 | `scroll_capture.rs` 纵/横向长截图 | 静态局部变化幽灵叠图、回滚重复拼接、横向错位 |
| KB-20 | Win32 `OpenClipboard` 单次零重试 + 选区提交与复制背靠背双写剪贴板 | `lib.rs` 剪贴板写入、`App.tsx` `handleOverlayCopy` | 首次按复制弹 `OpenClipboard failed` 或无反应，需按 2 次 |

---

## 3. 知识条目

### KB-01 变换视图上的手势必须使用 surface 坐标或不可变快照

- **典型现象**：拖图片时高频抖动、位移被放大、图片飞出窗口；窗口拖动/粘贴移动出现类似振荡。
- **根因**：NSH 手势事件中的 `locationX/Y` 相对命中的子视图计算。若被拖拽元素带 `translate/scale/rotate` 且参与命中，位移会改变下一次事件的局部坐标，形成正反馈；若在运动中读取实时 `win.state().bounds`，同样会把旧位移叠加进新位移。
- **必须遵守**：
  - 图表/舞台拖拽统一使用 `pageX/pageY` 等 surface 坐标计算绝对差；
  - 窗口/贴图拖动从按下瞬间的 `winX/Y + cursor + scaleFactor` 快照计算目标位置，禁止对实时 bounds 累加局部 delta；
  - 进度条/时间线/滑块在 pointer-down 时快照轨道左缘 `pageX - locationX`，后续移动/松手统一用 `pageX - origin` 映射轨道坐标，不能依赖会随命中子视图变化的 `locationX`；
  - 缩放、切图后立即刷新拖拽起点快照。
- **回归防护**：`ViewerWindow` 的 `viewerPanSurfacePoint` / `computeViewerPanOffset` 单测；贴图拖动的不可变快照单测；`pointerTrackLogic` 的轨道原点/命中子视图 `locationX` 塌缩回归测试。
- **证据**：Issue #24，PR #25（merge `e06fd4c`），`nsh test` 125/125；用户实机确认普通/缩放/切项后拖拽流畅。Issue #20/#21（进度条拖动回归、编辑器吸附总回最左，PR #32）：抽取 `pointerTrackLogic.ts` 用固定 `pageX` 原点映射，`nsh test` 130/130，待实机验收。

### KB-02 指针命中目标与视觉子层分离

- **典型现象**：点击有效但拖动无效；滑块/按钮被拖拽手势抢走；透明遮罩挡住下层事件。
- **根因**：手势容器与内部视觉子元素同时参与命中，或子遮罩未设 `pointerEvents`，导致事件目标随内部布局变化。
- **必须遵守**：
  - 拖拽舞台应保持为稳定命中目标，内部随变换移动的视觉层设 `pointerEvents: "none"`；
  - 可点击控件与 `PanResponder` 抓手必须拆成兄弟节点，不能嵌套在同一个手势响应者内；
  - 进度条/选区等外层交互层需要 `pointerEvents: "box-only"`，统一按轨道/舞台坐标映射；轨道、填充、滑块等所有视觉子层都必须显式 `pointerEvents: "none"`，不能只依赖父级 `box-only`；
  - 关键拖拽轨道应在 capture 阶段接管开始/移动事件，避免 NSH 把手势重新分派给视觉子层或相邻控件；
  - 响应式时间信号变化时，不能重建正在承载手势的轨道宿主节点；把 `viewerVideoTime()` 等读取放到稳定宿主的视觉子树，宿主本身只负责布局与事件；
  - Windows 鼠标拖动不能只依赖细轨道的后续事件：把 `onMouseMove` / `onMouseUp` 放到同时包住轨道与视频/HUD 的公共祖先，并以 `pressedButton` / `pagePosition` 处理持续拖动和释放；
  - overlay 需显式声明 `pointerEvents`、`focusable`、`activate`、`closeOnEscape`，不能依赖默认值。
- **回归防护**：窗口配置纯模块断言；进度条轨道坐标映射测试；拖拽 surface 坐标回归测试；时间线胶片条命中穿透与轨道 `box-only` 检查；进度条父层/视觉层 pointer policy 契约测试；检查交互宿主不位于读取播放时间的响应式重建闭包内。
- **证据**：Issue #1（进度条），Issue #24（查看器拖拽）；知识库 §1.2 选区遮罩；Issue #20/#21（PR #32，轨道外层 `pointerEvents: "box-only"` + 胶片条/缩略图 `pointerEvents: "none"`，避免拖动中命中缩略图导致坐标退化）。PR #32 对视频进度条只补了父层 `box-only`，用户实机仍反馈无法拖动；后续补齐视觉层穿透、轨道稳定宿主、公共祖先鼠标兜底与目标提交，`nsh check` 通过，`nsh test` 131/131。Issue #6 的透视校正按用户决定移除，不再作为待修拖拽功能保留。

### KB-14 查看器变换必须同步到复制数据

- **典型现象**：查看器已将图片旋转 90°，点击复制后剪贴板仍得到原始方向；编辑预览尚未保存时复制也应读取当前预览。
- **根因**：查看器只用 UI transform 表示旋转，而复制路径按源文件重新解码，两个动作读取的数据源不同。
- **必须遵守**：未变换原图可在后台走源文件复制；旋转或存在未保存编辑预览时，复制必须使用查看器当前显示数据并在 native 后台 worker 执行像素变换后写入剪贴板。0° 预览也需允许直接转为剪贴板像素。应用前校验显示路径与选中路径一致，切图或关闭时作废旧 requestId。
- **回归防护**：前端验证旋转/预览状态选择正确数据源；Rust 用非对称小图检查 0°/90°/180°/270° 转换、宽高交换、DIB BGRA/自下而上行序与无效角度拒绝；编辑预览测试覆盖取消清空状态、worker 晚到结果丢弃、外部修改拒绝覆盖、文件占用失败后重试，以及确认保存后切图仍完成。索引和缓存必须识别同一秒内的图片修改。
- **证据**：Issue #6 的本地修复。2026-12-21 用户在更新后的正式安装版确认预览保存和旋转后复制均正常，系统打印此前已实机确认。关联 C-06、C-07、C-19、C-20、C-23。

### KB-03 UI 线程禁止同步执行跨进程或重计算任务

- **典型现象**：悬停卡顿、首次打开图片卡死、点击 OCR/打印/抽帧后界面假死。
- **根因**：UIA/MSAA COM 遍历、整目录遍历/解码、SQLite 建索引、ffmpeg/ffprobe、OCR 推理、图片解码与剪贴板像素转换、系统打印等耗时操作直接在 UI 线程执行；即使异步化后，单次重任务成本仍可能过高。透视矫正已按用户决定移除。
- **必须遵守**：
  - 任何可能超过一帧预算的操作走 Rust 后台工作线程；
  - FFI 对外只暴露 `request_*_async` + `poll_*`（或等价非阻塞接口），旧同步导出不再保留，避免前端误用；
  - 预览和复制请求按 latest-wins 合并，前端轻量轮询并在关闭/切项/移出范围时取消等待。用户明确确认的文件保存应完成落盘，切图后仅禁止旧结果改写当前预览；
  - UIA 遍历需同时优化缓存/元数据请求，不以异步化掩盖单次慢探测。
- **回归防护**：异步 worker 状态测试；`nsh check` 拦截已移除同步 FFI 的调用；实机冷启动/悬停验收。
- **证据**：UIA/MSAA 异步化 + tree cache 优化，PR #16 等；画廊冷启动异步索引（Issue #14，`nsh test` 107/107）；OCR/打印异步化，历史透视功能已移除。编辑预览和确认保存也通过后台 request/poll 完成。

### KB-04 异步结果必须带版本门控与生命周期清理

- **托盘常驻与关窗（[#43](https://github.com/Raing5Days/PixWit/issues/43)）**：宿主 Esc/Alt+F4 不经过按钮，进程也不退出。主动关闭前解绑，外部关闭只处理当前窗口的事件。选区退出清冻结帧、标注和探测；贴图接管像素并独立保存撤销栈，下一次截图取消不能清掉它。长截图关条取消，录屏关条停止录制，后台收尾继续。
- **查看器资源上限**：预取由单个 worker 合并请求；缩略图请求和完成/失败队列各限 128，前端成功/失败映射各限 256。切目录更新代次，关窗清缓存与结果；OCR 引擎空闲 60 秒后由后台定期检查卸载。Win32 句柄须区分本地持有和成功移交，WGC 构造失败也要关闭 session 和 pool，COM 成功（含 `S_FALSE`）在原线程配对释放。
- **复测**：`lifecycle.test.ts` 模拟重复及迟到 close；原生测试覆盖贴图与新截图并存、队列饱和重试、过期结果、OCR 空闲、GIF 异常、剪贴板与 COM/图标所有权。真实系统关窗、常驻内存及录制文件仍需桌面验收。

- **典型现象**：旧请求结果覆盖新选中项；切图后看到上一张的 OCR/元数据；关闭窗口后回调仍更新状态。
- **根因**：只靠“最后发起”没有 requestId/generation 校验，或切项/关闭时未清空状态和 pending 轮询；节点/选中索引在异步返回时已变化。
- **必须遵守**：
  - 请求发起时记录路径/索引/requestId 快照，结果应用前同时校验 requestId 与当前目标；
  - 切项、直开、关闭窗口、离开编辑器时递增 generation 并清空浮层/进度/轮询定时器；
  - 导出/打印/封面任务失败路径必须有可回收状态，不能永久 pending；
  - 面向用户的错误要写入日志并可重试，不静默吞掉。
- **回归防护**：并发请求乱序/切项后丢弃旧结果测试；请求失败与取消状态清理测试；列表刷新重排后按显示路径重映射选中项测试。
- **证据**：Issue #27（OCR 串图，PR #32）：根因是 `refreshGallery` 异步回调直接替换列表但未重映射旧数字 `selectedIndex`，新截图插入后选中项指向小图而查看器仍显示旧卡片；改为按显示路径重映射选中索引/缺项重载，并在 OCR 结果应用前校验 requestId + 显示路径 + 选中路径，`nsh test` 130/130，待实机验收。视频 seek 门控（#1）；封面失败回报与缓存（#12）。

### KB-05 查看器与编辑器解耦，媒体源保持稳定

- **典型现象**：视频一直停在“加载中”；打开视频慢；进入查看器就触发抽帧/探测；编辑返回后播放状态重置。
- **根因**：`<Video src>` 或渲染分支依赖频繁变化的画廊/选中信号；加载成功回写元数据触发源重新求值，形成 `onLoadStart` 循环；编辑器 probe/时间线/波形/胶片在查看阶段被提前触发。
- **必须遵守**：
  - 用独立稳定信号驱动视频源与播放/图片分支，例如 `viewerVideoSrc` / `viewerShowsVideo`；
  - `onLoad` 回写保持幂等，仅在宽高/时长变化时更新，不在无条件 `seek(0)`；
  - 查看模式不触发 ffprobe、抽帧、胶片、波形；只有用户明确进入编辑/点击编辑后才启动重资源；
  - 切换视频、暂停/播放、离开查看器时清理 seek/时间线状态，保持 Viewer 与 MediaEditor 解耦。
- **回归防护**：视频源稳定性测试；切换媒体状态清理测试；`videoOpenTiming` 阶段耗时纯函数单测；Media Foundation 预热幂等非阻塞单测；录制/剪辑/导出 MP4 `-movflags +faststart`（`moov` 位于 `mdat` 之前）单测；打开→首帧→起播耗时实机日志基线。
- **证据**：`v2.1.7` 视频重载死循环修复（知识库 §7）；Issue #22（分支 `perf/video-open-startup` 已合入分段打点、后台 `MFStartup`/`CLSID_MFMediaEngineClassFactory` 预热、录制与导出 MP4 `-movflags +faststart`、已有缓存封面直显与 180ms 延迟加载提示、画廊索引延后；2026-12-23 开发版实机观测：冷启动首开 `444 ms → 369 ms`，同进程热直开 `193–196 ms`，同节点切视频 8 次平均 `164.8 ms`，其中 `onLoadStart → onLoad` 平均 `156.4 ms`；剩余热切换与首开下限源自上游 NSH Windows `VideoItem::open()` 每次切换都 `Shutdown()` 并重建 `IMFMediaEngine`，已提交上游 Issue [longbridge/nsh#7489](https://github.com/longbridge/nsh/issues/7489) 持续跟踪，#22 保留打开等待上游修复）。

### KB-06 主题响应式与成对语义 token

- **典型现象**：切换浅色后已打开窗口不变色；菜单仍白字；浅色卡片徽标黑字压黑底；浅色主题失去主题色层次。
- **根因**：组件顶层用 `const T = getTheme()` 捕获了只读快照；硬编码“背景深色 + 前景反色”只改了一侧；浅色主题缺少 tinted surface/border token。
- **必须遵守**：
  - NSH 单次运行组件不得在顶层捕获主题，窗口根节点内通过渲染函数读取当前主题；
  - 对缩略图徽标、时长角标、工具条、HUD 等叠加层引入成对 `overlaySurface` / `overlayForeground`（或明确深底白字固定语义），禁止只反转前景；
  - 禁用态按钮必须使用成对的禁用语义色（如 `resolveDisabledControlColors` 返回 `bgSubtle` 底色 + `textSecondary` 前景），禁止只换浅底却沿用 `textOnAccent` 白色前景；
  - 浅色主题每套配色保留同色相的低饱和 surface/card/border/glass 层次，并保证文字对比度；
  - 新增颜色必须同时检查深色、浅色与跟随系统，以及至少多套主题色。
- **回归防护**：主题模式/浅色调色板/i18n 单测；浮层遮罩与禁用按钮在深/浅各 6 套主题下的 WCAG 对比度单测；#31 翻译入口使用主题响应式组件与 SVG tintColor，增加按钮尺寸、相邻动作、12 套深浅配色动态切换、双语提示与无网络请求的无头测试；实机切换深色、浅色、跟随系统与主题色检查所有主要窗口。
- **证据**：PR #16 已实现主题模式与 6 套浅色；PR #29 修复 Issue #17/#18/#23；Issue #30（PR #32）禁用播放/暂停按钮白字压浅底：新增成对禁用色与 12 套主题对比度回归测试（>4.5），`nsh test` 130/130，待实机验收。

### KB-07 多层级窗口的 Esc 由组件分层处理

- **典型现象**：快捷键录制中按一次 Esc 直接关闭整个设置窗口；弹窗子模式退出失败或误关父窗口。
- **根因**：宿主窗口层 `closeOnEscape: true` 先于组件子模式处理，绕过分层逻辑。
- **必须遵守**：
  - 带录制、编辑、预览等子模式的窗口设置 `closeOnEscape: false`；
  - 由组件根节点捕获按键，抽出可测试纯函数（如 `resolveSettingsEscapeAction`）明确“先取消子模式，再关闭窗口”；
  - 打开窗口后主动聚焦根节点，子模式退出时不要把焦点留在不可见节点；
  - 退出后清理录制状态与临时事件监听（例如录屏标注的临时全局 Esc）。
- **回归防护**：Esc 分层动作纯函数测试；窗口焦点/录制取消路径测试。
- **证据**：Issue #11，PR #13（merge `15ecda8`），用户实机确认。

### KB-08 录屏停止：共享时钟、暂存落盘与后台收尾

- **典型现象**：停止按钮后界面卡住；音画不同步；目录提前出现半成品；收尾速度回退。
- **根因**：停止时同步 join/封装/校验；音视频各自时间线近似导致漂移；直接写最终文件名；新增暂存校验/muxing 带来额外阶段耗时但未分段测量。
- **必须遵守**：
  - WGC/WASAPI 共用 QPC 活动时钟与 StartGate，暂停区间不计时，停止先冻结同一时间戳再 flush；
  - 输出先写 `.pixwit-tmp/<stamp>/recording.mp4`，封装后做容器校验，再同卷原子 rename 为最终 `rec_*.mp4`；失败/取消清理 staging，启动清理残留；
  - `stop_recording` 先冻结时钟并置停止标志立即返回，封装/校验/保存全部后台线程 + 前端轮询；
  - 退出路径有同步等待收尾；任何优化不得回退原子落盘与失败清理语义；
  - 性能回归必须分段记录 `worker_join/audio_flush → muxing → validating → saving → done` 耗时后再判断瓶颈；阶段耗时通过 `RecordFinalizeStatus.timings` 和 `%LOCALAPPDATA%\PixWit\viewer_launch.log` 留存。
  - 停止已通过同一个 stop flag 唤醒音视频线程后，视频 worker join 与 WASAPI flush 应并行完成；不要再新建仅用于等待的顺序线程，`audio_flush_ms` 只能计 WASAPI flush/join 自身。成功原子提升后可以让 UI 先确认有效最终路径，再异步清理该次 staging；以 pending-cleanup 屏障保护下一次录制、启动残留清理与进程退出，且绝不删除共享 `.pixwit-tmp` 根目录。启动残留清理判断空闲状态时不得要求本进程曾有 finalize result。清理失败要保留已保存文件的成功状态并明确报告残留；失败封装仍同步 join/flush 后清理 staging。
  - #35 清理警告通过独立的一次性消费队列与 `pollRecordingCleanup` 送达，不能只追加到 UI 已停止轮询的 finalize result；警告保留最终文件与残留目录，不能将已保存视频改为失败，也不能被下次录制重置丢弃。前端复用现有后台检查，仅待清理时轮询；退出在原生同步屏障后无条件消费最后一批警告。
  - #36 queue 在进入 finalize/处理 spawn 失败时固定；panic 后显式回收 recorder 并同步清理一次，分别记录 worker/audio/cleanup。完整测量缺失的中断阶段序列化为 `null`、日志显示 `na`，不能用总耗时充当 queue 或用硬编码零掩盖回收耗时。
- **回归防护**：共享时钟/帧音对齐单测、临时命名/原子替换/失败清理单测、启动残留清理空闲门槛、退出同步等待、finalize timing 序列化测试；增加清理失败告警一次消费、跨录制保留、panic/spawn 失败资源回收与阶段中断计时测试；实机录屏、系统通知与停止响应仍需验收。
- **证据**：#3（实机通过）；#26（阶段计时、并行尾部等待、结构化 MP4 校验和成功后延迟清理已实现，`nsh check` 通过，`nsh test` 138/138，Rust 单测 96/96；容器校验单项有本机基准，正式安装版已替换且用户于 2026-12-20 实机确认，#26 收口。异步清理失败没有进入 UI 完成提示跟踪于 #35；panic/spawn 失败路径计时精度跟踪于 #36。
- **CI 补充**由 PR [#38](https://github.com/Raing5Days/PixWit/pull/38) 跟踪。首轮远端 147 项测试全部通过，但 JUnit 父目录不存在导致报告写入失败。工作流先创建目录再执行测试，本地从新建目录验证 147/147 且 XML 报告可解析，远端重跑同时核对命令退出码与报告上传。对应 C-20。
- **本次验证**覆盖 #31/#35/#36，`nsh check` 通过，`nsh test` 147/147，Rust 单测 101/101，文档站构建通过。2026-12-21 用户在开发版本机验收后反馈「目前没问题」。正常录屏日志确认成功保存并发起打开，native finalize 总耗时 196.4 ms（queue 0.5、worker join 83.7、audio flush 8.6、muxing 104.5、validating 6.2、saving 0.8、cleanup 1.2 ms），停止请求至 UI 完成 209.7 ms。该数据为本次短录屏单次观测。清理失败系统通知、panic/spawn 失败及退出异常边界由故障注入/契约测试覆盖，本轮未在桌面实机触发。未部署正式版。

### KB-09 文件关联在开发宿主与正式版走不同路径

- **典型现象**：从资源管理器“打开方式”启动时弹终端/警告，或另起一个实例；开发实例未运行时打不开文件。
- **根因**：开发宿主 `nsh-app-pixwit-native-windows-host.exe` 是控制台子系统且不读打包 `singleInstance`/`fileTypes`；直接注册它会忽略 `%1` 并启动新实例。
- **必须遵守**：
  - 开发模式不下发调试宿主 exe 到 HKCU，改用 `dev-open-bridge.vbs` 静默写入 `open_queue`，由运行中开发实例轮询消费；不存在开发实例时明确提示先 `nsh run`；
  - 正式版注册 `PixWit.exe "%1"`，保留单实例转发与 `WM_COPYDATA`；
  - 队列文本兼容 UTF-8 与 UTF-16LE/BE，消费时删除文件并跳过过期条目；
  - 不覆盖/不恢复已授权清理的旧闭源目标 `C:\Users\wty80\AppData\Local\PixWit\PixWit.exe`。
- **回归防护**：关联命令/UTF-16 解码单测；实机用 wscript 打开测试文件确认无新宿主/终端。
- **证据**：知识库 §8；本机正式版 13 项后缀切换完成记录。

### KB-10 OCR 必须始终对应发起时的当前图片

- **典型现象**：点击 OCR 返回旧图或无关文本；切项后旧浮层内容闪现；导出文档图片区与当前选中项不一致。
- **根因**：异步请求未绑定发起时的路径/generation，或模块级 selectedIndex/galleryItems 在异步返回时变化/重排；查看器显示路径与选中元数据脱节后 OCR 会按错误路径解码。Rust 侧只按传入路径解码，不读取剪贴板。
- **必须遵守**：
  - 异步画廊刷新/直开合并后必须按当前**显示路径**重映射 `selectedIndex`；显示文件不在新列表时重载最近项或退出查看，不能保留旧数字索引；
  - UI 发起请求前冻结 `{path, requestId}`，并确认当前显示的 `viewerImage.path` 与选中项一致；不一致时先重同步或提示，禁止对另一路径发 OCR；
  - 切项/直开/关闭浮层/离开查看器时递增 requestId、清空结果、清空轮询并取消旧任务；
  - 结果应用前再次校验当前显示路径/选中路径/requestId；导出 `.md` 与图区块裁剪必须使用同一 OCR 会话目标；
  - 保持本地离线，不引入云 OCR；公式/版式启发式需标注限制并维护黄金样例。
- **回归防护**：请求-切项-旧结果返回丢弃测试；列表重排后选中索引跟随显示路径测试；显示/选中不一致时拒绝 OCR 与导出测试；保留复现原图作为 fixture。
- **证据**：Issue #27：`refreshGallery` 异步替换列表未重映射选中索引，新截图插入后元数据指向 `20261220_114143_070.png` 而画面仍为旧任务卡片，OCR 因而识别小图输出 `enhancement`；补齐 `viewerLogic.ts` 路径重映射/OCR 绑定与旧结果丢弃测试，`nsh test` 130/130，待实机验收。Issue #5/#19（文档化与 Markdown 质量）；既有异步 OCR 与图区块裁剪单测。

### KB-11 Windows 多屏/DPI/DWM/UIA 假设

- **典型现象**：副屏在左/上时选区或命中偏移；截图发虚；DWM 窗口边界比可见框大；UIA 遍历抖动或耗时异常。
- **根因**：忽略虚拟桌面负原点、PerMonitorV2 缩放、DWM 扩展框阴影、不同 provider 首次建树耗时。
- **必须遵守**：
  - 选区/坐标换算基于虚拟桌面原点与 PerMonitorV2；冻结预览严格 1:1 物理像素，禁止隐式降采样；
  - 窗口边界用 `DWMWA_EXTENDED_FRAME_BOUNDS`；
  - UIA/MSAA 在后台线程，使用最小缓存请求 + 线程内 tree cache（TTL 滑动续期与硬上限），负结果退避；
  - 失败回退 GDI/首帧等路径需保留并测试。
- **回归防护**：1:1 冻结尺寸测试、UIA 缓存策略测试、回退路径测试；多屏/缩放实机验收。
- **证据**：知识库 §4；native `AGENTS.md` 1:1 约束；PR #16 UIA 优化。

### KB-12 画廊网格间距与视频封面缓存

- **典型现象**：卡片与边缘/相邻卡片零间距重叠；视频无封面黑块常驻；抽帧重复请求。
- **根因**：列表 `style` 上的 padding/margin 被 NSH `List` 忽略；列数计算与行容器 gap 不一致；封面缓存键不完整或失败路径不回报。
- **必须遵守**：
  - 统一 `contentStyle` padding/gap 与行容器 `gap`，列数计算复用同一间距常量；
  - 封面缓存键至少包含路径 + mtime + 尺寸，异步队列提取，失败回报路径并避免重复请求；
  - 查看模式仍按需加载，不因封面元数据更新重算视频源。
- **回归防护**：网格间距/列数测试、封面缓存键/失败回报测试、目录合并测试。
- **证据**：Issue #12，PR #13（merge `15ecda8`），用户实机确认封面与间距正常。

### KB-13 验证与收口闭环

- **必须遵守**：
  - 日常无头验证：`Set-Location app; nsh check; nsh test`；涉及 Rust 改动补 `cargo test`；不依赖真实 HWND/焦点/输入循环的结论必须用纯函数/契约测试补足；
  - 可见 UI/互动性能只能在用户明确要求时 `nsh run` 做实机验收，不做无头假验收；
  - 修复 Bug 必须补回归测试并在 PR 中写清根因、修法、未测范围；
  - Issue 关闭前完成实机验收，并将结果记录在对应 Issue 或 PR。任务状态统一在 GitHub Issues 维护，文档链接到对应事项。PR 合并后确认分支、远程状态与本地正式版和开发版的区别。
  - PowerShell 调用 `git diff --quiet`、`git diff --exit-code` 等可能不输出文本的原生命令时，必须立即保存并检查 `$LASTEXITCODE`，不得用 `-not (<命令输出>)` 推断 Git 成功或失败。对于 `git diff --exit-code`，退出码 0 表示无差异、1 表示存在差异；其他非零退出码按命令失败处理。错误消息应区分“检查到内容差异”与“Git 命令执行失败”。
  - 排查 CI 耗时先拆分缓存恢复、Rust 编译、运行器构建与测试执行。NSH 0.10.0（当时基线）下的标准 Cargo 构建写入 `app/target`，生成 workspace 位于 `app/.nsh/rust` 与 `app/.nsh/rust-describe`。缓存恢复时这些 workspace 尚不存在，`rust-cache` 的 metadata 使用已提交的 native crate，生成目录与 `app/target` 通过 `cache-directories` 保留，并在缓存键中包含 NSH 版本。默认分支 push 也运行检查，以生成后续 PR 可以恢复的缓存。PR merge ref 下的缓存仅可供同一 PR 复用。
- **CI 证据与回归**（以下构建/测试耗时均为 **NSH 0.10.0** 时期的观测，保留当时原始数字不改写；0.11.0 的本机验证口径见 KB-15）
  - [run 50769619398](https://github.com/Raing5Days/PixWit/actions/runs/50769619398) 的 Windows job 约 29 分 29 秒，`nsh test` 约 26 分 22 秒，其中 native crate 构建约 8 分 2 秒、headless runner 构建约 17 分 51 秒。原配置遗漏 `app/target`，恢复约 537 MB 缓存后仍重新构建运行器。原有两个生成 workspace 在 metadata 阶段报目录不存在，但其配置的 `target` 路径仍被加入缓存，不能仅凭这两条报错断言缓存目录被跳过。
  - 本机 NSH 0.10.0 热缓存：`nsh build --release` 0.89s；`nsh check` 1.75–1.83s；`nsh test` 4.97–5.03s，148/148；Rust 单测 101/101，用时 4.04s。冷启动样本为 build 4.75s、check 13.94s、test 14.23s。本机 Cargo 有独立 target 路由，不能用本机 `.nsh/*/target` 的目录位置推断标准 CI 的构建位置。
  - PR [#41](https://github.com/Raing5Days/PixWit/pull/41) 与合并后默认分支 `workflow_dispatch` 两次热缓存验证均命中完整 1.69 GiB 缓存，Windows job 分别 2分24秒、2分16秒。默认分支热跑步骤为缓存恢复 72s、`nsh check` 15s、`nsh test` 17s（148/148）、native crate tests 3s（101/101），完整 JUnit 报告上传成功。相较原 Windows job 29分29秒，热跑约快 13 倍。首次冷缓存运行需上传 1.69 GiB 缓存，Windows job 33分35秒，其中 `nsh test` 23分34秒；PR merge ref 和默认分支的冷缓存分别独立保存。
  - `.github/tests/ci-cache.test.mjs` 覆盖默认分支缓存来源、metadata workspace 存在性、NSH 实际产物路径、版本键与完整验证命令。缓存配置检查 5/5、VitePress build 与 `git diff --check` 通过。
- **任务跟踪维护与回归**
  - 2026-12-21 核对所有遗留任务后统一使用 GitHub Issues。未完成事项由 #5、#19、#22、#37、#43 跟踪。#7 的用户验收见 [验收评论](https://github.com/Raing5Days/PixWit/issues/7#issuecomment-7880184649)，#21 的修复验收见 [验收评论](https://github.com/Raing5Days/PixWit/issues/21#issuecomment-7888809126)。
  - `.github/tests/docs-tracking.test.mjs` 检查已移除的任务文件与 VitePress 文档站（站点配置、指南、静态资源、站点入口与说明文档及根目录 Node 包配置）及其引用不再存在，并检查中英文 README 保留 Issues 入口和全部延期事项的链接。仓库文档仅保留 README、用户手册（`docs/USER_GUIDE.md`）、基准归档与研发知识库/约束库，CI 不再执行 VitePress 构建。

### KB-15 nsh-chaos 混沌测试（无头确定性仿真）

- **适用**：给常驻界面与离线承诺补"随机生命周期/时钟/环境/断网/无障碍乱点"下的无头回归，覆盖单测不易触达的组合路径。它是 `nsh check` / `nsh test` 的补充，不是替代。
- **运行**（NSH 0.11.0 + `nsh-chaos 0.2.0`）：

  ```powershell
  # 在仓库根执行；native crate 存在时 nsh-chaos 会强制 -j 1 串行
  nsh-chaos run app --seeds 100
  # 可选：cd app; nsh-chaos run .
  # 冒烟：nsh-chaos run app -n 3 --no-shrink
  ```

  报告写入 `app/.nsh-chaos/report/report.json`；`app/.nsh-chaos/.gitignore` 为 `*`，报告与缓存一律不入库。
- **配置与脚本**：[app/nsh-chaos.toml](../app/nsh-chaos.toml)（entry/probes/oracles/open/显式 presets）、[app/chaos.ts](../app/chaos.ts)（原生模块打桩、自定义 action、不变量；带 `import type` 与逐行注释）。本次启用的 presets：`lifecycle`、`sleep-wake`、`env-churn`、`clock-skew`、`outage`、`image-outage`、`a11y-explore`；请求级 presets 对本应用（0 请求）只会空转，未启用。
- **必须遵守**：
  - 胶囊是纯图标窗口，没有 `<Text>`（`app.texts()` 恒为空）⇒ 必须 `oracles.maxBlank = false`，否则 blank-screen oracle 恒误报；探针只能用 `label:` 选择器（0 `testID`），locale 固定 `zh-CN`；
  - `[open]` 故意不写 `platform`（默认 ios ⇒ `nsh/desktop.isAvailable = false`）：[App.tsx](../app/App.tsx) 的 `initDesktopIntegrations()` 首行即 return，不读真实 `settings.json`、不注册全局热键 `alt+w`、不写注册表；**禁止在混沌配置里开 `open.platform = "windows"`**（真实桌面集成有副作用，无头结果也不覆盖它）；
  - 必须对 `pixwit-native` 的副作用打桩（`open.modules["pixwit-native"]` 的 `PixWitCore.freezeScreen` / `listVisibleWindows` / `logViewerEvent`）：否则按「区域截图」会真实 Win32 抓屏并写 `%LOCALAPPDATA%\PixWit\viewer_launch.log`；
  - `chaos.ts` 只能 `import type`，不能 import `nsh-chaos` 的运行时值（否则 `nsh check` 报 Cannot find module "nsh-chaos"）；
  - 探针只用可归因的 `label:` 选择器，不写依赖实现细节的坐标断言；**不得通过放宽探针、oracle 阈值或不变量来掩盖失败**（失败先查配置是否真的触发了目标路径，再查应用缺陷）；
  - 不变量应直接断言承诺（如 `no-network-activity`、`headless-no-side-effects`、`capsule-controls-visible`、`capsule-controls-in-viewport`、`capsule-controls-layout-order`、`app-does-not-quit`、`native-capture-stays-stubbed`），而不是依赖阈值 oracle 的默认值；修改探针/不变量必须与配置改动同批评审。
- **未覆盖面**（不得据"100/100 全绿"外推）：
  - headless 下 `isAvailable = false`，`freezeScreen` 的 `ok:true` 分支、`hideCapsule` / `showCapsule` 的真实效果、真实桌面集成（托盘/热键/设置持久化）均不可达；
  - 真实抓屏、`Window.open` 多窗口、媒体播放、录屏等仍需按 C-20/C-21 实机验收；
  - `native-capture-stays-stubbed` 不变量在含 `a11y-explore` 的种子中整体跳过（本次 100 seeds 里有 54 个），这些种子里「区域截图」由应用自身 `app.accessibility()` 随机触发，没有对 `freezeScreen` 桩仍生效的直接断言，目前只能由 coverage 证据（`step:explore:role:button[区域截图]`）与 0 失败间接支撑；这是 `chaos.ts` 的现状，不是已证明的覆盖；
  - 混沌无头通过不能替代实机验收。
- **证据**：2026-12-25，NSH 0.11.0 + nsh-chaos 0.2.0，`nsh-chaos run app --seeds 100` ⇒ 100/100 通过、0 违规、wall 130.6s（per-seed 0.59–2.03s）；coverage 19 unique features，commits p50 0 / max 5，layouts p50 0 / max 25，requests 0。同期验证：`nsh check` 通过（TS 侧 0 type errors；`pixwit-native` 既有 Rust 警告 17/12 条，未由本次改动新增）、`nsh test` 172/172、`cargo +1.100.1 test --locked --manifest-path app/ext/pixwit-native/Cargo.toml` 122/122。配置/脚本见提交 `e8a4a4d`，NSH 0.11.0 升级见提交 `4c621ba`；约束见 C-26。

### KB-16 平铺渲染必须由实测绘制尺寸推导网格

- **典型现象**：1920×1080 截图上「自定义水印」只铺出顶部 3 行、下面 2/3 空白；同行相邻水印互相压字（`PixWit 内部资料PixWit 内部资料` 粘连）；4K / 高 DPI 下水印相对画布极小；铺一次水印明显卡顿。
- **根因**（Issue #51，`app/ext/pixwit-native/src/lib.rs` `apply_watermark_bgra`）：① `stamps < 28` 硬编码数量上限，1080p 下每行 9 个、铺到第 4 行就退出；② 步长写死 `spacing`（220）/`spacing*2/3`，与 `GetTextExtentPoint32W` 实测字宽（36px 半粗雅黑下约 300px+）无关，必然重叠；③ 字号 `(w.min(h)/14).clamp(16,36)` 上限写死 36；④ 每次 `draw_text_on_bgra` 都把整幅图 memcpy 进 DIB 再拷回，28 次 stamp = 数十次整图往返（4K 约 1.8GB 内存流量），上限正是为绕开它加的；⑤ 靠"与快照逐像素比较"混合，ClearType 亚像素彩边被整片按 alpha 混入原图。
- **必须遵守**：
  - 平铺网格由**实测**绘制尺寸推导（`GetTextExtentPoint32W` 量测），间距钳制在字高/字宽的比例区间内（如 0.6–2.5 倍），保证既不重叠也不出现大空洞；奇偶行错位用 `step/2`，只有在 `step >= 字宽` 时才安全；
  - 禁止固定 stamp 数量上限；覆盖范围由画布尺寸与步长算出（确需保护就用时间/像素预算），并让网格居中，四边留白对称；
  - 字号/间距随画布短边（或 DPI）缩放，不写死像素上限；
  - 整幅平铺在**一次** GDI 会话内完成（一次 DIB 往返），不要把"整图往返"放进逐 stamp 循环；
  - 半透明叠加走独立覆盖率蒙版（灰度 AA），不要用"与快照比较"的像素差分，避免 ClearType 彩边；
  - 无 GDI 的平台/量测失败要有纯函数回退估算，并让布局计算可单测。
- **回归防护**：`test_watermark_layout_spans_canvas_without_overlap`（同行/相邻行不重叠、四象限覆盖、数量随画布增长且 4K > 28、边缘留白不超过一步）、`test_watermark_font_size_scales_with_canvas`、`test_watermark_tiling_covers_full_canvas_with_translucent_tint`（Windows 真实 GDI：1920×1080 四象限都有覆盖像素、alpha 不被破坏、26% 不透明度不得刷成纯白）、`test_watermark_edge_cases`（空白文字/缓冲区不足报错、超长文字每行一列、极小画布仍铺一个、非法尺寸不出位置）、`test_add_watermark_annotation_ffi_preview_covers_canvas`（走真实 FFI：`LAST_CAPTURE` → 铺水印 → **解码**预览 PNG 字节断言 1:1 尺寸与四象限覆盖，并检查撤销栈压入的是原图）、`test_watermark_fault_injection_fallback_and_render_error`（线程级故障注入：量测失败必须回退 `estimate_text_extents` 并仍铺满四象限；渲染失败必须返回 Err 且不改动原图）。仅断言 `buf != before` 的旧测试无法发现漏铺/重叠。
- **证据**：Issue [#51](https://github.com/Raing5Days/PixWit/issues/51)；分支 `fix/watermark-tiling-51`，`nsh check` 通过、`nsh test` 178/178、`cargo test --locked`（`app/ext/pixwit-native`）128/128；实机 `nsh run` 1200×600 截图铺水印由用户现场确认。

### KB-17 选区浮层必须按实测视口与显示器逻辑 bounds 双向收敛

- **典型现象**：`Alt+W` 框选完成后，标注工具条/二级样式条落到屏幕之外（贴右缘、下缘的选区尤其明显）；在 100% 缩放的 1920×1080 开发机上不容易发现，换到高缩放或逻辑分辨率更小的机器上必现。
- **根因**（Issue [#55](https://github.com/Raing5Days/PixWit/issues/55)）：
  1. `app/App.tsx` 的 `overlayBounds` 初值是硬编码 `{1920, 1080}`，浮动布局 `computeFloatingBarLayout` 只拿它当视口；首帧、`onLayout` 未回传、或平台把遮罩窗口开得比显示器更大时，视口就大于真实屏幕，工具条被算到屏幕外；
  2. 打开遮罩前没有用 `findMonitorLogicalBounds()` 得到的显示器逻辑 bounds 预置视口，视口与真实屏幕是两套来源；
  3. 二级样式条宽度是硬编码估算（`subBarW()` 252/340/420），没有像主工具条那样用 `onLayout` 实测，实际更宽时右缘越出屏幕；
  4. **二次回归（`d9f8d57`）**：将 `{showToolbar() ? (...) : null}` 整块包进 `(() => { const T = getTheme(); return (...); })()`，块内读取 `barLayout()`/`selRect()`/`toolbarSize()`/`subBarSize()` 导致选区或布局变化时整棵工具栏子树销毁重建，打断 `onLayout` 实测回传；同时二级条缺少 `maxWidth`/`flexWrap`，热藏复用未重置 `subBarSize`，长截图悬浮条误用主屏 `primary.visibleBounds`。
  5. **热复用与工作区残余缺口**：60 秒内热复用（`canReuseWarmed`）用整屏 `mb.size` 覆盖了首次 `onLayout` 实测的客户区尺寸，而 `warmedWin.show()` 不再触发根 `onLayout`；浮条定位未扣除显示器 `visibleBounds`（任务栏区域）；「更多标注」预估宽度 `296` 小于 5 个中文按钮实宽 `~405pt` 且点选子工具未收起更多列表；多屏匹配用左上角 `+12px` 容差会误命中左/上邻屏，OCR 面板按 `340` 钳制小于其 `maxHeight: 440`。
- **必须遵守**：
  - 1:1 冻结裁剪视口走 `resolveOverlayViewport(overlayMeasuredBounds, monitorBounds)`，而所有浮动菜单（主工具条、二级条、OCR 面板、拾色放大镜）统一走 `resolveOverlaySafeArea(overlayMeasuredBounds, monitorBounds, monitorVisibleBounds)`（与扣除任务栏后的 `visibleBounds` 取交集）；热复用窗口必须保留 `overlayMeasuredBounds`，仅在新建/销毁窗口时清零；
  - **禁止在包含 `onLayout` 或 `barLayout()` 的浮动工具条外层包响应式 IIFE**；样式属性直接读取 `getTheme().xxx` 以兼顾 C-08 主题热切与节点原地更新；
  - 主条与二级条均须声明 `maxWidth: Math.max(0, safeVp().w - 16)` 与 `flexWrap: "wrap"`，未实测前的预估尺寸必须严格“宁宽勿窄”（`DEFAULT_OVERLAY_MAIN_BAR_ESTIMATE`、`estimateOverlaySubBarWidth`），点选「更多标注」子项后自动收起更多列表；OCR 面板按真实 `maxHeight: 440` 经 `computeOverlayOcrPanelRect` 钳制；
  - 多屏物理显示器归属通过中心点严格包含匹配（`matchFrozenMonitorDisplay`，禁止左上角 `+12px` 跨屏出血），并向 `createRegionOverlayWindowOptions` 传入目标 `display` ID；
  - 浮条与二级条的宽高都来自 `onLayout` 实测（主工具条实测尺寸跨热复用保留）；切换标注工具时重置上一个工具的二级条实测宽度，避免跨工具复用；
  - NSH Windows 的 `displays()` 与 `onLayout` 都是 points（`crates/nsh-platform-windows/src/window_state/screens.rs`），物理像素只出现在 `freeze_screen` 的 `originX/Y/width/height`，换算必须显式做（见 C-17）；
  - 诊断日志（`overlay_bar_layout`）必须打印**实际参与定位的有效尺寸**（`effectiveSubBarWidth/Height`：实测优先、未实测退回估算），并在二级条 `onLayout` 实测完成后补打一次点；直接打原始 `subBarSize()` 会输出 0 宽度，落点不受视口约束，日志看起来像"仍在越界"，无法作为验收证据。
- **回归防护**：`resolveOverlayViewport caps the stale 1920x1080 placeholder by real monitor bounds`、`floating bars stay on screen for a 200% scaled single display (1280x800 points)`（后者含“修复前会越界”的对照断言，避免只测 happy path）。
  - 任务栏对照用例须让下方工具条能放进整屏但侵入任务栏。例如选区底边为 720，工具条占 728～770，跨过任务栏上沿 752，但未超过整屏下限 792。若选区底边为 744，工具条底边 794 超出下限，不传安全区也会翻到上方，无法验证安全区的作用。
- **证据**：Issue [#55](https://github.com/Raing5Days/PixWit/issues/55)；本机环境实测 2560×1600 @200%（`HKCU:\Control Panel\Desktop\WindowMetrics\AppliedDPI = 192`，显示器逻辑 bounds 1280×800，`freeze_screen 2560x1600`）；`nsh check` 通过、`nsh test` 180/180；实机落点可用 `%LOCALAPPDATA%\PixWit\viewer_launch.log` 的 `overlay_bar_layout` 行核对（含显示器 bounds、视口、选区、主条与二级条落点）。实机验收：`nsh run` 开发宿主下 `overlay_bar_layout` 共 19 条，全部为 `mon=0,0,1280x800 view=1280x800`；主条右缘最大 `x+w=1272`、下缘最大 `y+h=785`；二级条实测后（`subMeasured=1`）折线 `sub=923,691,349x34`、文字 `sub=882,691,390x34`，右缘均恰好收到 `1272=view-8`，下缘 `725≤792`（可见估算 340 比实测 349 偏窄 9px，实测回传后的二次定位是必要的）；用户目视确认工具条与二级条都不再超出屏幕。

### KB-18 `nsh test` 原生模块函数桩返回 Promise，同步导出也必须 `await`

- **典型现象**：无头测试里点击「检查更新」后按钮短暂变灰又恢复，既不发起请求也不显示任何状态；`app.waitUntil(() => check.calls() === 1)` 超时 5s，而实机逻辑看似正常。
- **根因**：`nsh/test` 的 `modules` 桩把**函数**形式的替身包装成 Promise（即使真实导出同步返回 `bool`/`string`），见 `nsh/test` 的 `OpenOptions.modules` 说明。`Boolean(core.focusUpdateWindow())` 对 Promise 恒为 `true`，于是 `checkUpdate()` 在“已存在更新窗口”分支提前返回，测试桩里的 `() => false` 失效；`chaos.ts` 中返回 `false` 的 `PixWitCore.focusUpdateWindow` 桩同理。
- **必须遵守**：
  - 前端调用可被 `modules` 打桩的原生函数时，不要用 `Boolean(fn())` / `if (fn())` 直接判断同步返回值；要么 `await` 结果，要么显式区分 thenable；
  - 桩若要提供同步常量值，传非函数值（`"PixWitCore.focusUpdateWindow": false`），但需要同时验证 true 分支时仍应使用函数桩并让调用方 `await`；
  - 新增原生同步导出时同步检查所有无头测试/混沌桩的返回值语义。
- **回归防护**：`updates.test.tsx` 6 组用例（含 `focusUpdateWindow` 返回 `false` 时发起请求、返回 `true` 时聚焦已有窗口且不发请求）；`chaos.ts` 保持 `focusUpdateWindow` 桩为 `false`。
- **证据**：2026-12-27 更新签名配置验证时发现；`focusExistingUpdateWindow` 改为 `async` 并 `await core.focusUpdateWindow()`，`nsh test` 188/188、`nsh-chaos run app --seeds 100` 100/100。关联 C-20、C-26。

### KB-19 长截图拼接必须做零位移/反向滚动拒接、双阶段 2D 校验与运动稳定等待

- **典型现象**：手动长截图时画面出现明显重叠或重复拼接（尤其是文字/界面页面、微幅抖动或手滑回滚时）；横向长截图切换入口不直观、自动滚在 Chrome/VS Code 等应用无反应、且横向拼接容易错位。
- **根因**（`app/ext/pixwit-native/src/scroll_capture.rs`）：
  1. 匹配阈值 `MATCH_DIFF_THRESHOLD = 22.0` 对白底黑字 UI 页面过松（背景占比 ~85%，两段无关文字平均 RGB 差值仍低于 22），且缺少近邻像素一致率门槛；
  2. 缺少 `delta = 0`（零位移）比较与反向滚动检测：局部 hover/光标变化绕过静止帧判定后强行在 `delta >= 4` 中寻找匹配，产生幽灵重复拼接；手动回滚/触控板回弹时在正向位移中误匹配并叠图；
  3. 手动监控线程单次固定 `sleep(140ms)` 立即抓帧拼接，未判断滚动动画是否已稳定，容易抓到惯性滚动半帧；
  4. 横向拼接仅运行第一阶段 64-bin 亮度签名，未做第二阶段 2D RGB 精校；且自动横向滚只发 `MOUSEEVENTF_HWHEEL`，大量 Windows 应用需要 `Shift + MOUSEEVENTF_WHEEL` 才响应横向滚动。
- **必须遵守**：
  - 纵向与横向拼接共用同一套双阶段严格校验：第一阶段 64-bin 纹理加权签名筛选 Top-12 候选，第二阶段 2D RGB 验证（`MATCH_DIFF_THRESHOLD = 10.0`、小重叠 `<18%` 时 `6.5`、近邻像素一致率 `>= 0.80`）；
  - 拼接前必须同时评估 `delta = 0` 与反向位移：若最佳正向匹配未显著优于 `delta = 0`（`best_diff >= zero_diff * 0.72`）或反向匹配优于正向匹配，则拒接拼接；
  - 手动监控线程采用 `100ms` 轮询 + 最多 2 次 `90ms` 运动稳定等待，并在连续滚动不落定超过阈值时用首个移动帧做桥接帧，避免丢重叠或拼入半帧；
  - 横向自动滚动在原生 `MOUSEEVENTF_HWHEEL` 返回静止帧时自动回退至 `Shift + MOUSEEVENTF_WHEEL`。
- **回归防护**：Rust 单测 `test_vertical_and_horizontal_reject_reverse_scroll_without_overlap`、`test_static_frame_with_local_ui_change_does_not_phantom_stitch`、`test_horizontal_multi_step_stitch_with_disjoint_rejection`。
- **证据**：2026-12-28 排查手动长截图重叠与横向长截图补齐；改动位于 `app/ext/pixwit-native/src/scroll_capture.rs`、`app/App.tsx`、`app/windowOptions.ts`。

### KB-20 Win32 剪贴板退避重试与选区单次复制事务

- **典型现象**：框选截图后点击「复制」（或按 `Enter` / `Ctrl+C`）偶发需要按 2 次；第一次要么底部闪出 `OpenClipboard failed` 气泡且遮罩不关闭，要么完全无反应、第二次按才关闭并多存一张重复历史截图。
- **根因**：
  1. `PreparedClipboardDib::commit_format` 与 `read_clipboard_image_or_text` 单次裸调 `OpenClipboard(null_mut())` 零重试；Windows 11 `ClipboardSvc`/`cbdhsvc`、`TextInputHost` 或手机剪贴板同步工具收到 `WM_CLIPBOARDUPDATE` 时会短暂持锁数毫秒；
  2. 未标注新选区点「复制」时，`handleOverlayCopy` 先调 `ensureRegionCommitted -> captureRegion`（`auto_copy_on_capture=true` 时先写一次 `CF_DIB` 并唤醒系统剪贴板监听），微秒级后又紧接着调 `copyLastCapture`；一旦监听进程合成格式递增了 `GetClipboardSequenceNumber()` 或持锁未放，第二次 `OpenClipboard` 即撞锁报 `OpenClipboard failed`；
  3. `commit_capture_to_state_ex` 在自动复制撞锁时将 `CaptureResult.ok` 误置为 `false` 且 `modified=false`，导致 `ensureRegionCommitted` 静默返回 `false`（无 Toast）并迫使用户二次点击；此外热复用遮罩隐藏时卸载了此前被聚焦的工具栏 `<Button>`，下次唤醒未重新 `.focus()` 根节点。
- **必须遵守**：
  - Win32 剪贴板读写统一走带有限退避重试的 `open_clipboard_with_retry`（空闲态首次即成功零延迟；争用时短暂退避重试，耗尽后返回中文可读提示）；
  - `capture_region` 的像素裁剪成功即返回 `ok: true`，通过 `clipboardCopied` 独立汇报自动复制结果；自动复制失败时必须保持 `modified = true` 以便后续显式复制补写；
  - 前端 `handleOverlayCopy` 通过 `resolveOverlayCopyAction` 判定：未提交新选区若在本次 `captureRegion` 中已成功写入剪贴板，直接完成并关闭遮罩，禁止背靠背二次调用 `copyLastCapture`；
  - `RegionSelectorOverlay` 根 `<View focusable>` 绑定 `ViewRef`，在冷开、热复用唤醒、框选释放与子模式退回时主动恢复根焦点。
- **回归防护**：Rust 单测 `test_retry_clipboard_open_recovers_from_transient_lock_with_zero_overhead_when_free`、`test_resolve_auto_copy_outcome_preserves_region_commit_and_marks_dirty_on_contention`；前端单测 `resolveOverlayCopyAction avoids redundant back-to-back OpenClipboard when captureRegion already copied`。

## 4. 维护规则

- 新条目使用 `KB-xx` 编号；不删除历史条目，过时内容标记替代关系。
- 每条至少包含：现象/信号、根因、约束、回归防护、证据链接。
- 一次性偶发故障不强行建条目；当出现第二次同类现象、或根因具有平台/架构普适性时必须沉淀。
- 与 `CONSTRAINTS.md` 有冲突时，以约束库中的产品/安全硬约束为准，并修正知识库。
