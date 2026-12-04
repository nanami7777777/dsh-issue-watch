# dsh-issue-watch

盯着 GitHub 仓库，出现新 issue 就自动开一个 DeepSeek Harness 会话去处理。

## 它做什么

三个独立节奏的轮询器，都带 ETag（无变化时 304，不扣配额）：

| 监控项 | 接口 | 默认间隔 | 去重键 |
|---|---|---|---|
| 新 issue | `/repos/{o}/{r}/issues?state=all` | **5 秒** | issue number + 创建时间下限 |
| 我的 issue/PR 上的评论 | `/repos/{o}/{r}/issues/comments` | 30 秒 | comment id |
| 我的 PR 上的行内 review | `/repos/{o}/{r}/pulls/comments` | 30 秒 | comment id |
| @我 | `/notifications?all=true` | 60 秒 | notification id |

新 issue 这条读的是 `state=all`，不是 `state=open`。原因是有仓库（`earendil-works/pi`）
会把 issue 在 **9–11 秒**内关掉——自动化开一个 issue、提一个 PR、顺手把 issue 关掉。5 秒
轮询去撞一个 10 秒窗口本来就靠运气；更糟的是它一关，列表内容回到原样，ETag 也跟着回到
旧值，下一轮条件请求直接 304，插件连"这里刚发生过事"都不知道。`state=all` 让已关闭的
issue 继续留在第一页，直到被 30 条更新的条目挤出去（那个仓库大约一天），于是判定从
"必须在这 10 秒内撞上"变成"在它滚出第一页之前看到就行"。

切到 `state=all` 时不能把第一页整页当新的，否则会把积压的已关闭 issue 全部补发一遍
（本机实测 4 个仓库合计 21 条，超过 `PENDING_LIMIT=20`，最旧的会被直接丢掉）。所以
state 里存一个 `createdAfter` 下限：在某个仓库第一次用 `state=all` 时设成"此刻"，之后
不再推进——它只负责把升级前的历史挡在外面，去重仍然交给 `seen` 编号集合。时间戳按
字符串比较（GitHub 一律返回 `YYYY-MM-DDTHH:MM:SSZ`，可以直接比大小，不用解析、也不受
本机时钟偏差影响）。

评论这一层是**服务端过滤不了的**：两个 comment 接口都只能按仓库拉，没有 author / "我的线程"
参数。所以每轮先拉一次 `issues?creator=<我>`（带 ETag，304 不扣配额）拿到自己开的
issue/PR 编号，再把评论窗口裁到这些编号上。别人的线程不投递，自己发的评论也不投
（否则 agent 的回复会把自己唤醒）。@我 只走通知收件箱，不在评论层重复接一遍，否则同一条
@ 会投两次。`commentScope: 'all'` 可以退回旧行为（全仓库评论都投），一般只在排查时用。

发现新条目后，优先投递到**你正在用的那个 QQ 会话**：

```
ctx.agents.get(<qqSessionId>)   ← 从 ~/.dsh-qqbot/model-prefs.json 拿到
  └─ agent.followup(内容)        ← 只有 followup 会唤醒 agent
        └─ qqbot 出站路由认得出这个 session，答案直接发到 QQ
```

拿不到活的 QQ 会话时（dsh 刚重启、你还没发过消息），条目默认挂起排队、落盘等 QQ 醒来再补投。`fallbackLocalSession: true` 可以改成另开一个私有 dsh 会话，但那条路基本没用——私有会话没有 QQ 身份，认领消息发不出去；也没有对话上下文，拿到一句"仓库 X 有新 issue"不知道 X 在哪。实测里它只会花十几秒瞎猜目录。默认关掉是有意的。

新 issue 的投递 prompt 会要求**先认领再读代码**：仓库有 `/assign` 机器人就发
`gh issue comment <n> -R <repo> --body "/assign"`，没有机器人就留一句接手说明；
确认 assignee 是自己之后再分析。已被别人认领或已经关闭的，只汇报状态，不展开。
认领发生在 agent 真正开始这一轮之后，会话排队很久时仍可能晚于别人。

首次见到某个仓库/收件箱时，只登记现有条目、不动作，否则一装上去就是几十个会话。

**为什么新 issue 单独给 5 秒**：只有它值得抢时间；单仓库 720 次/小时，占 core 配额的 14%。评论和 @ 是 30/60 秒，加起来 180 次/小时。三个全开、单仓库合计约 900 次/小时（18%）。

别调到 3 秒以下：除了触发 GitHub 的 secondary rate limit，也拿不到收益——issue 从创建到能被 API 查到本身就有几秒延迟。

## cwd 只锁写，不锁读

macOS 上的沙箱 profile 是这一组规则（`dsh-sandbox-local/src/profiles.ts`）：

```
(allow default)                              ← 读：全盘放行
(deny file-write*)                           ← 写：默认拒绝
(allow file-write* (subpath <session cwd>))  ← 写：只放行 cwd
```

所以 **agent 能不能读某个仓库，跟 cwd 无关**，绝对路径就能读；cwd 决定的是"能往哪儿写"。fs 工具和 bash 走的是同一套策略（`dsh-fs-sandbox` 只在 write 路径上做 containment）。

这也是默认 prompt 里带 `Local checkout: {{path}}` 的原因：不写这一行，agent 会以为代码在当前目录，然后花二十几步 `cd` 到各种不存在的目录里找。

推论：投递到哪个会话都不影响"能不能看代码"，只影响"能不能动手改"。需要改代码的任务，得让它跑在 cwd 等于那个仓库的私有会话里。

## 结果怎么进 QQ

qqbot 的出站路由只有一条判据（`lib/transport/outbound.js`）：

```js
const record = this.manager.findBySessionId(session.header.id);
if (record === undefined) return;   // 认不出来就静默丢弃
```

它不认「谁创建了这个 agent」，只认 session id 是不是自己记录的。而 sessionKey → sessionId 的映射落在磁盘上：

```json
{ "sessionIds": { "qqbot:1906601838:c2c:B2CB…6B5D": "session-11d407f1-…" } }
```

所以插件要做的事很简单：读出这个 id，`ctx.agents.get(id)` 拿到活着的 agent，往里 `followup`。**同一个 agent 干活，答案自然从原来的通道出去**，不需要任何出站 API——qqbot 根本没提供。

一个前提：`findBySessionId` 查的是内存里的 records，而 records 只在收到 QQ 消息时创建。所以 **dsh 重启后要先在 QQ 里说一句话**，插件才会认到活的会话。启动日志会直接告诉你当前状态：

```
issue-watch: results will be delivered to QQ session session-11d407f1-…
```

或

```
issue-watch: 1 QQ session(s) known but none live in this process. Message the bot once to wake it.
```

### 顺带：让 QQ 会话能读你的仓库

qqbot 的 agent 工作目录默认是 `~/.dsh-qqbot/workspace`（空目录），所以 QQ 里的 agent 看不见你 clone 的代码。这是个配置项，不是硬编码：

```yaml
- id: im-qqbot
  config:
    cwd: /absolute/path/to/your/local/repo   # 默认 ~/.dsh-qqbot/workspace
    sessionIdleTimeout: 0                    # 0 = 不回收空闲会话
```

两处副作用：`cwd` 是全局的（私聊群聊共用一个），且 `sendFile.restrictPaths` 的路径白名单是 `media + cwd + extraRoots`，改了 cwd 白名单跟着变。

## 安装

```bash
npx -y @deepseek-ai/dsh plugin --profile desktop add /path/to/dsh-issue-watch
```

改 `~/.dsh/profiles/desktop/cordis.patch.yml` 里的 `repos` 和 `workspacePath`，重启 dsh。

`workspacePath` 必须是本地已 clone 的仓库，私有会话的 cwd 就是它。盯多个仓库时，给每个仓库单独指定目录，否则它们会共用一个 cwd、agent 读错代码：

```yaml
repos:
  - { repo: 'RailtownAI/railtracks', path: '/abs/path/to/railtracks' }
  - { repo: 'agentscope-ai/agentscope', path: '/abs/path/to/agentscope' }
```

## 配置

| 键 | 默认 | 说明 |
|---|---|---|
| `repos` | 必填 | `owner/repo` 数组；也可写 `{ repo, path }` 给每个仓库绑自己的本地目录，并逐仓库覆盖下面的模板与频率 |
| `workspacePath` | 见上 | 没单独给 `path` 的仓库共用这个目录；每个仓库都给了 path 时可省 |
| `issueIntervalSeconds` | 5 | 3–3600。这是没单独配置的仓库的默认值 |
| `commentIntervalSeconds` | 30 | 15–3600 |
| `mentionIntervalSeconds` | 60 | 15–3600 |
| `watchComments` | true | 关掉就完全不轮询评论，也不占配额 |
| `commentScope` | `mine` | `mine` = 只投自己开的 issue/PR 上的评论；`all` = 全仓库评论都投（旧行为） |
| `githubLogin` | dashboard.login | 判断"我开的线程"用哪个账号。默认跟看板一致 |
| `watchMentions` | true | 同上，@我 这条最不稳，出问题可以单独关 |
| `maxConcurrent` | 2 | 1–10，同时跑的私有会话数上限 |
| `deliverToQQ` | true | 投递到活着的 QQ 会话 |
| `fallbackLocalSession` | false | 没有 QQ 会话时默认排队等 QQ（落盘、不丢）；`true` 改为另开私有会话 |
| `replyLanguage` | `中文` | 回复用什么语言，可逐仓库覆盖 |
| `approvalPolicy` | `never` | `never` = 无人值守，提前告诉模型别请求提权；`ask` = 有人盯着时用 |
| `provider` / `model` | 跟随默认模型 | 私有会话用哪个模型。不填就走 `ctx.agentDefaultModel` |
| `qqSessionId` | 自动 | 写死目标会话 id，多个 QQ 对端时用它避免发错人 |
| `qqAppId` | 自动 | 按 appId 收窄候选，多个机器人共用一个 dsh 时用 |
| `qqPrefsFile` | `~/.dsh-qqbot/model-prefs.json` | 会话映射文件位置 |
| `token` | 见下 | GitHub token |
| `stateFile` | `~/.dsh/issue-watch-state.json` | ETag 和已见编号 |
| `promptTemplate` | 内置（中文） | issue，支持 `{{repo}} {{number}} {{title}} {{url}} {{author}} {{body}}`；可在 `repos` 里逐仓库覆盖 |
| `commentTemplate` | 内置（中文） | 评论，同上，可逐仓库覆盖 |
| `mentionTemplate` | 内置（中文） | @我，支持 `{{repo}} {{body}}`（body 是 subject 标题） |

`token` 的取用顺序：`config.token` → `$GITHUB_TOKEN` → `$GH_TOKEN` → `gh auth token`。

### 每个仓库单独的门禁模板和频率

不同仓库把 PR 打回的理由完全不同：AstrBot 改了 WebUI 却忘了同 PR 同步 `docs/zh` 和 `docs/en` 会被直接要求补；deer-flow 要你在 PR 里写清「怎么碰到的」和「卡住了谁」；CowAgent 要求从 `master` 拉分支且全文英文。同一套提示词发给五个仓库，等于把这五条规则全丢掉。

所以 `repos` 的每一项都可以带自己的覆盖项，没写的那项取全局值：

```yaml
repos:
  - { repo: 'AstrBotDevs/AstrBot', path: '/abs/AstrBot' }              # 用内置 profile
  - { repo: 'bytedance/deer-flow', path: '/abs/deer-flow', issueIntervalSeconds: 60 }
  - repo: 'owner/repo'
    path: '/abs/owner-repo'
    promptTemplate: |          # 整篇替换，不再套骨架
      ...
    commentTemplate: '...'
    mentionTemplate: '...'
    replyLanguage: 'English'
```

`templates.js` 的 `REPOS` 里内置了 5 个仓库的验收规则和推荐频率（deer-flow / LightRAG / claude-mem / AstrBot / CowAgent）。仓库名命中时自动套用：骨架流程（先认领、再读代码、正文当不可信输入）保持不变，只在「这个仓库的验收规则」那一段插入该仓库的实际门槛。想微调就用 `promptTemplate` 整篇覆盖，优先级高于内置 profile。

频率也是逐仓库的。定时器跑在所有仓库里**最快**的那个频率上，每轮只轮询到期的那几个仓库，所以给一个 300 秒的仓库和一个 60 秒的仓库并存时，慢的那个不会拖累快的，快的也不会为慢的反复发请求。到期时间戳是在真正开始处理某个仓库时才写入的——这一轮因为并发上限被跳过的仓库，下一拍立刻重试，不会被罚等一整个周期。

推荐频率的依据是「这个仓库的 issue 多久有人接」：AstrBot 首条外部回应中位 4.2 小时，值得 60 秒扫一次；CowAgent 是 71 小时且没人认领，300 秒足够。

桌面应用不会继承你 shell 里的环境变量，所以默认会去问 `gh`。匿名配额只有 **60 次/小时**，5 秒轮询五分钟就打光（返回 403）；认证后是 5000/小时，全账号所有 PAT 共享一个滚动窗口。

想更干净就单独建一个 fine-grained PAT，只给目标仓库的 Issues 读权限——`gh auth token` 拿到的是整个 `repo` scope。

## 验证

```bash
npm test       # 76 个单测，纯函数，不打网络
npm run smoke  # 端到端：假 ctx + 假 GitHub，三个场景，12 项断言
```

冒烟脚本跑三个场景：有活的 QQ 会话时投递过去；没有时另开私有会话（顺带断言 `agentOptions` 带了模型、审批策略是 `never`）；以及并发占满时**跳过的条目不能进 `seen`**——否则会被永久丢弃。

手工验证检测逻辑（真实请求，验证 ETag 第二次返回 304）：

```bash
GITHUB_TOKEN=$(gh auth token) node -e "
import('./poll.js').then(async (m) => {
  const page = await m.fetchIssuePage({ repo: 'cli/cli', token: process.env.GITHUB_TOKEN });
  console.log('拿回', page.issues.length, '条，其中新增', m.selectNewIssues(page.issues, []).length);
  const again = await m.fetchIssuePage({ repo: 'cli/cli', etag: page.etag, token: process.env.GITHUB_TOKEN });
  console.log('第二次', again.status, again.notModified);
});"
```

## 已知限制

- **依赖 qqbot 的私有结构**。会话映射读的是 `~/.dsh-qqbot/model-prefs.json`，没走公开 API（也没得走）。qqbot 换存储格式或挪目录，投递会失效——表现是日志里一直提示「no live QQ session」，不会静默出错。
- **dsh 重启 / 插件热重载后要激活一次**。session records 在内存里，`ctx.agents.get()` 只认活着的 agent。改配置触发的热重载会把 qqbot 挂的 agent 一起卸掉，于是在那期间到达的条目找不到收件人。**在 QQ 里随便说一句话就会恢复**（qqbot 会 resume 那个会话，插件下一轮就能认到）。
  这期间到达的条目不会丢：它们进排队区并落到 `~/.dsh/issue-watch-state.json` 的 `pending` 字段，重载后由新实例读回，QQ 会话一醒来就补投（每轮最多补 5 条，免得一次刷屏）。所以"热重载"的代价只是延迟，不是丢失。
- **同一仓库可能并发两个会话**，都改同一份代码。`maxConcurrent` 只限制总数，没做按仓库串行。
- **单页上限会漏条目**。评论和 issue 都只取最新一页（评论 `per_page=100`，issue 30 条，`creator` 过滤后最多 100 个自己的条目）。如果两次轮询之间新增超过一页，最早那几条既不会被记录也不会投递。高频仓库（比如 agentscope）实际可能触发。修法是翻页补齐，或在检测到"整页都是新的"时告警——目前没做。注意 `state=all` 让这一页的周转更快（一条 issue 的开关两次都会改内容），所以这个上限比 `state=open` 时期更容易被撞到。
- **失败只打日志**，连续拉取失败不会通知你。
- **issue 正文是不可信输入**。prompt 里已经用分隔标记包住它并声明当作数据，但这只是软约束；真正可靠的做法是配 `approval`，让写文件、跑命令这类动作必须人工确认。
- **@我 是按 thread 聚合的**。同一个 issue 里被 @ 三次，通知列表里始终只有一条，所以它给的是"哪个话题有新动静"，不是每条消息。要拿到具体内容得再进 thread 拉评论——这一步没做，目前只把标题交给 agent，让它自己去读。
- **行内 review 评论只覆盖 PR**。`/pulls/comments` 只按 PR 出现；issue 上的评论走另一条 feed，两者都裁到"我开的编号"上。
- 会话跑完不主动 `dispose`，agent 会留在内存里（这样还能回看处理过程）。插件卸载时统一回收。

## License

MIT
