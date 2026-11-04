# dsh-simple-answer 宿主依赖与命名修复验证

日期：2026-11-04（Asia/Shanghai）。插件：`0.2.4` → `0.2.5`。

## 已确认的问题

原声明将 `@deepseek-ai/dsh-llm` 和 `@deepseek-ai/dsh-tools` 的 `0.2.1-rc.3` 放入 `dependencies`。`checkpoint.js` 分别导入 `createUserMessage` 和 `defineTool`。

本机安装的 DSH 为 `0.2.1-rc.5`。使用安装包内实际的 `Context`、`PluginPackages` 和 `createRuntimeResolution`，为临时插件目录构造独立的本地链接解析环境。原声明下，插件取得的两个函数均与宿主导出的函数不同，确认会加载另一份包。未据此认定任何已有会话故障由它造成。

[DSH 官方发布文档](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/develop/basic/publish.md) 规定，共享宿主实例的包应同时声明在 `peerDependencies` 和 `devDependencies`。本地链接导入按各级 manifest 的 peer 声明路由到宿主，开发依赖副本用于独立测试。此次运行验证与该规则一致。

## 修复

- 两个 DSH 包改为 `peerDependencies: >=0.2.1-rc.3`，与现有 DSH 最低版本要求一致。
- 保留 `devDependencies` 中固定的 `0.2.1-rc.3`，继续运行原有真实服务回归测试。
- 两个 peer 标记为 optional，避免包管理器在生产安装时自动安装另一套 DSH；实际加载仍要求宿主提供这两个包。
- 生产依赖仅保留 `zod@4.4.3`；同步锁文件和安装说明，未改检查点或回复提示词逻辑。

## 验证结果

| 验证 | 结果 |
| --- | --- |
| 原声明的宿主实例断言 | 如预期失败：`tools: false, llm: false` |
| 修复后的宿主实例断言 | 通过：`tools: true, llm: true`，宿主两包均为 `0.2.1-rc.5` |
| 宿主服务加载本地开发副本 | 通过，注册 `substep_checkpoint` |
| `pnpm test` | 57 项通过，开发运行时仍为 `0.2.1-rc.3` |
| `npm pack --ignore-scripts` | 包含 README、入口、检查点实现、Cordis patch 和 manifest，共 5 个文件 |
| 打包后隔离 `npm install --omit=dev --ignore-scripts --no-audit --no-fund --package-lock=false` | 只安装插件和 `zod`，没有 `@deepseek-ai` 目录 |
| 宿主服务加载上述生产安装副本 | 通过，两个函数均共享宿主实例，注册 `substep_checkpoint` |
| `git diff --check` | 通过 |

一次性验证脚本和隔离安装保留在：

```text
<temporary-directory>
```

脚本使用 DSH 自带的 Electron Node 模式在独立进程中执行，没有启动桌面界面、读取用户会话或改写实际 profile。宿主版本取自应用 manifest 与实际解析表，而非旧会话记录。REA 对加载器的静态分析达到内存上限，未将其不完整图作为运行结论依据。

## 生效范围

以上证明依赖实例与插件装载正常，不等同于完整的 `rc.5` 真实模型会话验收，也不证明旧依赖已造成具体故障。桌面当前进程未重启，已有模块缓存不会因磁盘声明修改而自动消失；升级后须完整退出并重启 DSH。

## 按用户指定名称修正

用户明确插件名称为 `dsh-simple-answer`。已统一 package 名、入口导出名称、Cordis 的模块引用、系统提示词片段名称及 README。现有远端仓库地址仍为 `https://github.com/bbbbbigbox/dsh-concise-replies.git`，未更改远端；README 克隆命令显式使用 `dsh-simple-answer` 作为本地目录名。

历史会话所用的 `dsh-concise-replies:checkpoints` 状态键、`dsh-concise-replies/checkpoint/v1` 元数据类型及事件来源标识保持不变，确保重放、去重和有限纠正仍识别旧记录。原工作区路径保持为 `<project-root>`。

本机桌面 profile 的迁移：

- `$DSH_HOME/profiles/desktop/package.json` 中的安装依赖名与 bundle 引用改为 `dsh-simple-answer`。
- 同步该目录的 `pnpm-lock.yaml` 与 `node_modules/.pnpm/lock.yaml` 中的链接依赖键。
- 将原符号链接 `node_modules/dsh-concise-replies` 直接重命名为 `node_modules/dsh-simple-answer`，目标仍为原工作区；原路径已复查不存在，新链接可解析。未删除链接目标或其他内容。
- 三份原配置及链接原路径、目标记录保留在 `<temporary-directory>`，可用于恢复。

更名后的 57 项测试通过；独立进程读取实际 desktop profile，确认解析表的链接根为 `dsh-simple-answer`，通过新链接导入的插件导出名称正确、共享宿主 `rc.5` 实例且检查点工具注册成功。更名后的生产包 `dsh-simple-answer-0.2.5.tgz` 也通过隔离安装和宿主加载验证，只安装插件与 `zod`。

实际桌面进程尚未重启；以上验证没有操作正在运行的会话。
