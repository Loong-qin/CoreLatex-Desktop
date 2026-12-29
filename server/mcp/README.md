# CoreLatex MCP

本目录随桌面版一起分发 [CoreLatex-MCP](https://github.com/Loong-qin/CoreLatex-MCP) 0.3.0 的运行文件和许可证。独立安装器和[自动安装最新版提示词](https://github.com/Loong-qin/CoreLatex-MCP#让智能体自动安装最新版)由插件仓库维护。外部智能体只需安装 MCP，使用说明随握手和任务上下文返回，无需另装 Skill。

`tools/list` 提供 33 个工具，包含桌面智能体的文件、工作区、编译、环境、联网、记忆、技能和协作工具，以及原有任务管理与 `edit_draft`。`connect_task` 的 `intent` 仍为 `read` 或 `repair`。默认授权保持原范围，新增工具及扩展参数需要「完整工具」。以 `permissions.tools` 和桌面设置为准。项目文件只进入待审草稿，作者在「合并更改」逐条审阅。工作区操作、记忆和安装会直接生效。

用户可在「MCP 插件」中开启自动跟随，或为单项目生成独立配置。自动安装的客户端按需读取当前 Windows 用户的跟随凭据。单项目令牌永远不会回退到自动跟随。

更新时同步插件仓库中的 `corelatex-mcp.mjs` 与 `LICENSE`。插件入口同时导出 `tools`、`validateToolArguments` 和 `usesExtendedArguments`，供桌面端复用。两份源码位于同一父目录时，在插件仓库执行 `node --test` 会检查工具参数和副本一致性。在 Windows 的桌面仓库根目录执行 `node --test "server/test/desktop-mcp*.test.js"` 验证集成。设置 `CORELATEX_MCP_LIVE_PACKAGES=1` 可在临时数据目录中验证真实补包和自动复编，需已准备好开发用 TeX Live、Python 和 AppContainer 组件。
