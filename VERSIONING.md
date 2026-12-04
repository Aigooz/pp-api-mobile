# SemVer 2.0.0 版本规则

项目强制使用 [Semantic Versioning 2.0.0](https://semver.org/) 的核心版本格式。应用版本必须精确写成 `MAJOR.MINOR.PATCH`，Git 发布标签必须精确写成 `vMAJOR.MINOR.PATCH`。

`version.json` 是唯一权威来源。Android 构建直接读取它；iOS 的 `Version.xcconfig`、README 和版本历史只能通过版本脚本同步。禁止手工修改任何版本字段或手工创建发布标签。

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
```

`version:bump` 会执行：

- 校验当前版本严格符合 SemVer 2.0.0 核心 `X.Y.Z`。
- 只生成唯一合法的下一版本，并正确将低位归零。
- 要求当前版本已经存在指向发布历史的 annotated `vX.Y.Z` 标签。
- 将 Android 和 iOS 共用的 `versionCode` 精确增加 1。
- 同步 `version.json`、iOS 配置、README 和不可回退的版本历史。
- 写入升级类型、UTC 时间和至少 6 个字符的升级原因。

`version:tag` 只会在工作区没有已跟踪文件改动时，为当前已提交版本创建 annotated `vX.Y.Z` 标签；已存在标签绝不覆盖。

## 强制校验

`npm test`、`npm run version:check`、Android release 构建和 iOS 构建都会拒绝以下情况：

- 任何不符合严格 SemVer 核心 `X.Y.Z` 的版本。
- 任一历史版本不是上一版本的单步 `patch`、`minor` 或 `major` 升级。
- `minor` 或 `major` 升级没有正确将低位归零。
- `versionCode` 没有精确增加 1，或出现重复。
- Android、iOS、README 与 `version.json` 不一致。
- GitHub Release 标签不是当前版本的 `vX.Y.Z`。

Android 和 iOS 更新器也会拒绝无 `v`、两段、四位、带前导零、带预发布或构建后缀的发布标签。任何不一致都必须让构建或发布失败，不允许自动猜测或容错比较。

规则常量固定在 `scripts/version.mjs`、`UpdateRules.java` 和 `UpdateManager.swift` 中；`version.json` 只保存当前版本和发布历史，不能用配置覆盖格式规则。
