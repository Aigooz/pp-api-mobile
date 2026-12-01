# 版本规则

项目版本严格使用 `X.Y.Z`，发布标签使用 `vX.Y.Z`。`version.json` 是唯一权威来源；Android 在构建时直接读取它，iOS 的 `Version.xcconfig`、README 和版本历史由脚本同步。

## 升级类型

| 类型 | 何时使用 | 示例 |
| --- | --- | --- |
| `patch` | 后向兼容的缺陷修复、界面校正、性能和安全修复，不增加新的用户能力 | `1.41.4 → 1.41.5` |
| `minor` | 新增后向兼容的用户功能、页面、业务能力或公开接口 | `1.41.4 → 1.42.0` |
| `major` | 不兼容改动，例如数据格式、更新协议、签名身份或最低系统版本发生破坏性变化 | `1.41.4 → 2.0.0` |

每次升级只允许增加一个级别，并将低位归零。不能从 `1.41.4` 跳到 `1.43.0`、`2.1.0`，也不能使用 `1.41`、`1.41.4-beta` 或带前导零的数字。

## 发布流程

只在准备发布时升级一次版本：

```sh
npm run version:check
npm run version:bump -- patch --reason "修复生图渠道匹配"
npm test
```

将 `patch` 按实际内容替换为 `minor` 或 `major`。脚本会：

- 把版本提升到唯一合法的下一版本；
- 将 Android 和 iOS 共用的构建号 `versionCode` 精确增加 1；
- 同步 `version.json`、iOS 配置和 README；
- 将升级类型、时间和原因写入不可回退的版本历史；
- 拒绝在当前版本尚未打 Git 标签时再次升级，防止同一个未发布版本被反复加号。

确认测试和构建通过后，创建与版本完全相同的标签，例如 `v1.41.5`。标签不可删除后重用，也不能把旧版本号重新发布。

## 强制校验

`npm test`、iOS 构建工作流和 `npm run version:check` 都会检查：

- 版本是否符合无前导零的 `X.Y.Z`；
- 历史是否只按 `patch`、`minor`、`major` 单步递增；
- `versionCode` 是否每次只增加 1；
- Android、iOS 与 README 是否指向同一版本。

不要手工修改 `version.json`、`ios/Version.xcconfig`、Xcode 版本字段或 README 中的版本号。出现不一致时构建或测试会直接失败。
