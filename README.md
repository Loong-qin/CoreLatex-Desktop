# CoreLatex Desktop

**在 Windows 上写 LaTeX 论文，离线编译，逐处审阅 AI 改动。**

CoreLatex Desktop 是面向个人写作的 Windows 桌面应用。编辑器、项目数据库、TeX 编译器和 Python 绘图环境都在本机运行。打开应用就能新建论文，已有项目也可以从 ZIP 导入。需要多人协作时可使用 [CoreLatex Web](https://github.com/Loong-qin/CoreLatex-Web)。

## 下载 Windows x64 版

| 下载 | 适用场景 |
| --- | --- |
| [安装版 EXE](https://github.com/Loong-qin/CoreLatex-Desktop/releases/latest/download/CoreLatex-Setup-x64.exe) | 首次使用推荐。可选择程序和数据目录，附带 WebView2 离线安装程序 |
| [免安装 ZIP](https://github.com/Loong-qin/CoreLatex-Desktop/releases/latest/download/CoreLatex-Windows-x64.zip) | 电脑已安装 WebView2。完整解压后运行 `CoreLatex.exe`，保留同目录下的组件 |
| [SHA-256 校验值](https://github.com/Loong-qin/CoreLatex-Desktop/releases/latest/download/SHA256SUMS.txt) | 在 PowerShell 中用 `Get-FileHash .\CoreLatex-Setup-x64.exe` 核对下载文件 |

适用于 Windows 10 / 11 x64，需 .NET Framework 4.8 和 Windows AppContainer。建议使用本机 NTFS 磁盘，预留至少 4 GB 可用空间。当前程序和安装包尚未做代码签名，Windows 可能提示发布者未知。

## 从源码到成稿

1. **写作和编译。** 新建中文项目，或导入含 `.tex` 的项目 ZIP。选择主文件和编译器，点击“编译”预览 PDF，双击预览可返回源码。内置 TeX Live 2025 支持 XeLaTeX、pdfLaTeX 和 LuaLaTeX。已有宏包满足文稿需要时，编辑和编译可离线完成。
2. **交给 CoreAgent。** 在设置中配置模型、服务地址和密钥。选中一段文字或描述目标，例如“把结果表改成自动编号，保留全部实验数据，并检查双栏版面是否溢出”。
3. **检查成稿。** 智能体可以读取论文源码、按指令改稿、调整图表布局，调用本地编译器，再根据日志修正问题。支持图像输入的模型还可查看渲染后的 PDF 页面，检查表格、分页和引用。需要绘图时，可用内置 Python 根据项目数据生成插图。
4. **作者决定。** 对照源码差异与 PDF，逐项保留或撤销修改。也可以在版本页查看历史快照。

## 数据与模型

项目、版本和模型设置存储在本机数据目录。调用外部模型时，相关文稿、附件和上下文会发送给所选服务。联网搜索可以单独关闭。备份数据目录时请妥善保管其中的密钥。

网页版和桌面版通过 ZIP 迁移项目文件。聊天记录、账号、模型密钥和版本历史不随 ZIP 迁移。

[Windows 使用说明](./desktop/Windows.md) 涵盖数据目录、宏包管理、Python 依赖、编译问题和备份。部分项目使用 TeX Live 2026 的 pdfLaTeX 时可能异常退出，可切回内置 2025 版。

## 从源码构建

使用 Windows x64、PowerShell 7、Node.js 24 x64 与 npm、.NET Framework 4.8 的 C# 编译器，以及支持 ZIP、7z、xz 和 zstd 的 Windows `tar.exe` 与 `curl.exe`。首次构建需要联网下载运行组件。脚本会核对依赖清单中的摘要。

```powershell
git clone https://github.com/Loong-qin/CoreLatex-Desktop.git
cd CoreLatex-Desktop
npm run install:all
npm run desktop:build
```

构建产物位于 `desktop/out/`。Windows 宿主使用 C# 和 WebView2，界面由 Vue 构建。本地 Node.js 服务仅监听回环地址，使用 SQLite 保存项目数据。TeX 和 Python 工具通过独立的 Windows 进程运行。

## 许可与联系

CoreLatex 源码采用 [MIT 许可证](./LICENSE)。随应用分发的独立工具、字体和第三方依赖适用各自的许可证，详见 [第三方声明](./desktop/ThirdPartyNotices.txt)。

**CoreLatex 作者** · [qinloong23@gmail.com](mailto:qinloong23@gmail.com)
