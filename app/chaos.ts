// PixWit 的 nsh-chaos 脚本：原生模块打桩、自定义用户动作、以及胶囊入口的应用级不变量。
//
// 只做 `import type`（打包时擦除）——不 import "nsh-chaos" 的运行时值，否则 app/tsconfig.json 下
// `nsh check` 会报 Cannot find module "nsh-chaos"（PixWit 不依赖 nsh-chaos，库由 nsh-chaos CLI 打包进
// app/.nsh-chaos/lib）。下面这些接口照 nsh-chaos/src/types.ts 的最小可用子集声明。
import type { App } from "nsh/test";

/** 胶囊上两个图标按钮的 accessibilityLabel（App.tsx:2027 / 2050）。胶囊没有 <Text>，只能用 label: 选择器。 */
const CAPTURE = "label:区域截图";
const HIDE = "label:隐藏到系统托盘";

/** nsh-chaos 传给 custom action 的随机源（只用得到这几个方法）。 */
interface ChaosRng {
  next(): number;
  int(min: number, max: number): number;
  chance(p: number): boolean;
}

/** nsh-chaos 记录的请求（RequestRecord 的子集）。 */
interface RequestRecord {
  id: number;
  t: number;
  method: string;
  url: string;
  endpoint: string;
}

/** nsh-chaos 记录的 WebSocket 事件（WsRecord 的子集）。 */
interface WsRecord {
  id: number;
  t: number;
  url: string;
  kind: string;
}

/** 一个 seed 展开出的场景（Scenario 的子集）。 */
interface Scenario {
  seed: number;
  duration: number;
  presets: string[];
}

interface InvariantContext {
  app: App;
  now: number;
  requests: readonly RequestRecord[];
  wsEvents: readonly WsRecord[];
  scenario: Scenario;
}

interface Invariant {
  name: string;
  check: (ctx: InvariantContext) => string | null | undefined | void;
}

// ---------------------------------------------------------------------------------------------
// 原生依赖打桩
// ---------------------------------------------------------------------------------------------

/** 桩被调用的累计次数（同一个 `nsh test` 进程内所有 seed 共享，因此下方 invariant 按 seed 取差值）。 */
const stubCalls = { freezeScreen: 0, logViewerEvent: 0 };

/** 我们自己的 action 实际按下「区域截图」的次数（同样进程内累计，按 seed 取差值）。 */
let capturePresses = 0;

/**
 * 每次按下「区域截图」都会走到 App.tsx:808 executeFreezeAndOpenOverlay，第一件事就是同步调用
 * `PixWitCore.freezeScreen()`（App.tsx:812）——那是真实的 Win32 抓屏。headless 默认 platform=ios 时
 * nsh/desktop 的 isAvailable 为 false，App.tsx:902 会把流程直接导到 freezeScreen，所以必须在这里打桩。
 *
 * 实测（app/.nsh-chaos 下的临时探针）：`open.modules["pixwit-native"]["PixWitCore.freezeScreen"]` 的函数桩
 * 会被调用（calls=1），返回的 JSON 字符串无论同步还是被 NSH 包成 Promise，App.tsx:812 的 parseJson 都落到
 * `{ ok: false, error }` 的回退值，走 App.tsx:823-827 的「冻结失败」分支：只 `statusHint.set(...)` +
 * `showCapsule()`（而 showCapsule 在 !isAvailable 时首行 return），不新开窗口、不再调任何原生函数、
 * 不产生 commit（workCounts 实测不变）。这样 headless 运行不会真的抓屏，也不会往用户目录写任何东西。
 *
 * `PixWitCore.listVisibleWindows` / `PixWitCore.logViewerEvent` 一并打桩：前者是 ok:true 分支与初始化路径
 * 的下一个调用点，后者会向 `%LOCALAPPDATA%/PixWit/viewer_launch.log` 追加内容（声明见不入库的生成文件
 * `app/.nsh/types/pixwit-native.d.ts`：`logViewerEvent(msg: string): boolean`）。
 */
const nativeStubs = {
  // 真实实现会冻结鼠标所在显示器并分配像素缓冲；这里只回一个固定的「抓屏失败」结果。
  "PixWitCore.freezeScreen": (): string => {
    stubCalls.freezeScreen++;
    return JSON.stringify({
      ok: false,
      originX: 0,
      originY: 0,
      width: 0,
      height: 0,
      previewUrl: "",
      elapsedMs: 0,
      error: "nsh-chaos 桩：headless 不执行真实抓屏",
    });
  },
  "PixWitCore.listVisibleWindows": (): string => "[]",
  "PixWitCore.focusUpdateWindow": (): boolean => false,
  "PixWitCore.requestViewerImageAsync": (): string => JSON.stringify({ ready: false, inFlight: false, requestId: 0, result: null }),
  "PixWitCore.pollViewerImage": (): string => JSON.stringify({ ready: false, inFlight: false, requestId: 0, result: null }),
  "PixWitCore.cancelViewerImageLoad": (): boolean => true,
  "PixWitCore.requestExportImageFormatAsync": (): string => JSON.stringify({ requestId: 0 }),
  "PixWitCore.pollExportImageFormat": (): string => JSON.stringify({ ready: false, inFlight: false, requestId: 0, result: null }),
  "PixWitCore.requestOcrCurrentCaptureAsync": (): string => JSON.stringify({ requestId: 0 }),
  "PixWitCore.requestOcrImageAsyncForce": (): string => JSON.stringify({ requestId: 0 }),
  "PixWitCore.pollOcrImage": (): string => JSON.stringify({ ready: false, inFlight: false, requestId: 0, stage: "", progressDone: 0, progressTotal: 0, result: null }),
  "PixWitCore.getCurrentCapturePreview": (): string => "",
  "PixWitCore.logViewerEvent": (): boolean => {
    stubCalls.logViewerEvent++;
    return true;
  },
};

// ---------------------------------------------------------------------------------------------
// 自定义用户动作（由场景在 actionRate 下随机抽取执行；抛错只会记为 step failed，不算违规）
// ---------------------------------------------------------------------------------------------

const actions = [
  {
    custom: "press-hide",
    weight: 2,
    // App.tsx:2047 Button onPress={hideCapsule}；hideCapsule（App.tsx:714）在 !isAvailable 时首行 return，
    // 所以 headless 下点「隐藏到系统托盘」必须是空操作：胶囊不能消失。消失会被 capsule-controls-visible 抓到。
    run: async (app: App): Promise<void> => {
      if (!app.shows(HIDE)) return;
      await app.press(HIDE);
    },
  },
  {
    custom: "press-capture",
    weight: 2,
    // App.tsx:2024 Button onPress={() => startCaptureFlow(false)} → executeFreezeAndOpenOverlay（App.tsx:808）→
    // PixWitCore.freezeScreen() 被打桩拦截。这条路径覆盖「按了抓屏但原生抓屏失败」的降级分支（App.tsx:823-827），
    // 要求应用不崩溃、不重入、胶囊入口仍然可用（由下方 invariant 断言）。
    run: async (app: App): Promise<void> => {
      if (!app.shows(CAPTURE)) return;
      await app.press(CAPTURE);
      capturePresses++;
    },
  },
  {
    custom: "capture-then-hide",
    weight: 1,
    // 连点两个按钮（顺序随机）：验证抓屏与收起到托盘交替发生时不会互相打断、不留下悬空状态。
    run: async (app: App, rng: ChaosRng): Promise<void> => {
      const order = rng.chance(0.5) ? [CAPTURE, HIDE] : [HIDE, CAPTURE];
      for (const sel of order) {
        if (!app.shows(sel)) continue;
        await app.press(sel);
        if (sel === CAPTURE) capturePresses++;
      }
    },
  },
];

// ---------------------------------------------------------------------------------------------
// 不变量（每 tick 调用一次；返回字符串即违规，该 invariant 之后不再重复报告）
// ---------------------------------------------------------------------------------------------

/** 「原生抓屏必须始终被桩拦截」这条不变量的 per-run 基线；按 scenario 对象身份区分同 seed 的重放/最小化。 */
let markScenario: Scenario | null = null;
let mark = { freezeBase: 0, pressesBase: 0 };

const invariants: Invariant[] = [
  {
    // 胶囊是这个桌面应用的唯一常驻界面（App.tsx:1979-2070 迷你悬浮胶囊，两个 38×38 / 38×20 的图标按钮）。
    // 无论生命周期切换、时钟跳变、viewport/主题抖动、图片加载失败还是被乱点，入口都必须保持可见、可点、
    // 有非退化尺寸、未被 visibility:hidden 隐藏、未被裁剪。
    name: "capsule-controls-visible",
    check: ({ app, now }) => {
      const problems: string[] = [];
      const targets: { sel: string; minW: number; minH: number }[] = [
        { sel: CAPTURE, minW: 32, minH: 32 }, // 设计值 38×38（App.tsx:2031-2032）
        { sel: HIDE, minW: 32, minH: 12 }, // 设计值 38×20（App.tsx:2054-2055）
      ];
      for (const { sel, minW, minH } of targets) {
        if (!app.shows(sel)) {
          problems.push(`${sel} 不在屏上`);
          continue;
        }
        if (!app.enabled(sel)) problems.push(`${sel} 被禁用`);
        const box = app.layout(sel);
        if (!box) {
          problems.push(`${sel} 没有布局盒`);
          continue;
        }
        if (box.hidden) problems.push(`${sel} 被 visibility:hidden 隐藏`);
        if (box.clipped) problems.push(`${sel} 被裁剪`);
        if (box.width < minW || box.height < minH) {
          problems.push(`${sel} 尺寸退化 ${box.width}x${box.height}（下限 ${minW}x${minH}）`);
        }
      }
      return problems.length === 0 ? null : `t=${now}ms ${problems.join("；")}`;
    },
  },
  {
    // env-churn 会切换 viewport（390×844 / 844×390 / 320×568 / 768×1024 / 1280×720）。胶囊是靠 flex 布局
    // 撑满窗口的（App.tsx:1984-2000），任何尺寸下两个按钮都必须仍落在视口内，否则用户根本点不到。
    name: "capsule-controls-in-viewport",
    check: ({ app }) => {
      const root = app.layoutTree()[0];
      if (!root) return null; // 没有布局树（理论上不会）时不臆断
      const vw = root.frame.width;
      const vh = root.frame.height;
      const problems: string[] = [];
      for (const sel of [CAPTURE, HIDE]) {
        const box = app.layout(sel);
        if (!box) continue; // 缺失由 capsule-controls-visible 报告
        if (box.x < -0.5 || box.y < -0.5 || box.x + box.width > vw + 0.5 || box.y + box.height > vh + 0.5) {
          problems.push(`${sel} 越界 (${box.x},${box.y} ${box.width}x${box.height}) 视口 ${vw}x${vh}`);
        }
      }
      return problems.length === 0 ? null : problems.join("；");
    },
  },
  {
    // 胶囊的结构约束：两按钮同列（x 有重叠）、「隐藏到系统托盘」严格排在「区域截图」下方且不重叠
    // （App.tsx:2003-2064：拖拽条 12 + gap 5 + 抓屏 38 + gap 5 + 收起 20 的一列 column 布局）。
    // 顺序颠倒/重叠意味着按钮会互相遮挡或被拖拽条压住。
    name: "capsule-controls-layout-order",
    check: ({ app }) => {
      const cap = app.layout(CAPTURE);
      const hide = app.layout(HIDE);
      if (!cap || !hide) return null;
      if (hide.x + hide.width <= cap.x || cap.x + cap.width <= hide.x) {
        return `两个按钮不在同一列：区域截图 x=${cap.x}…${cap.x + cap.width}，隐藏到系统托盘 x=${hide.x}…${hide.x + hide.width}`;
      }
      if (hide.y < cap.y + cap.height - 0.5) {
        return `隐藏按钮未排在截图按钮下方：区域截图 y=${cap.y}+${cap.height}，隐藏到系统托盘 y=${hide.y}`;
      }
      return null;
    },
  },
  {
    // 离线承诺（AGENTS.md / 本仓库不变量）：PixWit 是离线桌面应用，没有 fetch、没有 WebSocket。
    // 比任何阈值 oracle 都严格——混沌场景下发生的网络活动只能是缺陷。
    name: "no-network-activity",
    check: ({ requests, wsEvents, now }) => {
      if (requests.length > 0) {
        const r = requests[0];
        return `离线应用发起了 ${requests.length} 个请求，首个是 ${r.method} ${r.url}（t=${now}ms）`;
      }
      if (wsEvents.length > 0) {
        return `离线应用建立了 WebSocket：${wsEvents[0].url}（${wsEvents[0].kind}）`;
      }
      return null;
    },
  },
  {
    // headless 运行不得触碰真实用户数据：open.storage 留空时应用不该自己写入任何存储键，
    // 也不该调用 PixWitCore.logViewerEvent（会向 %LOCALAPPDATA%/PixWit/viewer_launch.log 追加内容，
    // 声明见生成文件 app/.nsh/types/pixwit-native.d.ts 的 logViewerEvent(msg: string): boolean）。
    // 打桩后该计数必须恒为 0，否则说明有路径绕过了桩。
    name: "headless-no-side-effects",
    check: ({ app }) => {
      const keys = Object.keys(app.storage());
      const problems: string[] = [];
      if (keys.length > 0) problems.push(`应用写入了存储键：${keys.join(", ")}`);
      if (stubCalls.logViewerEvent > 0) problems.push(`PixWitCore.logViewerEvent 被调用 ${stubCalls.logViewerEvent} 次（会写真实日志文件）`);
      return problems.length === 0 ? null : problems.join("；");
    },
  },
  {
    // PixWit 只在托盘菜单「退出 PixWit」与 Application.on("quit") 里退出；胶囊上的两次图标按压绝不能
    // 让应用退出（App.tsx:714-717 hideCapsule、App.tsx:894-905 startCaptureFlow 都没有退出路径）。
    name: "app-does-not-quit",
    check: ({ app, now }) => {
      if (app.quit()) return `t=${now}ms 应用在场景中途退出了（胶囊交互不应触发退出）`;
      return null;
    },
  },
  {
    // 真实抓屏守卫：headless 下 `PixWitCore.freezeScreen` 必须始终被 chaos.ts 的桩拦截（详见 nativeStubs 注释）。
    // 若某次「区域截图」按压没有让桩计数 +1，说明打桩失效、App.tsx:812 已经打到真实 Win32 抓屏；
    // 若桩计数多于我们的按压数，说明应用自己抓屏或一次按压重入多次。
    // a11y-explore 时跳过：它用 role:button[…] 直接点按钮，无法归因到我们的计数。
    name: "native-capture-stays-stubbed",
    check: ({ scenario }) => {
      if (scenario.presets.includes("a11y-explore")) return null;
      if (markScenario !== scenario) {
        markScenario = scenario;
        mark = { freezeBase: stubCalls.freezeScreen, pressesBase: capturePresses };
      }
      const presses = capturePresses - mark.pressesBase;
      const calls = stubCalls.freezeScreen - mark.freezeBase;
      if (calls < presses) {
        return `按了 ${presses} 次「区域截图」但 freezeScreen 桩只被调用 ${calls} 次：打桩失效，headless 下可能触发了真实 Win32 抓屏`;
      }
      if (calls > presses) {
        return `freezeScreen 桩被调用 ${calls} 次，但用户只按了 ${presses} 次「区域截图」：应用自行抓屏或一次按压重入多次`;
      }
      return null;
    },
  },
];

export default {
  // mergeConfig 对 open 做浅合并（Toml 的 [open] locale 会保留），modules 无法写进 TOML，所以放在这里。
  open: {
    modules: { "pixwit-native": nativeStubs },
  },
  actions,
  invariants,
};
