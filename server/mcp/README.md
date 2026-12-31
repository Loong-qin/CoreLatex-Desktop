# CoreLatex MCP

本目录随桌面版一起分发 [CoreLatex-MCP](https://github.com/Loong-qin/CoreLatex-MCP) 0.7.0 的运行文件和许可证。独立安装器和[自动安装最新版提示词](https://github.com/Loong-qin/CoreLatex-MCP#让智能体自动安装最新版)由插件仓库维护。外部智能体可直接使用 MCP，使用说明随握手和任务上下文返回。

在支持指令的外部客户端中输入 `/corelatex 试编译当前论文，检查第一页`。Codex、Cursor 和 Claude Code 的用户技能由插件安装器生成，已有连接可用 `-CommandOnly` 补装。入口和备选调用方式见 [Windows 使用说明](../../desktop/Windows.md#用-corelatex-发起任务)。

`initialize` 和 `server/discover` 声明提示能力。`prompts/list` 提供 `corelatex`，`prompts/get` 接受可选的 `task`、`projectName` 或 `projectId`。生成技能和返回提示共用 `corelatexPromptText`。读取提示不访问项目，直接管理项目不需要先调用 `connect_task`。没有明确任务时先询问用户。

新版 [MCP 服务发现](https://modelcontextprotocol.io/specification/2026-07-28/server/discover)和[列表响应](https://modelcontextprotocol.io/specification/2026-07-28/schema)统一返回 `ttlMs` 和 `cacheScope`。安装器在独立连接中分别验证新旧协议、工具清单和提示，避免客户端能发现指令却无法加载工具。

`tools/list` 提供 49 个工具，包含桌面智能体的文件、工作区、编译、环境、联网、记忆、技能和协作工具，以及原有任务管理与 `edit_draft`。`connect_task` 的 `intent` 仍为 `read` 或 `repair`。默认授权保持原范围，管理项目与「完整工具」独立授权。以 `permissions.tools` 和桌面设置为准。工作区操作、记忆和安装会直接生效。

项目文件的修改先进入待审稿。作者可点顶栏「编译」或按 Ctrl+S 预览，在「合并更改」中点「审查」，直接在源码中逐处保留或撤销。预览不会批准修改。附件和删除按文件确认。详见[选区、附件与审阅](../../desktop/Windows.md#选区附件与审阅)。

从桌面版 1.8.0 起，CoreAgent 和 MCP 共用项目待审稿。内置会话或同一授权下的 MCP 任务可以接续已送审的修改。`connect_task` 返回的 `continuedFiles` 列出接续文件。读取和试编译使用最新待审稿，`finish_task` 只更新本轮改动的文件。放弃本轮不会撤销上一轮提案。

桌面版 1.8.1 支持在任务进行中接续新的待审稿和审批结果。稿件变化后，重新读取受影响的范围并编译最新稿件。若本轮改动与新待审稿重叠，`get_task_context` 和 `read_file` 的 `reviewConflict.paths` 会列出冲突文件。当前任务的暂存内容仍可读取。先取回需要的内容，再决定是否用 `discard_task` 放弃暂存并重新连接。断开连接会清除未提交的 MCP 草稿。

「完整工具」支持 `get_editor_context` 按需读取活动项目的源码选区、光标、可见行、未保存上下文和 PDF 页码。`edit_selection` 仅在修复任务中对已核对的单个已保存选区暂存修改。`list_files` 可分页查看项目或工作区目录，`inspect_file` 可核对正式稿和任务草稿的文件摘要。

使用「修复 + 完整工具」时，`import_asset` 可导入本机 PDF、PNG、JPEG、GIF 和 WebP 插图。插件先确认项目权限，再校验指定文件与客户端提供的 SHA-256，最后在已认证的任务连接中分块传输。桌面端只接收项目相对路径和附件内容，不接收本机源路径。完整校验前不修改草稿。沿用每个附件 20 MiB、每次提案最多 20 个文件和原件与新件各 40 MiB 的附件限制。详情见[插图导入示例](https://github.com/Loong-qin/CoreLatex-MCP#让智能体替换论文插图)。

用户可在「MCP 插件」中开启自动跟随，或为单项目生成独立配置。自动安装的客户端按需读取当前 Windows 用户的跟随凭据。单项目令牌永远不会回退到自动跟随。

项目操作可在开始写作前独立调用。`list_projects` 和 `get_project` 查询授权范围，`open_project` 与 `close_project` 控制实际标签，`export_project` 和 `download_pdf` 保存文件。开启「项目管理」后，自动跟随可查看本人全部项目。搭配「修复」可新建、重命名、归档、取消归档、移入回收站和恢复。新建仅限自动跟随。授权和下载说明见 [Windows 使用说明](../../desktop/Windows.md#项目管理与下载)。

对话被压缩后用 `get_task_context` 恢复当前任务。无参数请求返回任务目标、版本、权限、规则和暂存文件数。支持分页的连接可按 `contextPages` 中未读部分的 `nextCursor` 续读完整回答、风格、记忆和技能。游标仅用于当前任务与上下文版本，过期时重新读取首屏。详见[长对话后恢复上下文](https://github.com/Loong-qin/CoreLatex-MCP#长对话后恢复上下文)。

更新时同步插件仓库中的 `corelatex-mcp.mjs` 与 `LICENSE`。插件入口同时导出 `tools`、`validateToolArguments` 和 `usesExtendedArguments`，供桌面端复用。两份源码位于同一父目录时，在插件仓库执行 `node --test` 会检查工具参数和副本一致性。在 Windows 的桌面仓库根目录执行 `node --test "server/test/desktop-mcp*.test.js"` 验证集成。设置 `CORELATEX_MCP_LIVE_PACKAGES=1` 可在临时数据目录中验证真实补包和自动复编，需已准备好开发用 TeX Live、Python 和 AppContainer 组件。
