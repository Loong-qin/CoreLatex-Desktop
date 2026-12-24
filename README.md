# CoreLatex Desktop｜在电脑上写论文、绘图、审阅 AI 改稿

CoreLatex 桌面版是一款面向个人写作的 Windows LaTeX 编辑器。项目保存在本机，TeX Live、Python 和 Poppler 均可在应用内按需下载。无需登录就可以写作、编译和预览 PDF。接入自己的模型后，可以让 CoreAgent 按要求修改论文，再对照源码和成稿逐处审阅。

需要和导师、同学在线共享项目、同时编辑和批注，请见 [CoreLatex Web 网页多人协作版](https://github.com/Loong-qin/CoreLatex-Web)。

**Windows 10 / 11 x64**　[下载安装版 EXE](https://github.com/Loong-qin/CoreLatex-Desktop/releases/latest/download/CoreLatex-Setup-x64.exe)　·　[下载免安装版 ZIP](https://github.com/Loong-qin/CoreLatex-Desktop/releases/latest/download/CoreLatex-Windows-x64.zip)　·　[SHA-256 校验值](https://github.com/Loong-qin/CoreLatex-Desktop/releases/latest/download/SHA256SUMS.txt)

**联系作者**　[qinloong23@gmail.com](mailto:qinloong23@gmail.com)　·　[MIT 开源许可](./LICENSE)

[核心思路](#核心思路) · [核心功能](#核心功能) · [开始写作](#开始写作) · [配置智能体](#配置智能体) · [安装与运行环境](#安装与运行环境) · [技术说明](#技术说明) · [常见问题](#常见问题) · [联系作者](#联系作者)

## 核心思路

**AI 读取论文源码 → 按指令修改 → 本机编译 → AI 检查日志与 PDF 版面 → 修正并复查 → 作者审阅**

论文改了版式，原本紧跟在段落后面的图可能移到下一页。与其每次都手动核对“下图”指的是哪一张图，可以把这项任务交给 CoreAgent。

> 将“下图”改成自动引用，说明半高宽的含义。保留公式和图，编译并检查第一页。

![Windows 桌面版的 AI 改稿审阅界面。左侧是指令和三次工具调用，中间是 main.tex 的红绿差异及保留、撤销按钮，右侧是含“图 1”和高斯脉冲曲线的 PDF。](./docs/images/coreagent-review.png)

*高斯脉冲示例。左侧展开了读取文件、修改文件和编译预览的记录。中间可逐处保留或撤销，右侧可核对正文引用与图号。演示使用本地模拟模型，文件修改、XeLaTeX 编译和 PDF 预览均在 Windows 客户端实际完成。*

1. **找到引用。** CoreAgent 读取 `main.tex`，找到原文中的“下图”和图题旁的 `\label{fig:pulse}`。
2. **修改正文。** 将指代改成 `如图~\ref{fig:pulse} 所示`，用一句话解释半高宽，保留原公式和绘图代码。
3. **检查成稿。** 系统在本机编译包含修改的草稿。CoreAgent 读取日志，使用支持图像输入的模型时还可以查看 PDF 页面，核对图号、曲线和图注。若引用仍显示为 `??` 或图表越界，可以继续修正并重新编译。
4. **逐处审阅。** 作者在「合并更改」中对照红色删除行、绿色新增行和右侧 PDF，决定是否保留这处修改。

<details>
<summary>复现截图中的改稿任务</summary>

新建项目「高斯脉冲的时域特征」，把下面的原稿复制到 `main.tex`，下载并选择 TeX Live 2025 与 XeLaTeX，先点「编译」。然后按[配置智能体](#配置智能体)连接支持工具调用和图像输入的模型，向 CoreAgent 发送截图上方的指令。

```tex
\documentclass[12pt,fontset=yinshui]{ctexart}
\usepackage[a5paper,margin=14mm]{geometry}
\usepackage{tikz}
\begin{document}
\section*{高斯脉冲的半高宽}
设峰值为 1，宽度参数为 $\sigma$，则
\begin{equation}
  g(t)=\exp\left(-\frac{t^2}{2\sigma^2}\right).
\end{equation}

下图中虚线和曲线交于两点。
这两个点的距离就是半高宽。
\[ W=2\sqrt{2\ln 2}\,\sigma. \]

\begin{figure}[ht]
  \centering
  \begin{tikzpicture}[x=1.5cm,y=3.4cm]
    \draw[->] (-3.2,0)--(3.3,0) node[right] {$t/\sigma$};
    \draw[->] (0,0)--(0,1.2) node[above] {$g(t)$};
    \draw[teal,very thick,domain=-3:3,samples=99]
      plot (\x,{exp(-\x*\x/2)});
    \draw[orange!85!black,thick,dashed]
      (-1.177,0.5)--(1.177,0.5);
  \end{tikzpicture}
  \caption{归一化高斯脉冲与半高宽}
  \label{fig:pulse}
\end{figure}
\end{document}
```

检查正文是否自动引用“图 1”，公式与图中的半高虚线是否保留。示例使用默认的改稿审阅方式，具体措辞会随模型变化。

</details>

## 核心功能

### AI 自动布局与排版

CoreAgent 可以检查编译后的 PDF 页面，调整图表宽度、浮动位置、分页和留白。你可以限定修改范围，让它只改排版参数，并复查相邻页面。

> 检查第 4 至 6 页。让表 2 适应当前栏宽，把图 3 和图注留在同一页。保留正文、数值和模板字号。重新编译，列出改动和仍需我判断的地方。

### AI 编写论文

从研究提纲、实验笔记和已有章节起草摘要、方法或结果段。将符号、术语和投稿要求记入「项目记忆」，后续修订时可以沿用。英文写作时还可在源码中追加中文译注，译注不会出现在 PDF 里。

> 根据实验记录写一段英文结果说明。沿用方法章节的符号和单位，区分观测结果和推测。缺少数据支持的结论请单独列出，留给我核实。

### AI 绘制科研图像与图表

CoreAgent 可以编写 TikZ 插图，也可以用 Python、NumPy、Pandas 和 Matplotlib 处理数据、绘制曲线并导出矢量图。保留绘图脚本，更新实验数据后就能按相同的尺寸和配色重新出图。

> 用 Python 比较宽度参数为 0.6 和 1.2 毫秒的两条高斯脉冲。归一化峰值，用不同线型区分曲线，标出半高宽。导出 PDF，插入论文并补上图注，保留绘图脚本。

### 从初稿到投稿前检查

| 写作任务 | CoreAgent 可以怎么做 |
| --- | --- |
| 整理公式和表格 | 将实验数据排成三线表，统一单位和有效位数，核对公式编号和正文引用。 |
| 排查编译错误 | 从日志定位报错文件，检查缺失的宏包或图片路径，修正后重新编译。 |
| 修订长文 | 多智能体协作选择「深入」后，可分开处理互不重叠的章节，再集中审阅修改。 |
| 回复审稿意见 | 将审稿意见交给 CoreAgent，逐条核对现稿，标出对应段落和仍需补充的材料。 |

## 开始写作

首次使用可先看[安装与运行环境](#安装与运行环境)。写作和编译无需配置模型。

1. **新建或导入项目。** 点「新建项目 → 空白创建」。项目名包含中文时，默认使用 `ctexart`、饮水字体和 XeLaTeX。纯英文名称默认使用 `article` 和 pdfLaTeX。已有稿件可选「上传 ZIP」，保留正文、图片和模板的相对路径，压缩包上限为 200 MiB。
2. **确认主文件。** 找到项目树中带「主」标记的文件。如果论文入口是 `thesis.tex`，点它右侧的「… → 设为主文件」。
3. **生成第一份 PDF。** 在顶栏选好编译器，点「编译」。双击 PDF 正文可返回对应源码，在源码中点击状态栏「定位 PDF」可跳到排版后的位置。
4. **保留修改前的版本。** 编辑内容自动保存在本机。开始大范围改稿前，打开「版本 → 手动创建快照」，便于比较和恢复。

### 审阅 AI 改稿

默认情况下，任务完成后改动会写入项目，显示「已应用，待审阅」。在「合并更改」点「审查」，用左右箭头切换修改位置，点「保留此修改」或「撤销此修改」。全部核对后也可一次保留或撤销。

可以直接在绿色行里改字、换行或粘贴，红色原文和未改动的行只读。手改内容先暂存在本机，按 Ctrl+Z 可撤回输入。「保留此修改」将这一处的手改写入正文，之后可重新编译。「撤销此修改」会连同手改一起撤销，恢复 AI 改动前的原文。需要编辑其他段落时，点「退出审阅」。如果文件版本变化，可下载旧草稿核对。

如果希望先看差异再写入，在发出任务前开启「修改需确认后应用」。此时点「审查提案」即可先看差异。选择「逐条审查」会先应用提案，再进入逐处审阅。

## 配置智能体

### 连接模型

1. 在「设置 → 模型设置」点「添加供应商」，填写名称并选择连接模板。
2. 选择与服务匹配的 API 格式，填写 **API Base URL** 和 **API Key**。自定义地址可写成 `https://model.example.org/v1`，不要追加 `/chat/completions` 或 `/messages`。
3. 点「添加模型」，填入服务商提供的 **API 模型标识**。按模型实际能力设置上下文长度、图像输入和思考强度。
4. 启用供应商和模型，点「保存更改」，再点模型旁的「测试」。回到编辑器，打开左侧 CoreAgent 面板并选择模型。

| 需要的能力 | 配置与验证 |
| --- | --- |
| 连接模型服务 | 支持 OpenAI Chat Completions 和 Anthropic Messages 兼容接口。连接内网模型时，确认当前电脑能访问该地址。 |
| 读取和修改源码 | 选择支持工具调用的模型。可以先要求它只读 `main.tex` 并报告文档类，展开工作过程确认出现「读取文件」。 |
| 查看 PDF 版面 | 选择视觉模型，打开「支持图像输入」。让它编译并查看第 1 页，再核对「编译并预览」是否读取了页面图像。 |

### 改稿权限与扩展

在「设置 → 智能体设置」中选择适合当前稿件的权限。**使用外部模型时，相关文稿、附件和工具结果可能发送给所选服务。** 处理未发表的论文前，请确认团队允许使用该服务。

| 选项 | 使用建议 |
| --- | --- |
| 修改需确认后应用 | 默认关闭。开启后可先看提案，仍可编译包含修改的项目草稿。工作区脚本和工作区 TeX 工具会停用。 |
| 允许运行工作区脚本 | 默认关闭。需要 Python 绘图时，仅为可信项目开启，同时关闭「修改需确认后应用」。安装依赖不会自动开启脚本。 |
| 允许联网 | 控制智能体搜索和读取网页。关闭后仍可调用配置的模型服务，也可以手动下载运行组件。 |
| 中文注释支持 | 在英文正文旁生成以 `%` 开头的中文译注，便于逐句核对数字、单位和限定条件。 |
| 多智能体协作 | 「轻量」审阅改动，「标准」按需分析和核验，「深入」允许并行编辑。开启后可能增加模型调用量。 |

在 CoreAgent 的「项目记忆」里记录术语和投稿规范。个人写作指南可通过「设置 → 风格引导」导入 MD 或 TXT 文件。需要重复执行的流程可整理为含 `SKILL.md` 的目录或 ZIP，在「Skills」中导入。

## 安装与运行环境

适用于 **Windows 10 / 11 x64**，需要 .NET Framework 4.8 和可用的 Windows AppContainer。建议使用本机 NTFS 磁盘，预留至少 4 GB 可用空间。无需另装 WSL、Docker、Node.js、Python 或全局 TeX 环境。

### 选择安装方式

| 方式 | 操作 |
| --- | --- |
| [安装版 EXE](https://github.com/Loong-qin/CoreLatex-Desktop/releases/latest/download/CoreLatex-Setup-x64.exe) | 推荐首次使用。运行安装程序后选择程序与数据目录，可分盘存放。缺少 WebView2 时，安装程序会联网补装。 |
| [免安装版 ZIP](https://github.com/Loong-qin/CoreLatex-Desktop/releases/latest/download/CoreLatex-Windows-x64.zip) | 适合已有 WebView2 的电脑。完整解压到较短的本地路径，再运行 `CoreLatex.exe`。保留随附的 DLL、`runtime`、`server` 和 `web` 目录。 |

当前程序和安装包尚未做代码签名，Windows 可能提示发布者未知。可在下载目录打开 PowerShell，运行 `Get-FileHash .\CoreLatex-Setup-x64.exe`，将结果与同一版本的 [SHA-256 校验值](https://github.com/Loong-qin/CoreLatex-Desktop/releases/latest/download/SHA256SUMS.txt) 对照。下载 ZIP 时将命令中的文件名换成 `CoreLatex-Windows-x64.zip`。

### 软件更新

打开「设置 → 版本与管理」可查看当前版本、上次检查时间、发行说明和可安装更新。应用启动、进入此页、恢复联网时会检查 GitHub 最新正式版，运行期间每 6 小时再检查一次。发现更新时设置入口显示红点，关闭弹出的提醒仍会保留红点。检查只访问公开发布信息，无需上传文稿。

点击「下载更新」后可以查看进度、取消或重试。应用核对安装包大小和 SHA-256。点击「退出并安装」并确认后，程序会检查保存状态，等待用户完成正在进行的任务，再启动安装向导。升级时沿用原有目录。免安装用户若希望继续使用 ZIP，可到 GitHub 发布页下载并解压到新目录。

### 管理编译器与绘图环境

- **选择引擎。** 顶栏「编译器」提供 pdfLaTeX、XeLaTeX 和 LuaLaTeX。首次编译前按需下载 TeX Live 2024、TeX Live 2025 或 TeX Live 2026。新项目默认选择 TeX Live 2025。版本和编译引擎按项目保存。
- **补充宏包。** 在「设置 → 运行环境」下载 Python 后，打开「编译器 → 管理运行环境」，选择版本，按包名或缺失的 `.sty` 文件名搜索。使用同一 TeX Live 版本的项目共享附加宏包。
- **安装 Python 依赖。** 在「设置 → 运行环境」中下载 Python，需查看 PDF 插图时可下载 Poppler。在「编译器 → Python 依赖」中输入包名或版本，例如 `openpyxl==3.1.5`。额外依赖仅供当前项目使用，需有兼容 Windows x64 和 Python 3.13 的 wheel。

## 技术说明

| 组件 | 作用 |
| --- | --- |
| C#、Windows Forms、WebView2 | 提供桌面窗口，启动和关闭本机服务，退出前检查是否还有内容待保存。 |
| Vue 3、CodeMirror 6、PDF.js | 显示论文源码、行内修改差异与 PDF。SyncTeX 支持源码与成稿双向定位。 |
| Node.js、Express、SQLite | 在本机处理项目、快照和智能体会话。服务只监听本机回环地址。 |
| TeX Live、Poppler | 编译论文，将指定 PDF 页面渲染成图像，供支持图像输入的模型检查版面。 |
| Python 3.13、Windows AppContainer | 在独立工作副本中运行绘图或数据处理脚本。工作区脚本不能直接联网，成功后将新增或修改的普通文件写回项目工作区。 |

**编译结果对应正在审阅的稿件。** CoreAgent 可以在独立副本中编译暂存改动。如果相关源码在检查后又有变化，旧的预览不能用于核对最新内容，需要重新编译。

### 备份与迁移

- **交接单篇论文。** 在项目列表选择「导出 ZIP」，在另一端通过「上传 ZIP」创建新项目。默认不包含 `_workspace/`，请另存需要保留的绘图脚本和数据。会话、版本历史、账号和模型密钥不随项目 ZIP 迁移。
- **迁移整套资料。** 完全退出应用后，备份所选数据目录下的 `data`、`WebView2` 和已有的 `.corelatex-storage`。默认位置为 `%LOCALAPPDATA%\CoreLatex\Desktop`。数据可能包含密钥，请妥善保管备份。
- **更换数据位置。** 先复制资料，再在安装时选择新位置。仅更改路径不会自动搬迁旧稿。打开项目并试编译后，再处理旧目录。更多细节见 [Windows 使用说明](./desktop/Windows.md)。

### 从源码构建

开发者需要 Windows x64、PowerShell 7、Node.js 24 x64 与 npm、.NET Framework 4.8 的 C# 编译器、`curl.exe` 和支持 ZIP、7z、xz、zstd 的 `tar.exe`。

```powershell
git clone https://github.com/Loong-qin/CoreLatex-Desktop.git
cd CoreLatex-Desktop
npm run install:all
npm run desktop:build
```

首次构建需要联网下载运行组件。脚本会核对依赖清单中的摘要。安装包、免安装 ZIP 和校验文件输出到 `desktop/out/`。

常规构建只打包应用本身。要发布新版可选组件，请先从仓库根目录运行 `pwsh -File desktop/prepare.ps1 -Environments`，再运行 `pwsh -File desktop/pack-tools.ps1 -Tag v1.3.4`（将标签改为目标发行版）。检查生成的 `desktopAssets.json`，重新构建应用，将三个独立资源包与安装程序一起发布。沿用相同资源包时保留原下载标签与摘要。

在 Windows 上运行 `node --test server/test/*.test.js` 和 `pwsh -File desktop/tests/test-host-update.ps1`。真实编译测试需要准备对应的可选环境及缓存，详见测试文件。

## 常见问题

| 现象 | 建议先检查 |
| --- | --- |
| 免安装版无法启动 | 确认已完整解压，并安装 WebView2 x64。缺少运行时可改用联网补装 WebView2 的安装版。 |
| 中文稿编译失败 | 确认主文件、文档类和字体设置。中文示例可用 `ctexart`、饮水字体和 XeLaTeX。 |
| pdfLaTeX 提示 `Font tcrm1000 ... not found`，同时出现大量未定义引用 | 升级到 1.3.3 或更高版本，选择 TeX Live 2025 重新编译。下载的环境已包含 CM-Super 字体和 `manyfoot.sty`。首轮编译通过后，程序会按文稿需要运行 BibTeX。 |
| 切换到 TeX Live 2026 后 pdfLaTeX 异常退出 | 部分文稿在 Windows 上会遇到此问题。切回 TeX Live 2025再编译。 |
| 模型测试成功，却看不到 PDF 页面 | 确认模型支持工具调用和图像输入，并打开「支持图像输入」。检查工作记录中是否读取了页面图像。 |
| 已安装 Python 依赖，AI 仍不能绘图 | 检查当前项目的脚本权限及「修改需确认后应用」设置。脚本无法联网，所需数据应预先放入工作区。 |
| 想找回改稿前的原句 | 待审修改可点「撤销此修改」。已保留的修改可在「版本」中与早期快照比较，恢复前先保存当前稿。 |

## 开源许可

CoreLatex 桌面版源码采用 [MIT 许可证](./LICENSE)。随应用分发的独立工具、字体和第三方依赖适用各自的许可证，详见 [第三方声明](./desktop/ThirdPartyNotices.txt)。

---

## 联系作者

欢迎分享写作体验、反馈编译问题或提出功能建议。反馈问题时，请附上 Windows 版本、CoreLatex 版本、编译引擎、复现步骤和脱敏后的错误信息，避免发送密钥或未公开稿件。

**—— CoreLatex 作者**

**[qinloong23@gmail.com](mailto:qinloong23@gmail.com)**
