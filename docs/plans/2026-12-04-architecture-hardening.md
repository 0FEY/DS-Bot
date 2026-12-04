# 架构与代码结构渐进加固

- 日期：2026-12-04
- 相关：#3140

## 为什么

DS Bot 的核心产品能力（单 Bot 连续对话自动换段、多 Bot 群聊协作、内置浏览器与本机导入、Local Agents、IM / Mobile、独立桌面端）经过高频迭代后，宿主与桌面端出现几处会持续放大回归风险与维护成本的结构债务：

1. **`rt` 无归属清单与静态契约**：`ds-bot/index.js` 将 80 个宿主模块线性挂载到同一个裸对象 `rt`（约 869 个成员、77 个文件构成单个 `rt.*` 强连通分量），大量调用使用 `rt.x?.()`，改名或删提供方后会静默变空操作（实测发现 `rt.noteApproval`、`rt.hasPendingSilent`、`rt.injectSilent` 与 `rt.privacy?.isPrivacyScopedWork` 四处悬空调用）。
2. **中央路由与工具膨胀**：`channel.js` 聚合 212 个 `case` 分支，但手机/浏览器安全分类表仍依赖静态正则扫描；`tools.js` 仍内联 22 个属于其他业务域的工具。
3. **drop-in UI 插件缺少统一门禁**：桌面端 `app/engine/ui-plugins.js` 的 `<DSH_HOME>/ui-plugins/` drop-in 目录加载路径尚未接入宿主统一的 `consent`、内容哈希校验与 `kill-list` 门禁。
4. **缺少统一持久化清单**：`DSH_HOME/bot/` 下 30 余种盘面产物各自维护写入纪律、隐私保护名单与数据迁移规则，新功能漏登即产生隐私或并发缺口。
5. **局部结构债**：`privacy.js` 四个 `guard*` 参数提取重复约 1,300 行；`secrets.json` 替换、`ledger` 追加与 `memory` 落盘缺少提交时写租约断言；`store.js` 存在 31 处向上调用高层模块的反向耦合；`parts.js`、`groups.js`、`dsh-adapter.js` 与 `engine-settings.js` 将高内聚叶子与共享核心状态混在单文件内。

本方案采用**不停更、按杠杆与冲突面排序的 9 步渐进加固**，全程不削减任何既有核心产品能力。

## 已定的行为

### 1. `rt` 成员契约与归属守卫（Step 1）
- `ds-bot/scripts/rt-contract.mjs` 用真实 JS AST（`acorn`）扫描 `ds-bot/index.js` 与 `ds-bot/src/host/**/*.js`，提取全部 `rt.*` 提供方与消费方。
- `ds-bot/test/rt-contract.test.js` 纳入 `npm test` 与 CI `Test result`，强制守住三条红线：
  1. **零悬空调用**：所有 `rt.<prop>` 读取必须对应宿主提供方，或在 `ds-bot/test/rt-contract-baseline.json` 的 `externalHooks` 中显式登记（宿主注入/测试钩子）。
  2. **零新增覆写**：多文件写入同一 `rt.<prop>` 的列表由 `overwrites` 基线只减不增地锁定（当前 9 项），消除后须 `--write` 收紧基线。
  3. **类型声明可生成**：`node scripts/rt-contract.mjs --write-types` 生成 `ds-bot/src/host/rt-types.d.ts`（含每个成员的 `@owner` 归属），供编辑器与后续增量 `checkJs` 使用。
- 清理已发现的悬空调用：`approvals.js` 移除死调用 `rt.noteApproval`；`session-pool.js` 移除死调用 `rt.hasPendingSilent`；`parts.js` 简化死分支 `rt.injectSilent`；`privacy.js` 导出 `isPrivacyScopedWork` 供 `groups.js` 正确调用。

### 2. 路由增量注册表与安全分类表保真（Step 2）
- `channel.js` 提供路由注册表，新接口强制在各自业务模块注册。
- 手机/浏览器允许调用的安全分类表保持集中不打散，对应单测改为运行时枚举注册表而非正则扫 `case`。
- 既有 `case` 随改随迁，CI 锁定 `channel.js` 内联 `case` 总数只减不增。

### 3. drop-in UI 插件接入统一门禁（Step 3）
- 桌面端 `<DSH_HOME>/ui-plugins/` 的 drop-in ESM UI 插件必须经过 `kill-list`、目录内容哈希与用户显式 `consent` 门禁才允许挂载执行（纯数据主题插件已走离线 CSSOM 清洗，保持豁免）。
- 目录内容发生漂移时重新进入 `consent-required`，不再静默执行。

### 4. 统一持久化清单（Step 4）
- 建立 `DSH_HOME/bot/` 盘面产物清单，统一登记属主、写入纪律、是否对 Bot 隐藏以及是否随数据搬迁。
- `privacy.js` 的宿主数据保护名单改为从持久化清单生成，消除手抄漏登。

### 5. `privacy.js` 结构瘦身与冻结词法模拟（Step 5）
- 将四个重复的 `guard*` 参数提取逻辑合并为统一路径提取器 + 清单保护集。
- 冻结应用层 shell 词法/变量展开模拟器，停止针对它的多轮对抗式补洞；真正的按会话 OS 读隔离按 [DSH 让步总账](2026-10-13-dsh-concessions.md) C14 向上游 DSH 提需求。

### 6. 精准补齐提交时写租约断言（Step 6）
- 写租约保留在 `store.js`（不反向抽进 `home-lock.js`）。
- 在 `secrets.json` 替换、`ledger` 追加与 `memory` 落盘的提交点补齐 `assertTeamWriteLease` 断言。

### 7. 中间件顺序快照与 `store.js` 上行解耦（Step 7）
- 为约 7 个核心中间件事件建立显式顺序表与快照测试，锁住拦截与改写顺序契约。
- 将 `store.js` 对高层模块的 31 处上行 `rt.*` 调用改为显式事件订阅。

### 8. 按真实内聚度逐簇抽取叶子模块（Step 8）
- 每次只搬一簇高内聚叶子，原文件保留剩余核心状态，避免跨文件互传大量闭包参数：
  - `parts.js`：预算/压缩/检查点段、历史视图段；
  - `groups.js`：群记录存储段、步骤转发段；
  - `tools.js`：将剩余 22 个内联工具迁回各自业务属主；
  - `app/ui/src/engine-settings.js`：按 7 个页面组件与共享表单件拆目录。

### 9. `dsh-adapter.js` 认领状态独立与内存态寿命声明（Step 9）
- 先将 `activeClaims` / `activeWorkClaims` 独立成认领状态模块，再拆 673 行的 `notifyTurnLifecycle`。
- 为 `groups.js` 与 `dsh-adapter.js` 接入会话释放清理，并为热重载声明各内存状态的寿命类别（可丢 / 可重建 / 必须持久化）。

## 不做什么

- **不在 DS Bot 侧用 `ctx.sandbox` 强塞 OS 读拒绝**：`danger-full-access`、Local Agents、Landlock 与 Windows ACL 均覆盖不到，且 macOS Seatbelt 在祖先目录可写时存在 `mv` 绕过并会破坏 `grep`/`find`/用户终端面板，避免制造假安全。
- **不把同渲染进程 `window.__claimDsBotApp()` 当作安全边界**：同源 ESM 插件共享模块缓存、原型链与 `/api/bot` 会话 Cookie；真正不可信 UI 插件隔离后续单开 `sandboxed-ui` 跨源 `iframe` 专项（对齐 `ds-bot/src/host/plugins/tiers.js`）。
- **不在架构重构中改变 `secrets.json` 默认加密策略**：维持 [密钥的静态加密](2026-11-12-encrypted-secrets.md) 已拍板的可选加密行为。
- **不另起炉灶替代既有前端共享载体**：继续对齐 [统一界面载体](2026-11-28-unified-ui-carriers.md)（`ds-bot/src/client/ui/` 与既有只减不增守卫）。

## 已知限制

- 静态 `rt` 契约守卫检查成员存在性与单提供方约束，方法参数与返回值类型校验将随后续模块边界收口逐步补齐。
- 插件热重载会重置内存态，步骤 9 完成前仍由 `adoptLiveWork` 与各模块局部清理兜底。

## 变更

- 2026-12-04：初版定稿（经异构模型独立源码审查修订），落地 Step 1 `rt` 契约守卫并清理 4 处悬空调用（#3140）。
