# 发版流程 PR 化（2026-11 起）

> 自 v18.7.2 起，主仓发版从「直接 push main」改为「分支 → PR → merge」。
> 工程价值：`pr-fast.yml` 快门禁（改动文件 ESLint + 关联 vitest + verify 契约）
> 真正介入合流点；单人项目同样走完整评审轨迹，发布历史可追溯。

## 流程

```bash
git checkout -b release/vX.Y.Z       # 分支命名 release/ 前缀
# …改动 + npm run fast…
git push origin release/vX.Y.Z
gh pr create --base main --fill
gh pr merge --merge                   # 生成 merge commit，PR 状态 merged
```

- merge 方式用 **merge commit**（保留分支拓扑）；`--squash` 也可，均满足 PR 统计口径。
- 多人协作的 commit 带上 `Co-authored-by: <名> <GitHub noreply 邮箱>` trailer，
  评审贡献才能被正确归属（Pair Extraordinaire 徽章即按此统计）。

## 门禁分层（不变）

| 时机 | 命令 | 时长 |
|---|---|---|
| PR（pr-fast.yml） | `npm run fast` 等价档 | 3-15 秒 |
| push main / tag（ci.yml） | 全量 tsc + lint + 1671 测试 + build:server + verify | ~4 分钟 |
| tag | 五平台 Release 工作流 | ~20 分钟 |

## 注意

- 重打 tag 先删旧草稿（见 v13.10 发布危机记忆条目）。
- `docs/notice.md` 仍先于 tag 提交——release-notes.mjs 从它抽段。
- 徽章（Pull Shark / Pair Extraordinaire）按 merged PR 计数，直接 push 不计入。
