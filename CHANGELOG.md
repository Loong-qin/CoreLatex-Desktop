# CoreLatex Desktop 版本更新说明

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
