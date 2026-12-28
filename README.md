# Git Review Notes / Git 协作批注 (for Orca)

Review Markdown in Orca with inline comments and threaded replies. Commit the thread files to share a discussion without editing the original document.

这款 Orca 插件支持在 Markdown 文档中划选文字、添加批注和多级回复。每个批注线程保存为一份 JSON 文件，团队成员可以通过 Git 分支和 PR 共享讨论。

![示例文档中的划词高亮、右侧批注卡片和多级回复](assets/reader-light.png)

[View the dark theme in English](assets/reader-dark.png)

## 安装 / Install

需要 Orca **1.4.248 或更高版本**和本地 Git 工作区。在 Orca「设置 → 插件」的社区目录搜索 **Git Review Notes**，核对发布者为 `yanhaizhe`。也可以用 Orca CLI 安装指定版本。

```sh
orca plugin install yanhaizhe/orca-git-review-notes@v0.1.0
```

插件使用 `trusted-worker`，在本机运行具有完整访问权限的 Node.js 进程，用于读取 Git 信息和读写批注文件。首次安装时请核对来源和权限。若 CLI 返回 `approval_required`，确认信任后再执行它给出的带 `--approve` 的命令。

Open a local Git workspace in Orca 1.4.248 or later. Install **Git Review Notes** by `yanhaizhe` from the community catalog or run the command above. Review the full-access worker prompt before approving. Open a Markdown file with **Git Review Reader**, select text and add a comment. Check the author email and quoted text in `.orca-reviews/threads/` before committing. The plugin never commits or pushes for you.

## 使用方式

1. 在 Orca 中打开本地 Git 工作区，选择一个 `.md` 或 `.markdown` 文件，使用「Git 协作批注阅读器」打开。插件以 `priority: "option"` 注册，默认编辑器保持不变。
2. 划选正文并点击「添加批注」。阅读器记录选区文字、前后文、源码行号和渲染后的起始列。跨行段落、列表和重复文字都可定位。原文移动后，阅读器按上下文和原位置重新查找。
3. 在阅读器或右侧「Git 协作批注」面板中回复、解决或重新打开线程。面板可按状态、文件、作者和关键字筛选，状态栏显示待处理数。界面支持简体中文及英文。
4. 将批注目录加入 Git 提交，再通过推送或 PR 分享。插件不会自动提交或推送，也不会修改 Markdown 正文。

## 在阅读器中查看批注

- 待处理的原文用浅金色标出，已解决的原文用绿色和点状下划线标出。点击高亮可找到批注，点击卡片的引用可回到段落。原文无法定位时，卡片会显示「原文已变动」。
- 批注按文档顺序排在右侧。多条批注挨得近时，后面的卡片会向下顺延。窄窗口下，批注改在正文下方独立滚动。
- 点击右上角的批注数量可收起或展开卡片。旁边的筛选按钮可打开搜索框、切换状态、选择作者或隐藏已解决的批注。
- 卡片顶部的按钮可回复、解决或重新打开、编辑、删除批注。点击状态和行号可查看状态记录，点击回复数可折叠讨论。
- 键盘聚焦高亮后，按 Enter 或空格可转到对应卡片。编辑或回复时按 ⌘+Enter（Windows 和 Linux 使用 Ctrl+Enter）提交，按 Esc 取消。

## 协作和数据保护

- **工作区**　每次写入都会核对发起操作的工作区 ID。当前焦点是远程工作区、没有焦点或无法确认本地路径时，会拒绝写入。切换工作区或存储目录时会清空当前表单，防止把草稿发到另一处。普通刷新和同一工作区的终端变化保留草稿。草稿只保存在当前界面的内存里。
- **存储**　每个线程写入一个两空格缩进的 JSON 文件。默认路径为 `.orca-reviews/threads/<threadId>.json`。可通过 `storageDir` 改为仓库内的其他相对目录。例如设置为 `docs/reviews` 时，扫描文档只排除该存储子树，`docs` 下的其他文档仍可批注。更改设置不会自动移动已有文件。
- **并发**　同一工作区目录中的插件进程按线程加锁，在锁内读取最新版本、应用修改，再用临时文件原子替换。锁等待超时或检测到外部文件变化时，请刷新后重试。Git 和其他程序不受此锁约束。不同分支修改了同一个线程文件时，仍可能需要手动解决 Git 冲突。
- **更新与异常**　插件监听批注目录和上级目录，包括首次拉取、删除及重建。面板和阅读器会列出无法读取、JSON 损坏、结构错误或版本不支持的文件。先修复文件或解决合并冲突，再点击刷新。其余有效线程仍可使用。
- **作者与引用**　自动读取仓库的 `git config user.name`、`user.email` 和当前 HEAD。可用 `authorName`、`authorEmail` 覆盖作者信息。作者邮箱、选中文字和前后文会随批注文件提交，请在分享前检查内容。
- **状态与删除**　线程状态只有 `open` 和 `resolved`。重新打开会把状态改回 `open`，并在 `statusHistory` 中记录 `reopened`。删除线程或回复都需二次确认。确认期间若线程有更新，需要查看最新内容并重新确认。删除线程会移除整个文件，包含全部回复。

## 数据格式（`.orca-reviews/threads/<threadId>.json`）

```json
{
  "schemaVersion": 1,
  "id": "thr_20261228_8f3a1c2d",
  "filePath": "docs/architecture.md",
  "status": "open",
  "createdAt": "2026-12-28T08:40:00.000Z",
  "updatedAt": "2026-12-28T09:12:00.000Z",
  "author": { "name": "yanhaizhe", "email": "yanhaizhe@example.com" },
  "anchor": {
    "exact": "单线程单文件存储",
    "prefix": "采用仓库内隐藏目录",
    "suffix": "天然免合并冲突",
    "startLine": 18,
    "startColumn": 11,
    "endLine": 18,
    "baseCommit": "a1b2c3d"
  },
  "body": "这里建议补充多人同时回复时的合并规则。",
  "replies": [
    {
      "id": "rep_20261228_1a2b3c4d",
      "parentId": null,
      "author": { "name": "alice", "email": "alice@example.com" },
      "body": "写回前按 reply.id 合并即可避免覆盖。",
      "createdAt": "2026-12-28T09:05:00.000Z"
    },
    {
      "id": "rep_20261228_5e6f7a8b",
      "parentId": "rep_20261228_1a2b3c4d",
      "author": { "name": "yanhaizhe", "email": "yanhaizhe@example.com" },
      "body": "同意，支持对任意回复继续追问。",
      "createdAt": "2026-12-28T09:12:00.000Z"
    }
  ],
  "statusHistory": [
    {
      "id": "evt_20261228_9c8d7e6f",
      "action": "opened",
      "by": { "name": "yanhaizhe", "email": "yanhaizhe@example.com" },
      "at": "2026-12-28T08:40:00.000Z"
    }
  ]
}
```

同一线程内通过 `reply.id` 和 `statusHistory[].id` 去重。`parentId` 为 `null` 表示直接回复主批注，否则指向上一层回复。以下字段在版本 1 中可选，旧记录无需迁移。

- `anchor.startColumn` 从 1 开始，按渲染文本的 UTF-16 位置计算，辅助区分同一行的重复文字。
- `bodyUpdatedAt` 单独记录主批注的编辑时间，避免后续回复把正文恢复为旧版本。
- `deletedReplyIds` 记录被移除的叶子回复 ID，合并旧快照时继续排除。存在子回复的评论会清空正文并保留 `deleted: true` 占位，维持回复层级。

## 开发与校验

```bash
# 生成官方类型定义
orca plugin types .

# 校验 manifest 与权限声明
orca plugin validate . --json

# 静态检查自定义编辑器并渲染校验右侧面板场景
orca plugin check . --json

# 运行单元测试（存储合并、锚点重定位、Worker RPC、面板交互）
orca plugin test . --json

# TypeScript 类型检查
npx -p typescript tsc --noEmit -p .

# 可选的阅读器 DOM 回归测试，使用 Node.js 24 与无头 Chrome
# macOS 默认使用 /Applications 下的 Google Chrome，其他路径可通过 CHROME_BIN 指定
node tests/editor.browser.mjs

# 在本地 Orca 中开发加载体验
orca plugin dev watch .
```
