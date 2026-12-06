# Pp API Mobile

Pp API 的第三方 Android 和 iOS 客户端。应用使用原生容器和共享移动界面，不代表 Pp API 官方。当前版本为 `1.41.10`。

## 功能

- 仪表盘、四位小数余额、实时余额与并发，以及支持精确时间范围的用量分析；今日 Token 使用 M/B 单位时固定展示四位小数。
- 模型广场与渠道状态，包含模型概览、名称/价格/上下文排序、双段价格、缓存价格、收藏和紧凑复制按钮；模型广场不显示厂商信息、最近使用和多余的详情占位，点击模型名称即可查看完整信息。
- “平台数据”原生页面展示请求数、Token 消耗、响应延迟、流式占比、模型与厂商排行、模型占比和用户集中度；支持今日/本周/本月/今年、统一实时周期和 TUI 自动刷新选择器。
- Canvas 生图工作台实现保留并与文本对话完全分离；但生产壳层按当前策略关闭入口，用户不能从生产版进入或调用生图工作台。保留实现的测试预览可覆盖 1–4 张结果、任务进度、历史、预览、保存、分享与提示词复制。
- 模型状态使用红、黄、绿三种标记，每个模型均可直接复制名称；站内新增分组或渠道会自动发现并同步。
- 登录页可选择记住密码，按账号保存到 Android Keystore 加密存储或 iOS 钥匙串；会话失效时先刷新会话，必要时自动恢复登录。网络临时故障不会直接清除账号，两步验证仍需本人确认；主动退出或移除账号会清除该账号保存的密码。
- 对话一键测试支持整个分组或单模型测试，所选模型全部同时发起，不设 4 路并发或分批队列；真实调用前说明费用、平台限流风险并要求二次确认，失败不重试。逐条显示输入/输出/缓存 Token、Token 合计、首字与实时总耗时。关闭测试窗口或切换页面后继续运行，测试图标用红点/绿点标记状态；切换账号、退出登录或令牌停用时停止。实际传输与接入并发仍受系统网络和服务器限制。
- 对话输入区兼容键盘覆盖与窗口缩小两类布局；Android 使用原生 IME 可见状态，输入时隐藏底部导航，收起键盘后恢复。测试范围为当前令牌所属分组的可用文本模型，不自动测试图片、视频等非文本模型；计时来自客户端，上游未返回的用量显示为破折号。
- iOS 全页面按安全区、320pt 小屏、常见 iPhone/iPad 和横屏压力布局检查；重点覆盖顶部/底部图标中心、长文本换行、弹窗、键盘避让、图表提示与控件交叠。对话空态、标题及提示文字固定行高并禁止系统自动放大；欢迎文案和操作按钮使用纵向布局。
- “我的”集中展示资料、余额、充值、兑换、订阅、订单与账号管理；订单和订阅可直达对应视图，登录、资料与账号页使用同一套原生风格组件。
- 对话工作台支持多回答版本切换、编辑保留旧分支、任意消息重试/收藏/删除、持久草稿、流式空闲超时恢复、思考过程折叠、精确 usage 展示，以及 Markdown/JSON 导入导出；Markdown、KaTeX、代码块和生图结果均可安全渲染，输入区在单行与多行状态下保持稳定对齐。令牌与模型选择列表适配长名称，图标和状态标签保持对齐，令牌和模型选择、历史对话及输入区图标在双端保持居中。
- 调用记录的延迟按 Sub2API 标准分档：首字 0–10 秒为绿色、10–30 秒为黄色、30–60 秒为橙色、超过 60 秒为红色；总耗时 0–60 秒为绿色、60–180 秒为黄色、180–300 秒为橙色、超过 300 秒为红色。首字与总耗时独立标色，输出 TPS 不参与标色。
- 充值中心按站内实时商品生成统一订阅列表；支持余额支付的商品会自动显示，不会写死具体套餐；金额预设跟随站内活动动态生成。
- 仪表盘、令牌并发和运行质量数据定时刷新；切换页面时复用已加载内容，减少重复等待。
- 兑换码区分订阅与余额；主题可独立切换明暗外观，顶部操作区与底部磨砂玻璃导航支持轻量果冻切换动效。
- Android 和 iOS 均支持应用内检查更新、断点续传下载与可见进度；iOS 提供未签名 IPA。

## 安装与更新

从 [GitHub Releases](https://github.com/Aigooz/pp-api-mobile/releases/latest) 下载：

- Android：`Pp-API-android.apk`。安装后可在「我的 → 软件更新」检查更新，系统会要求确认安装。
- iOS：`Pp-API-iOS-unsigned.ipa`。该文件不能直接安装，需使用自己的 Apple ID 等方式签名；设备要求 iOS 15 或更新版本。详见 [iOS 安装与构建说明](ios/README.md)。

旧版 Android 应用固定使用原更新仓库，迁移版本需要同时发布至旧更新仓库，供旧版升级；升级后从本仓库检查更新。iOS 旧版下载按钮仍会打开旧仓库，更新需重新签名。请勿删除旧仓库及迁移版本，否则旧版无法自动发现更新。

Android 更新器校验 Release 资产名称、版本、SHA-256、包名和签名。更新通知受系统调度和网络状态影响。

## 项目结构

- `app/src/main/assets/www/`：双端共享界面、业务逻辑和离线资源。
- `app/src/main/java/`：Android 容器和更新器。
- `ios/`：iOS 工程和原生桥接。
- `version.json`：Android、iOS 与发布流程共用的唯一版本源和升级历史。
- `scripts/version.mjs`：固定 SemVer 2.0.0 规则的版本校验、单步升级与标签工具。
- `tests/`：界面、业务流程和更新验证。
- `.github/workflows/`：iOS 云端构建及模拟器检查。

对话数据使用 `chat-store.js` 管理。旧版线性 `messages` 会在首次打开时迁移为消息节点；每个助手节点保存多个回答版本和 `selectIndex`。请求上下文始终根据当前选中的节点组装，因此切换回答版本不会改写原始消息，编辑用户消息也会保留旧分支。

## 本地开发与测试

需要 Node.js、npm，以及 Playwright 所需的浏览器：

```sh
npm ci
npx playwright install chromium webkit
npm run preview
npm test
```

iOS/WebKit 布局专项回归可单独运行：`npm run test:ios-layout`，平台数据页专项检查可运行 `node tests/ios-rankings-audit.mjs`。这些检查覆盖模拟 iPhone/iPad 尺寸、安全区与真实触摸事件，不替代真机目测。

真实服务只读测试需要自行设置 `PP_TEST_EMAIL` 和 `PP_TEST_PASSWORD` 后运行 `npm run test:live`；不要把凭据提交到仓库。模拟数据测试不需要真实账号。

## 构建与发布

Android 需要 JDK 17 或 21、Android SDK 35 和 Gradle 8.9。在配置 SDK 后运行 `gradle assembleRelease`，产物为 `app/build/outputs/apk/release/app-release.apk`。为兼容已安装版本，发布门禁只允许历史 APK 的精确证书指纹 `d9186624cfa4575aa965b67164fd473737acb6d633a249740532901b4876fdfd`；其他 debug 证书和未知证书仍会被拒绝。密钥不提交到仓库，更换密钥会导致无法覆盖安装，用户需卸载重装并可能丢失本地数据。

iOS 需要 macOS、Xcode 16 或更新版本；打开 `ios/PpApiMobile.xcodeproj`，或手动运行 `Build iOS package` 工作流。工作流生成未签名 IPA，并构建和启动模拟器。签名分发需要相应 Apple 开发者配置。

版本号只允许使用严格的 SemVer 2.0.0 核心格式 `MAJOR.MINOR.PATCH`，发布标签固定为 `vMAJOR.MINOR.PATCH`。不要直接修改 Android 或 iOS 工程里的版本字段：

```sh
npm run version:check
npm run version:bump -- patch --reason "修复后向兼容的缺陷"
npm run version:tag
npm run version:check-tag -- v1.41.10
```

脚本会同时更新唯一版本源 `version.json`、iOS 配置、README 和构建号历史。每次发布只能执行一个级别的 `patch`、`minor` 或 `major` 递增，不接受两段、四位、前导零、预发布或构建后缀。提交后只允许通过 `version:tag` 创建 annotated `vX.Y.Z` 标签。以该标签在本仓库创建正式 Release，上传 `Pp-API-android.apk` 和 `Pp-API-iOS-unsigned.ipa`；等待 GitHub 生成资产 SHA-256 后运行 `node tests/verify-release.mjs <vX.Y.Z> <APK路径>`。升级边界、发布流程和强制校验见 [VERSIONING.md](VERSIONING.md)。旧更新仓库已不可用；仍指向旧更新通道的客户端需先手动安装迁移版本，之后即可从本仓库检查更新。

## 数据与第三方组件

会话由 Android Keystore 或 iOS 钥匙串保护；浏览器预览不等同于原生安全存储。请勿提交账号、令牌、签名密钥或构建产物。随应用分发的第三方组件许可证位于 `app/src/main/assets/www/vendor/licenses/` 和 `app/src/main/assets/www/js/THIRD-PARTY-LICENSES.txt`。

聊天记录存放在按账号隔离的 WebView 本地存储，不会上传到项目仓库。应用不会持久化明文密码；聊天存储达到容量限制时会优先保留最近会话，并支持从对话设置导出 JSON 备份。
