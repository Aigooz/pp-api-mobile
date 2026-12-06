# SemVer 2.0.0 版本规则

项目强制使用 [Semantic Versioning 2.0.0](https://semver.org/) 的核心版本格式。应用版本必须精确写成 `MAJOR.MINOR.PATCH`，Git 发布标签必须精确写成 `vMAJOR.MINOR.PATCH`。

`version.json` 是唯一权威来源。Android 构建直接读取它；iOS 的 `Version.xcconfig`、README 和版本历史只能通过版本脚本同步。禁止手工修改任何版本字段或手工创建发布标签。

本规则自 `v1.41.5` 起完整生效。`version.json` 中的 `1.41.4` 是迁移基线，其历史标签早于版本文件；`v1.41.0` 至 `v1.41.2` 也属于旧 lightweight-tag 历史。它们仅作为只读兼容记录保留，不得据此降低任何新版本、正式构建或发布 workflow 的门禁。

## 唯一合法格式

```text
应用版本：X.Y.Z
发布标签：vX.Y.Z
```

其中每一段必须是非负十进制整数，符合 `0|[1-9][0-9]*`，即不能有前导零。

以下全部禁止：

- `1.41`、`1.41.8.0` 等多段或缺少段位的版本。
- `1.041.8`、`01.41.8`、`1.41.08` 等带前导零的版本。
- `1.41.8-beta`、`1.41.8-rc.1` 等预发布版本。
- `1.41.8+build.5` 等构建元数据后缀。
- `1.41.8` 作为 Git 标签，或 `V1.41.8`、`release-v1.41.8` 等其他标签格式。
- 复用、移动或删除已经发布的 `vX.Y.Z` 标签。

## 升级类型

| 类型 | 严格执行条件 | 唯一合法示例 |
| --- | --- | --- |
| `patch` | 后向兼容的缺陷修复、界面校正、性能优化或安全修复，不增加新的用户能力 | `1.41.8 → 1.41.9` |
| `minor` | 新增后向兼容的用户功能、页面、业务能力或公开接口；`PATCH` 必须归零 | `1.41.8 → 1.42.0` |
| `major` | 不兼容变更，例如数据格式、更新协议、签名身份或最低系统版本发生破坏性变化；`MINOR`、`PATCH` 必须归零 | `1.41.8 → 2.0.0` |

一次发布只能执行一个级别的递增。禁止跳过版本，例如 `1.41.8 → 1.43.0`、`1.41.8 → 2.1.0`。已经发布的版本不可更正、撤回或重新编号；分类错误只能通过下一个合法版本向前修复。

## 强制命令

只允许使用以下命令升级和标记版本：

```sh
npm run version:check
npm run version:bump -- patch --reason "修复后向兼容的缺陷"
npm run version:bump -- minor --reason "新增后向兼容的功能"
npm run version:bump -- major --reason "发布不兼容变更"
npm run version:tag
npm run version:check-tag -- v1.42.0
npm run version:check-release -- v1.42.0
npm run test:release:local -- v1.42.0 app/build/outputs/apk/release/app-release.apk
npm run test:release -- v1.42.0 app/build/outputs/apk/release/app-release.apk
```

`version:bump` 会执行：

- 校验当前版本严格符合 SemVer 2.0.0 核心 `X.Y.Z`。
- 只生成唯一合法的下一版本，并正确将低位归零。
- 要求当前版本已经存在指向发布历史的 annotated `vX.Y.Z` 标签，且标签提交内的 `version.json` 与标签版本、版本码一致。
- 将 Android 和 iOS 共用的 `versionCode` 精确增加 1。
- 同步 `version.json`、iOS 配置、README 和不可回退的版本历史。
- 写入升级类型、UTC 时间和至少 6 个字符的升级原因。

`version:tag` 只会在工作区没有已跟踪文件改动时，为当前已提交版本创建 annotated `vX.Y.Z` 标签；已存在标签绝不覆盖。

`version:check-tag` 和 `version:check-release` 都会校验 annotated tag、工作区 `version.json` 的版本、标签提交内 `version.json` 的完整版本历史，以及标签提交必须恰好等于当前 `HEAD`。`version:check-release` 还要求没有已跟踪文件的未提交改动，供正式构建和发布 workflow 使用。

`test:release:local` 只验证本地 APK 快照、签名证书、包名、版本码和版本名，可在尚未创建 GitHub Release 时使用。`test:release` 在此之上继续验证指定 tag 的 GitHub Release、已上传 asset、下载地址与远端 SHA-256，因此只能在 Release 发布后运行。

## 强制校验

`npm test` 和 `npm run version:check` 会拒绝以下版本源问题：

- 任何不符合严格 SemVer 核心 `X.Y.Z` 的版本。
- 任一历史版本不是上一版本的单步 `patch`、`minor` 或 `major` 升级。
- `minor` 或 `major` 升级没有正确将低位归零。
- `versionCode` 没有精确增加 1，或出现重复。
- Android 活动配置没有唯一读取 `version.json`，或 iOS、README 派生版本与 `version.json` 不一致。

`version:check-tag`、`version:check-release`、发布 workflow 和正式构建还会额外拒绝：

- Git 标签缺失、不是 annotated tag，或格式不是当前版本的 `vX.Y.Z`。
- 标签提交内的 `version.json` 与标签版本或版本码不一致。
- 标签提交没有精确指向本次构建的 `HEAD`。
- `version:check-release` 和发布构建存在已跟踪文件的未提交改动。

`test:release` 另外要求 GitHub Release 不是 draft、不是 prerelease，且标签、asset 名称、大小、下载地址和 SHA-256 全部匹配。

Android 和 iOS 更新器也会拒绝无 `v`、两段、四位、带前导零、带预发布或构建后缀的发布标签。任何不一致都必须让构建或发布失败，不允许自动猜测或容错比较。

规则常量固定在 `scripts/version.mjs`、`UpdateRules.java` 和 `UpdateManager.swift` 中；`version.json` 只保存当前版本和发布历史，不能用配置覆盖格式规则。

本地脚本可以阻止版本文件、标签内容和 `HEAD` 不一致，但不能把远端可变的标签自动变成不可变标签。仓库必须在 GitHub 对 `v*` 标签启用“禁止更新、禁止删除”的 ruleset 或等价保护，并给正式签名 job 配置受保护的 `release` environment 与人工审批。任何已发布标签都不允许移动；校验失败只能修复代码后创建下一个版本。

## Android 发布签名

正式 Android release 默认要求受保护的非 debug signing identity。`app/build.gradle` 用前四个变量创建 release signing config，并要求第五个标签变量同时存在：

- `PP_RELEASE_STORE_FILE`
- `PP_RELEASE_STORE_PASSWORD`
- `PP_RELEASE_KEY_ALIAS`
- `PP_RELEASE_KEY_PASSWORD`
- `PP_RELEASE_CERT_SHA256`
- `PP_RELEASE_TAG`

任何 `assembleRelease`、`bundleRelease` 或其他名称包含 `release` 的 Gradle 任务，在上述任一项缺失时都会直接失败。Gradle 会在构建前读取实际 keystore，并要求证书 SHA-256 与 `PP_RELEASE_CERT_SHA256` 完全一致。为兼容已发布的 `v1.41.9` 及更早版本，当前允许一个精确的白名单兼容指纹：`d9186624cfa4575aa965b67164fd473737acb6d633a249740532901b4876fdfd`。只有该历史指纹可以使用 `CN=Android Debug` 证书；任何其他 debug 指纹、未列出的证书或未知签名都会被拒绝。标签必须已 checkout，且 `PP_RELEASE_TAG` 与 `version.json`、标签提交内的 `version.json`、当前 `HEAD` 完全一致。CI workflow 另外要求 `PP_RELEASE_STORE_BASE64`，构建后用 `apksigner` 校验每个 signer 的证书指纹、拒绝非白名单 debug 证书，用 `aapt2` 校验包名、`versionName` 和 `versionCode`。

发布后验证还需要设置 `PP_RELEASE_CERT_SHA256`，并确保 `ANDROID_SDK_ROOT`/`ANDROID_HOME` 下的 `build-tools` 同时包含 `apksigner` 和 `aapt2`；也可用 `PP_RELEASE_APKSIGNER_PATH`、`PP_RELEASE_AAPT2_PATH` 显式指定。缺少任何工具或证书指纹都会失败，不会跳过校验。`tests/verify-release.mjs` 同样只接受上述历史 debug 指纹作为当前兼容身份，不会泛化放行 debug 证书。

仓库当前没有 Gradle wrapper。Android workflow 不创建临时 wrapper，而是由 `gradle/actions/setup-gradle` 提供系统 Gradle 8.9；如果系统 Gradle、Android SDK、`apksigner` 或 `aapt2` 不可用，workflow 会在构建前失败。本地正式构建需要自行准备这些前置条件，并设置上述环境变量。

Android workflow 将测试 job 与签名 job 分开。测试 job 不接触签名密钥；签名 job 重新 checkout 同一标签、再次执行 `version:check-release` 后才解码密钥。构建产物会先复制到独立 staging 目录，生成 SHA-256 sidecar，在 `test:release:local` 前后分别复核，最后上传的正是该 staging 文件。Actions artifact 不等同于 GitHub Release，发布 Release 后仍须运行带 GitHub API 校验的 `test:release`。

### 签名升级兼容性

签名身份切换不是普通补丁。已经安装的 APK 只有在同一签名证书下才能原地升级；从历史兼容证书切换到新 release certificate 会导致 Android 拒绝安装覆盖，通常必须卸载旧版后重新安装，并可能丢失本地数据。不得静默轮换签名证书。切换前必须明确通知用户、评估数据迁移和回滚方案，并将需要卸载重装的兼容性变化按 `major` 或项目评审确认的级别处理。

## iOS 发布包

iOS workflow 的手工 `workflow_dispatch` 也要求输入已存在的 annotated `vX.Y.Z` tag，并 checkout 该 tag；不允许从未打 tag 的分支构建。`Pp-API-iOS-unsigned-diagnostic.ipa` 只用于诊断，不是可安装的正式发布包，不得用正式名称或对用户宣称可安装。

正式签名包只在 tag push 或手工启用 `signed_release` 时构建，并要求以下 GitHub Actions secrets：

- `IOS_SIGNING_CERTIFICATE_P12_BASE64`
- `IOS_SIGNING_CERTIFICATE_PASSWORD`
- `IOS_PROVISIONING_PROFILE_BASE64`
- `IOS_TEAM_ID`
- `IOS_PROVISIONING_PROFILE_SPECIFIER`
- `IOS_CODE_SIGN_IDENTITY`
- `IOS_EXPORT_METHOD`

缺少任一签名 secret 时正式签名 job 必须失败，不能降级为 unsigned 包。正式签名 job 必须等待测试和 unsigned diagnostic（含模拟器启动）通过，并验证最终 IPA 的 bundle identifier、TeamIdentifier、embedded provisioning profile、entitlements、代码签名身份和版本号。签名 IPA 会复制到独立 staging 目录，生成 SHA-256 sidecar 并在上传前复核，最终上传该 staging 文件。

`IOS_EXPORT_METHOD` 只允许 `app-store`、`app-store-connect`、`enterprise` 或 `ad-hoc`，签名后的 `get-task-allow` 必须为 `false`。`IOS_CODE_SIGN_IDENTITY` 必须填写 `codesign -dv` 输出的完整 `Authority` 名称，而不是模糊别名。`IOS_PROVISIONING_PROFILE_SPECIFIER` 必须等于 profile 解码后的 `Name` 或 `UUID`。`IOS_PROVISIONING_PROFILE_BASE64` 必须对应 `com.ppapi.mobile` 的正式 distribution profile，且 TeamIdentifier、application-identifier 和 UUID 会与签名后的 IPA 交叉校验。
