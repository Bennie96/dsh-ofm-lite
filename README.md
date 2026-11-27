# dsh-ofm-lite

DeepSeek Harness（DSH）的本地精简版渠道插件。

它把七家网页账号渠道、CodeArts（华为云）、豆包工作接到 DSH 的统一模型列表里，再附一个本地 OpenAI 兼容网关和一份运行日志。包体约 5.7 MB，不含匿名免费车道那套 96 MB 的引擎。

这是一个自用、本地安装的包，不发布到 npm。渠道靠你自己的网页账号登录，不是官方 API；豆包一条属于逆向接法，账号风险由使用者自己承担。

## 功能

- **账号渠道卡**：Qoder、Qoder CN、TRAE、Loomy、Raccoon、ZCode、Gemini 七家。每张卡可登录、看余额、逐行开关模型、测试出字。
- **CodeArts（华为云）**：单独一张卡，同一套操作——签到、套餐积分、余额、模型逐行开关、测试出字。
- **豆包工作**：单独一张卡，模型表随豆包客户端更新，无签到，额度按点计。详见下文。
- **CLI 接入**：perch / claude / codex / opencode / gemini 五家的代码还在包里，但默认不挂载——不注册模型、不起子进程、面板里也没有这一页。开关见下文。
- **本地网关**与**运行日志 / 数据看板**：OpenAI 兼容转发端口、请求日志、Token 用量统计。

面板默认是三个页签：渠道、运行日志、网关；CLI 页仅在打开开关后出现（届时共四个）。

## 豆包工作通道

代码在 `src/doubao/`。

**模型表不写死。** 豆包客户端把服务端下发的菜单缓存在 `%LOCALAPPDATA%\Doubao\User Data\Default\Preferences` 的 `saman.local_storage_for_web['frontend-request-cache']` 里（键名 `menuConfV2`），每条带 `model_item_key`、`tag_list`（倍率文案）、`reasoning_effort_config` 和上下文窗口。`menu.js` 直接读这份缓存，新模型、新价格、新档位会跟着客户端更新；读不到才回落到 `models.js` 的快照。模型 id 用 `model_item_key`，例如 `doubao::person-deepseek-v4-pro-ga-260813`。

**登录**：卡片上点「浏览器扫码登录」会起一个专用 Chromium（profile 放在 `~/.dsh/doubao-browser-profile`，扫一次之后下次免扫），打开 `www.doubao.com/chat/`。登录成功后由 CDP 的 `Storage.getCookies` 取全部 cookie，只留下 doubao / bytedance 域，要求 `sessionid`、`uid_tt`、`uid_tt_ss`、`sid_tt`、`ttwid` 这几枚齐全，然后立刻打额度接口验一次，服务端点头才落盘到 `DOUBAO_ACCOUNT`。也可以手动粘整串 Cookie；只粘 `sessionid` 一枚，服务端会回 `user invalid / user_id=0`。

**接口**取自豆包网页端的真实请求（2026-11-27 用 CDP 抓包确认，不是猜的）：

| 用途 | 接口 |
| --- | --- |
| 对话（含流式） | `POST /chat/completion`，响应固定是 SSE |
| 额度概览 | `/alice/commerce/sale/subscription/quota/summary/` |
| 额度明细 | `/alice/commerce/sale/subscription/quota_balance/detail/` |
| 权益用量 | `/alice/commerce/sale/entitlement/usage_detail/` |
| 用量时间线 | `/alice/commerce/usage/timeline/` |

**请求体字段**照抄网页端实际发出的那一份：`client_meta`、`messages`、`option`；模型与模式写在 `model_config`、`conversation_init_ext`、`aggregate_params` 三处。`bot_id` 从 Preferences 里读。`mode_id=1` 是对话模式；`mode_id=3` 是「工作任务」模式，带 `need_deep_think:10001`，烧付费额度。

**倍率**显示客户端 `tag_list` 里的原文（`0.65x`、`限时优惠 0.01x` 这类），只做展示，不参与计费。

**端点诊断**会逐个探上面的接口，把状态码与响应开头原样回显，不替服务端粉饰。服务端回 200 但 body 里有业务错误（登录过期、限流 710022002、system error 710020702）时，翻成人话抛出，不伪装成空回复。

**风险**：豆包与七家渠道都不是官方 API，豆包一条属于逆向接法；客户端升级会改接口与模型枚举，需要手工对齐。判异常时受影响的是你自己的账号。本项目仅供个人学习与本地使用，不提供任何兼容性或可用性保证，也不鼓励高频调用；使用者自行承担账号与服务条款风险。

## 安装

把包放到本地目录，例如 `C:/path/to/dsh-ofm-lite`，然后在 `~/.dsh/profiles/desktop/package.json` 里加：

```jsonc
"dependencies": { "dsh-ofm-lite": "link:C:/path/to/dsh-ofm-lite" }
```

并在 `dsh.profile.bundles` 里加一行 `dsh-ofm-lite`。`cordis.patch.yml` 会把这个包挂上宿主半身，浏览器半身由 `package.json` 的 `dsh.client` 声明。

改插件后要**完全退出 DSH 再打开**（托盘退出，不是关窗口）；仅刷新页面只更新界面。

发行目录里另有一键安装脚本 `安装.ps1`，会备份 `package.json` 为 `.bak-ofm`，写入 `file:` 依赖和 bundles 后跑 `npm install`：

```powershell
powershell -ExecutionPolicy Bypass -File .\安装.ps1
```

如果 profile 不在默认位置：`powershell -ExecutionPolicy Bypass -File .\安装.ps1 -Profile "D:\你的\.dsh\profiles\desktop"`。

## CLI 接入的开关

默认是关的。判断点在 `settings.cliHub.disabled`：只有明确写成 `false` 才会挂载 CLI 车道。

```jsonc
// ~/.dsh/our-free-model/settings.json
"cliHub": { "disabled": false }
```

关着的时候模型列表里不会出现 `cli-hub` 路由，宿主启动时也不会去探 `--version`，不会有进程被拉起。要彻底删掉，直接删 `src/cli-hub/` 并移除 `index.js` 里那段 `ctx.inject`，重启即可。

## 渠道配置更新

渠道页的「检查更新」不只问 npm：npm 的 `dist-tags.latest` 常常落后于上游发版（2.8.9 已发时它还挂着 2.8.5），所以探测会同时看 jsDelivr 的 GitHub 版本索引、GitHub 的 `releases.atom` 与 npm 的完整版本表，取其中最高的稳定版（`-macos-unofficial` 这类预发布不参与）。装的时候 npm 有对应版本才下 tarball，否则按版本从 jsDelivr / raw.githubusercontent 逐文件取。

更新只替换 `vendor/channel-pack` 下的 `pack.js`、`qoder-auth-wasm.wasm`、`NOTICE.md`、`LICENSE`，装前整目录备份到 `~/.dsh/our-free-model/_state/backup/`。pack 在宿主启动时 import，装完必须重启 DSH 才生效。

## 数据放在哪

| 内容 | 位置 |
| --- | --- |
| 插件设置、CLI / CodeArts / 豆包的模型开关 | `~/.dsh/our-free-model/settings.json` |
| 运行日志、任务留档、CLI 探测缓存 | `~/.dsh/our-free-model/_state/` |
| 七家渠道的账号池与开关 | `~/.dsh/channel-pack/state.json` |
| 各渠道凭据（含 `DOUBAO_ACCOUNT`） | `~/.dsh/.credentials.yaml` |

包目录本身只放代码和静态资源，运行时不往里写东西，所以可以原样打包分发。包里没有登录态、账号或日志。

上传或打包前跑一次自检，拦住混进来的凭据、日志和设备指纹：

```bash
node scripts/check-public-safe.mjs
```

退出码 0 才上传。`.gitignore` 同时挡住 `.credentials*`、cookie、DPAPI、指纹 json、`_state/` 和日志；`debug.log` 若在 DSH 运行时被占用无法移走，也被两者排除。设备标识不写死在代码里，默认每次启动生成同形状数字串，需要固定身份时用 `DOUBAO_DEVICE_ID` / `DOUBAO_WEB_ID` 覆盖。

## 致谢

这个包不是在零的基础上写出来的，成分得说清楚，免得把别人的东西算到自己头上，也免把自己的算到别人头上。

- 感谢 [@ebony-vinyl](https://www.npmjs.com/~ebony-vinyl) 的 [dsh-our-free-model](https://www.npmjs.com/package/@ebony-vinyl/dsh-our-free-model)（MIT）。渠道卡的框架与页面结构、本地 OpenAI 兼容网关、免密模型清单与额度看板、存储层、更新与清单校验机制都来自它，是这套插件的骨架；本包保留了它的 LICENSE。
- 感谢 [Jet（iJetLi）](https://gitee.com/iJetLi) 以 MIT 发布的渠道实现。`vendor/channel-pack` 里的七家渠道实际实现源自它（吸收的提交 `345f0a07b22713c0ae189ca7d8b97ec4f64626c6`，2026-10-06），经上游吸收后重新打包成单个 `pack.js`。本包原样沿用，`LICENSE` 与 `NOTICE.md` 一并保留。
- 感谢 [Wahwayhale/dsh-connect-doubao](https://github.com/Wahwayhale/dsh-connect-doubao)（MIT）：`src/doubao/` 豆包通道借鉴了它的接法（网页端接口与请求体结构、客户端菜单模型表、扫码登录后复用本机登录态）。其许可全文见 `src/doubao/LICENSE`。
- 此外，模型与供应商元数据参考了 [models.dev](https://github.com/anomalyco/models.dev)（MIT）。

本包自己的部分：`src/cli-hub`（五家 CLI 接入，从本地两份独立实现 `dsh-cli-hub`、`dsh-perch-adapter` 合并移植，现默认停用）、`src/codearts`（华为云渠道卡），以及模型开关持久化、批量开关、运行状态移出包目录、渠道配置单独跟随上游更新等改动。`src/doubao` 在借鉴 dsh-connect-doubao 的基础上，按 DSH 的 adapter 契约重写，并加了本包的端点诊断与错误翻译。

按精简目标去掉的部分：匿名免费车道（magpie 引擎及其分片）、EAC、订阅、聚合、转发、扩展市场、整包热重载式升级；这些代码路径与页面不再提供。

## License

MIT。上游与第三方许可随包保留在 `LICENSE` 与 `vendor/channel-pack/`。
