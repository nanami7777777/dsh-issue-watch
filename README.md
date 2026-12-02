# dsh-issue-watch

盯着 GitHub 仓库，出现新 issue 就自动开一个 DeepSeek Harness 会话去处理。

## 它做什么

```
每 60 秒（带 ETag，无变化时 304 不扣配额）
  └─ GET /repos/{owner}/{repo}/issues?state=open&sort=created&direction=desc
       ├─ 过滤掉 PR（issues 接口会把 PR 混进来）
       ├─ 按编号去重（状态存在 ~/.dsh/issue-watch-state.json）
       └─ ctx.agents.create({ sessionId, meta: { cwd } })
            └─ agent.followup(issue 正文)   ← 只有 followup 会唤醒 agent
```

首次见到某个仓库时，只登记现有 issue、不动作，否则一装上去就是几十个会话。

## 现在的状态：一半

| 环节 | 状态 |
|---|---|
| 检测新 issue | 完成，11 个单测覆盖 |
| 自动开会话处理 | 完成 |
| **把结果推回 QQ** | **未接** |

没接的原因不是漏了：`@tencent-connect/dsh-qqbot@0.5.5` 的 `lib/index.d.ts` 只导出了 `name` / `inject` / `Config` / `apply`，**没有在 Cordis Context 上声明任何服务**。它只负责「QQ 消息 → agent」，没有对外开放「agent → QQ」的出站接口，别的插件调不到。

三条后续路径，按可行性排：

1. **等官方露出站 API**（比如 `ctx.im.send(conversationId, text)`），这是正路，可以提 issue。
2. **给新会话挂 qqbot 的 agent preset**，让 agent 自己带着 QQ 工具去发 —— 前提是工具能拿到目标 openid，需要实测。
3. **读 profile 里的机器人凭据直连 QQ API** —— 能跑，但脆，凭据结构或 API 版本一变就断。

目前的产出落在 dsh 的会话列表里，能直接点开看。

## 安装

```bash
npx -y @deepseek-ai/dsh plugin --profile desktop add /path/to/dsh-issue-watch
```

改 `~/.dsh/profiles/desktop/cordis.patch.yml` 里的 `repos` 和 `workspacePath`，重启 dsh。

`workspacePath` 必须是本地已 clone 的仓库，新会话的 cwd 就是它 —— agent 需要在那里读代码。

## 配置

| 键 | 默认 | 说明 |
|---|---|---|
| `repos` | 必填 | `owner/repo` 数组 |
| `workspacePath` | 必填 | 本地仓库绝对路径 |
| `intervalSeconds` | 60 | 15–3600 |
| `maxConcurrent` | 2 | 1–10，同时跑的会话数上限 |
| `token` | `$GITHUB_TOKEN` | **强烈建议配**，见下 |
| `stateFile` | `~/.dsh/issue-watch-state.json` | ETag 和已见编号 |
| `promptTemplate` | 内置 | 支持 `{{repo}} {{number}} {{title}} {{url}} {{author}} {{body}}` |

`token` 不配就走匿名配额，**60 次/小时**，和 60 秒轮询正好打平，实测很容易直接归零（返回 403）。认证后是 5000/小时。

建议单独建一个 fine-grained PAT，只给目标仓库的 Issues 读权限。别直接复用 `gh auth token` 拿到的那个 —— 它的 scope 通常是整个 `repo`。

## 验证

```bash
npm test
```

只测纯函数（过滤、去重、条件请求、配置校验），不打网络。

手工验证检测逻辑：

```bash
GITHUB_TOKEN=xxx node -e "
import('./poll.js').then(async (m) => {
  const page = await m.fetchIssuePage({ repo: 'cli/cli', token: process.env.GITHUB_TOKEN });
  console.log('拿回', page.issues.length, '条，其中新增', m.selectNewIssues(page.issues, []).length);
});"
```

## 已知限制

- **同一仓库可能并发两个会话**，都改同一份代码。`maxConcurrent` 只限制总数，没做按仓库串行。
- **失败只打日志**，连续拉取失败不会通知你。
- **issue 正文是不可信输入**。prompt 里已经用分隔标记包住它并声明当作数据，但这只是软约束；真正可靠的做法是配 `approval`，让写文件、跑命令这类动作必须人工确认。
- 会话跑完不主动 `dispose`，agent 会留在内存里（这样还能回看处理过程）。插件卸载时统一回收。

## License

MIT
