# CoreLatex Desktop 版本更新说明

## v1.8.1（2026-12-31）

[下载 Windows x64 安装程序](https://github.com/Loong-qin/CoreLatex-Desktop/releases/download/v1.8.1/CoreLatex-Setup-x64.exe) · [SHA-256 校验值](https://github.com/Loong-qin/CoreLatex-Desktop/blob/v1.8.1/desktop/SHA256SUMS.txt)

### 任务中途更新待审稿后可以继续改稿

修复了待审稿变化后，内置 CoreAgent 反复读取正式文件和草稿失败的问题。现在，MCP 或 CoreAgent 提交新修改，或你在「合并更改」中保留、撤销部分内容后，正在运行的任务会在下次读取时接续最新稿件。

- 同一文件中互不重叠的文字修改会自动合并。已保留的内容留在正文，已撤销的修改不会随旧稿恢复。
- 两边改到同一处且无法自动合并时，CoreAgent 会说明冲突，把本轮修改保存在会话检查点。MCP 可在断开连接前用 `read_file` 取回本轮暂存内容。
- 稿件变化后，旧编译结果不能再用于送审或下载预览 PDF。重新编译即可核对最新排版。

### 减少重复加载

读取正文时不再反复加载无关的待审附件。编辑器按需加载附件预览组件，各面板只引入用到的图标。

升级前请先结束正在进行的任务，保留需要的 MCP 暂存内容。已有授权继续有效，使用 [CoreLatex MCP 0.7.0](https://github.com/Loong-qin/CoreLatex-MCP/releases/tag/v0.7.0) 的客户端无需重装。详见 [Windows 使用指南](desktop/Windows.md#181-更新要点)。

## v1.8.0（2026-12-31）

[下载 Windows x64 安装程序](https://github.com/Loong-qin/CoreLatex-Desktop/releases/download/v1.8.0/CoreLatex-Setup-x64.exe) · [发行说明与校验值](https://github.com/Loong-qin/CoreLatex-Desktop/releases/tag/v1.8.0)

### 待审稿可以连续修改

例如，MCP 插入表格后，可以直接让它“只保留均值，重新编译”，也可以换到内置 CoreAgent 的新会话继续调整。无需先批准上一轮。开启「修改需确认后应用」后，CoreAgent 提交的待审稿也能交给 MCP 继续修改。

### 统一审阅和编译预览

- 点顶栏「编译」即可查看最新待审稿。预览包含待审附件和有效的手动编辑，不会覆盖正式 PDF。
- 在「合并更改」中点「审查」，逐处保留或撤销。同一文件只显示一份累计差异。附件和删除仍按文件确认。
- 接手待审稿时，CoreAgent 会保持先审后写。已保留的内容留在正文，已撤销的修改不会随旧稿恢复。若其他任务更新了稿件，过期的确认操作不会覆盖新稿。

升级前请先结束正在进行的任务。升级保留已提交的待审稿和已有授权。使用 [CoreLatex MCP 0.7.0](https://github.com/Loong-qin/CoreLatex-MCP/releases/tag/v0.7.0) 的客户端无需重装。详见 [Windows 使用指南](desktop/Windows.md#审阅-ai-修改)。

## v1.7.1（2026-12-31）

[下载 Windows x64 安装程序](https://github.com/Loong-qin/CoreLatex-Desktop/releases/download/v1.7.1/CoreLatex-Setup-x64.exe) · [发行说明与校验值](https://github.com/Loong-qin/CoreLatex-Desktop/releases/tag/v1.7.1)

### 精简 MCP 授权窗口

在编辑器顶栏打开「MCP 插件」，选择授权范围和模式，按需开启「完整工具」和「项目管理」。点「权限说明」查看所选权限能做什么，点「接入与示例」复制仓库地址或任务示例。深色主题下的选中状态更清晰，窄窗口中也能看到底部操作。

### 区分更新授权和重置配置

- 已授权且未改动选项时，主按钮为「关闭」。更改选项后才会显示「更新授权」，并标明当前仍在生效的权限。
- 只需更换连接凭据时，使用「重置配置」。更新、重置和撤销前均需确认，取消后原授权继续有效。
- 确认上述操作会断开连接、使旧配置失效并丢弃未提交的草稿。请先结束任务，手动接入的客户端需在更新或重置后替换配置。

本次升级保留已有授权，内置插件仍为 [CoreLatex MCP 0.7.0](https://github.com/Loong-qin/CoreLatex-MCP/releases/tag/v0.7.0)。已使用该版本的外部客户端无需重装。详见 [Windows 使用指南](desktop/Windows.md#连接本机智能体)。

## v1.7.0（2026-12-31）

[Windows x64 安装程序](https://github.com/Loong-qin/CoreLatex-Desktop/releases/download/v1.7.0/CoreLatex-Setup-x64.exe) · [发行说明与校验值](https://github.com/Loong-qin/CoreLatex-Desktop/releases/tag/v1.7.0) · [CoreLatex MCP 0.7.0](https://github.com/Loong-qin/CoreLatex-MCP/releases/tag/v0.7.0)

### 从项目首页直接工作

搭配 CoreLatex MCP 0.7.0，桌面版未运行时，智能体可在收到实际任务后启动它。没有选中标签时，也能按关键词查找授权范围内的项目，使用项目 ID 区分重名稿件。

在「MCP 插件 → 授权与接入」勾选「项目管理」后，可让智能体打开、切换和关闭标签，导出项目 ZIP 或下载正式 PDF 和本次试编译的预览 PDF。文件保存在 Windows 下载文件夹，遇到同名文件会自动编号。切换标签不影响进行中的任务所绑定的项目。

选择「修复」并开启「项目管理」，可新建、重命名、归档、取消归档、移入回收站和恢复项目。新建需要自动跟随授权。项目有未保存编辑或任务正在运行时，请先处理这些操作，再关闭标签、归档或移入回收站。原有授权范围保持不变。

### 升级外部客户端

本版内置 MCP 0.7.0。已独立安装插件的客户端也需要升级。请先结束进行中的任务，运行完整安装命令并重新加载 MCP。安装器会验证 49 个工具。Codex 可用 `$corelatex`，支持斜杠指令的客户端可用 `/corelatex`。详见 [Windows 项目管理与下载指南](desktop/Windows.md#项目管理与下载)。

## v1.6.0（2026-12-31）

### 先预览待审稿，再决定是否保留

内置 CoreAgent 和外部 MCP 智能体送审后，都可以直接点「编译」或按 Ctrl+S，在右侧查看标有「待审稿」的 PDF。预览包含当前有效的文本、附件替换和待删除项。查看预览不会批准提案，也不会覆盖正式 PDF 或增加版本记录。

在「合并更改」中可逐处保留或撤销修改。想对照智能体提交时的效果，可以打开「草稿 PDF」查看当时的快照。

### 在桌面端跟踪外部任务

搭配 [CoreLatex MCP 0.6.0](https://github.com/Loong-qin/CoreLatex-MCP/releases/tag/v0.6.0)，在支持指令的客户端输入 `/corelatex 只润色选中段落，保留公式和引用，试编译后送审`。打开「MCP 插件 → 任务」查看进度、回答问题或停止指定任务，也可从最近任务打开待审文件。

使用桌面自带插件的单项目连接会随桌面版升级。若客户端单独安装了插件，请按 [MCP 安装说明](https://github.com/Loong-qin/CoreLatex-MCP/blob/v0.6.0/README.md) 更新并重新加载客户端。`-CommandOnly` 只补装指令，保留原插件版本。

### 让 CoreAgent 接续长对话

- 压缩历史时，系统规则、项目记忆、用户原话和模型摘要分别处理。切换模型时，已有摘要能放入新窗口就继续沿用。
- 补充要求或回答问题后，尚未执行的旧操作会停止，主智能体和子任务按最新要求重新判断。已经执行的操作不会自动撤销。
- 重试「翻译」或「解释」时，CoreAgent 会核对原文件和选区，仍只在对话中回答。修复异常重启后待审草稿可能被直接应用的问题。

### 下载与校验

适用于 Windows 10 / 11 x64。使用 [CoreLatex-Setup-x64.exe](https://github.com/Loong-qin/CoreLatex-Desktop/releases/download/v1.6.0/CoreLatex-Setup-x64.exe) 安装或升级。已有项目、设置和可选运行环境将保留。详细操作见 [Windows 使用说明](https://github.com/Loong-qin/CoreLatex-Desktop/blob/v1.6.0/desktop/Windows.md)。

| 文件 | 大小（字节） | SHA-256 |
| --- | ---: | --- |
| `CoreLatex-Setup-x64.exe` | 87431513 | `A48FD6EF3236438C8189691CF12A391639F41A789FC28CAF556908A0F02EC215` |
