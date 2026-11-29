# sre-service-catalog-ownership-drift-validator

验证服务目录所有权、依赖和配置漂移。

服务目录中的负责人、SLO 和依赖项会与代码仓库、告警配置逐渐不一致；事故发生时通知可能被发到已离开的团队。本对账器（reconciler）以 **repo ownership 为权威来源**，结合最近变更事件（团队迁移、所有权转移、服务下线），计算每个服务的权威所有权，并输出漂移证据、无主服务、错误通知和按优先级排序的修正顺序。

## 环境

- Node.js >= 24.16.0（开发验证版本：24.16.0）
- 无第三方依赖，仅使用 Node 内置模块与 `node:test`

## 离线清单（重要）

**本工具只读取本地离线 JSON 清单文件，不访问网络、不调用任何 API、不查询线上系统。** 所有输入均由你提前从各系统导出为 JSON 文件后传入。示例见 `examples/` 目录。

| 参数 | 内容 | 关键字段 |
| --- | --- | --- |
| `--catalog` | 服务目录 | `name`、`owner` 或 `owners[]`、`dependencies[]`、`docs[]` |
| `--repos` | repo ownership | `repo`、`service`、`team` |
| `--slos` | SLO 定义 | `service`、`owner`、`target` |
| `--alerts` | 告警路由 | `service`、`team`、`channel` |
| `--changes` | 最近变更事件 | `type`（`team-migration` / `ownership-transfer` / `service-deprecation`）、`fromTeam`、`toTeam`、`service`、`at` |
| `--teams` | 团队目录 | `name`、`status`（`active` / `departed`） |

## 使用

```bash
node src/cli.js \
  --catalog examples/catalog.json \
  --repos examples/repos.json \
  --slos examples/slos.json \
  --alerts examples/alerts.json \
  --changes examples/changes.json \
  --teams examples/teams.json \
  --out report.json
```

省略 `--out` 时报告打印到 stdout。

## 所有权判定规则

1. **repo ownership 是权威来源**（谁实际拥有代码），目录中的 `owner`/`owners` 只是声明。
2. 按时间顺序应用变更事件：`team-migration` 移动整个团队的服务；`ownership-transfer` 只移动指定服务（支持部分迁移）。
3. 解析后团队仍 `departed` → 服务为**无主服务**。
4. 目录声明与权威结果不一致 → 漂移；多人负责时报告 `ownership-conflict` 并列出过期负责人。

## 输出报告

- `authoritativeOwnership`：每个服务的权威所有者及迁移证据链
- `unownedServices`：无主服务及原因（`owner-team-departed` / `no-repo-asset`）
- `misroutedNotifications`：发往已离开团队或错误团队的告警，含应路由目标
- `drift`：所有权冲突、SLO 归属错误、依赖过期/未知、旧文档引用已离开团队
- `missingAssets` / `ghostServices`：缺失的 repo/SLO/告警路由资产，以及有 repo 但不在目录中的服务
- `remediationOrder`：修正顺序，按严重度排序——`P0` 告警路由修复 → `P1` 无主/未注册服务 → `P2` 所有权冲突 → `P3` 依赖与 SLO → `P4` 旧文档

## 测试

```bash
node --test
```

覆盖场景：ownership 冲突（多人负责）、团队迁移、部分迁移（ownership-transfer 只迁移指定服务）、依赖过期（已下线/未知依赖）、无主服务、旧文档、ghost repo、迁移链与循环防护。
