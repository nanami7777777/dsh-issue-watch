# dsh-issue-watch

盯着 GitHub 仓库，出现新 issue 就自动开一个 DeepSeek Harness 会话去处理。

## 它做什么

三个独立节奏的轮询器，都带 ETag（无变化时 304，不扣配额）：

| 监控项 | 接口 | 默认间隔 | 去重键 |
|---|---|---|---|
| 新 issue | `/repos/{o}/{r}/issues` | **5 秒** | issue number |
| 新评论 | `/repos/{o}/{r}/issues/comments` | 30 秒 | comment id |
| @我 | `/notifications?all=true` | 60 秒 | notification id |

发现新条目后：

```
ctx.agents.create({ sessionId, meta: { cwd } })
  └─ agent.followup(内容)   ← 只有 followup 会唤醒 agent
```

首次见到某个仓库/收件箱时，只登记现有条目、不动作，否则一装上去就是几十个会话。

**为什么新 issue 单独给 5 秒**：只有它值得抢时间；单仓库 720 次/小时，占 core 配额的 14%。评论和 @ 是 30/60 秒，加起来 180 次/小时。三个全开、单仓库合计约 900 次/小时（18%）。

别调到 3 秒以下：除了触发 GitHub 的 secondary rate limit，也拿不到收益——issue 从创建到能被 API 查到本身就有几秒延迟。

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
| `issueIntervalSeconds` | 5 | 3–3600 |
| `commentIntervalSeconds` | 30 | 15–3600 |
| `mentionIntervalSeconds` | 60 | 15–3600 |
| `watchComments` | true | 关掉就完全不轮询评论，也不占配额 |
| `watchMentions` | true | 同上，@我 这条最不稳，出问题可以单独关 |
| `maxConcurrent` | 2 | 1–10，同时跑的会话数上限 |
| `token` | `$GITHUB_TOKEN` | **强烈建议配**，见下 |
| `stateFile` | `~/.dsh/issue-watch-state.json` | ETag 和已见编号 |
| `promptTemplate` | 内置 | issue，支持 `{{repo}} {{number}} {{title}} {{url}} {{author}} {{body}}` |
| `commentTemplate` | 内置 | 评论，同上 |
| `mentionTemplate` | 内置 | @我，支持 `{{repo}} {{body}}`（body 是 subject 标题） |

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
- **@我 是按 thread 聚合的**。同一个 issue 里被 @ 三次，通知列表里始终只有一条，所以它给的是"哪个话题有新动静"，不是每条消息。要拿到具体内容得再进 thread 拉评论——这一步没做，目前只把标题交给 agent，让它自己去读。
- **PR 的行内 review comment 不覆盖**。`issues/comments` 只包含 issue 评论和 PR 的对话区评论；代码行上的评论在 `/pulls/comments`，是另一个接口，没接。
- 会话跑完不主动 `dispose`，agent 会留在内存里（这样还能回看处理过程）。插件卸载时统一回收。

## License

MIT
