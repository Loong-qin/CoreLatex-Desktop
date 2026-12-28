# CoreLatex MCP

本目录随桌面版一起分发 [CoreLatex-MCP 0.2.0](https://github.com/Loong-qin/CoreLatex-MCP/tree/979eb5b297e1574f69f398d5093dd9e33c0a9fec) 的运行文件和许可证。独立安装器和[自动安装提示词](https://github.com/Loong-qin/CoreLatex-MCP#让智能体自动安装最新版)由上游仓库维护。

更新时从上游已验证的提交同步 `corelatex-mcp.mjs` 与 `LICENSE`，更新本页链接，在 Windows 下运行 `node --test server/test/desktop-mcp.test.js server/test/desktop-mcp-follow.test.js server/test/desktop-mcp-proposals.test.js`。设置 `CORELATEX_MCP_LIVE_PACKAGES=1` 可在临时数据目录中验证真实的补包和自动复编，需已准备好开发用 TeX Live、Python 和 AppContainer 组件。

用户可在「MCP 插件」中开启自动跟随，或为单项目生成独立配置。自动安装的客户端按需读取当前 Windows 用户的跟随凭据。单项目令牌永远不会回退到自动跟随。
