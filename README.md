<div align="center">

<img src="app/public/pannest.png" alt="PanNest" width="128">

# PanNest

多账号网盘管理工作台<br>
百度网盘 · 夸克网盘 · UC 网盘 · 迅雷云盘 · 中国移动云盘

[![最新版本](https://img.shields.io/github/v/release/tswawa/PanNest?label=release)](https://github.com/tswawa/PanNest/releases/latest)
[![Release 累计下载量](https://img.shields.io/github/downloads/tswawa/PanNest/total?style=flat&logo=github&label=downloads)](https://github.com/tswawa/PanNest/releases)
[![GitHub Stars](https://img.shields.io/github/stars/tswawa/PanNest?style=flat&logo=github)](https://github.com/tswawa/PanNest/stargazers)
[![GitHub Forks](https://img.shields.io/github/forks/tswawa/PanNest?style=flat&logo=github)](https://github.com/tswawa/PanNest/forks)
[![GitHub Issues](https://img.shields.io/github/issues/tswawa/PanNest?style=flat&logo=github)](https://github.com/tswawa/PanNest/issues)
[![Windows x64](https://img.shields.io/badge/platform-Windows%20x64-0078D4)](#下载安装)

[功能介绍](#功能介绍) · [网盘支持](#网盘支持) · [下载安装](#下载安装) · [本地开发](#本地开发) · [交流与建议](#交流与建议)

</div>

PanNest 支持同时登录多个网盘账号。同一批文件可以上传到不同网盘，也可以直接导入分享链接，批量转存到指定账号和目录。

上传或转存时勾选「自动分享」，生成的链接会直接存入「分享仓库」。同一份资料的百度、夸克、UC 链接可以放在一张卡片里，点「复制全部」就能一起复制链接和提取码。

**[下载 Windows x64 免安装版](https://github.com/tswawa/PanNest/releases/latest)**

![分享仓库：按资料整理不同网盘的分享链接](docs/screenshots/library.png)

## 功能介绍

### 多账号管理

同一个网盘可以登录多个账号，各自保留登录状态。点击账号卡片切换文件列表，点「网页版」打开对应账号的网盘官网。

![账号管理：查看各账号的昵称和空间用量](docs/screenshots/accounts.png)

### 文件管理

在「全部文件」里可以新建文件夹、重命名、移动、删除和分享文件。搜索框默认筛选当前目录。忘了文件存在哪个账号，切到「全盘」搜索，结果里会列出所属账号和文件路径。

![全部文件：浏览目录、上传文件和跨账号搜索](docs/screenshots/files.png)

### 批量上传

进入「传输任务 → 批量转存 → 本机文件」，拖入文件或文件夹。每批最多上传 300 项，可以给每个账号分别设置保存目录、提取码和分享有效期。下次打开时沿用上次的设置。

- **合并到一个批次文件夹**：将这批文件放进同一个文件夹，按文件夹分享，每个账号生成一条链接。
- **自动合并**：把这批链接放进同一张分享卡片，网盘里的文件位置不变。

### 链接转存

可以直接粘贴分享链接和提取码，导入 TXT、CSV 清单，或在「分享仓库」勾选已有链接。每批最多 200 条链接、10 个目标账号。

- **单网盘账号转存**：同平台直接转存。例如把一个百度账号分享的文件存到另一个百度账号。
- **跨网盘账号转存**：把分享文件下载到本机临时目录，再上传到其他网盘。最后一个目标上传结束后，自动删除临时文件。

![跨网盘账号转存：按链接来源匹配目标账号](docs/screenshots/transfer.png)

上图选了 2 条百度链接和 2 条夸克链接。跨盘转存时，百度账号「晴岛二店」只接收 2 条夸克链接，UC、迅雷和移动各接收 4 条，共 **14 个任务**。

### 传输任务

可以按网盘、任务类型、状态和批次筛选，查看传输进度和保存目录。点击「重试失败项」只处理本批次失败的任务。文件已经上传、分享失败时，只重新生成链接。

![传输任务：查看来源网盘、目标账号和传输进度](docs/screenshots/tasks.png)

### 分享管理与统计

- **合并和拆分**：把一张卡片拖到另一张上即可合并。拆分时可以单独移出一条链接，也可以选择「全部拆分」。
- **批量补链**：检测分享有效性，勾选失效的链接，重新分享对应的原文件。
- **数据统计**：查看每条链接的下载、转存和浏览次数，按下载量或转存量排序。
- **复制与导出**：复制和导出 TXT 只保留链接和提取码。导出 CSV 会一并保留账号、文件路径和统计数据。

## 网盘支持

| 网盘 | 文件管理 | 批量上传 | 链接转存 | 搜索范围 | 创建分享 | 分享统计 |
| --- | :---: | :---: | :---: | :---: | :---: | :---: |
| 百度网盘 | ✓ | ✓ | ✓ | 全盘 | ✓ | ✓ |
| 夸克网盘 | ✓ | ✓ | ✓ | 全盘 | ✓ | ✓ |
| UC 网盘 | ✓ | ✓ | ✓ | 全盘 | ✓ | ✓ |
| 迅雷云盘 | ✓ | ✓ | ✓ | 全盘 | ✓ | 暂无 |
| 中国移动云盘 | ✓ | ✓ | ✓ | 当前目录 | 暂无 | 暂无 |

## 下载安装

1. 打开 [Releases](https://github.com/tswawa/PanNest/releases/latest)，下载 `PanNest-版本号-win-x64.zip`。
2. 解压到本地，双击 `PanNest.exe` 运行，免安装。
3. 首次打开选择网盘，扫码登录。添加其他账号时，进入左下角「账号管理 → 登录网盘」。

## 本地开发

使用 Electron、Vue 3、TypeScript 和 SQLite。开发环境为 Windows x64、Node.js 24。

```sh
npm --prefix app ci
npm --prefix app run build
npm --prefix app run desktop
```

执行 `npm --prefix app run package` 打包，生成的免安装版在 `release` 目录。

## 交流与建议

- GitHub 项目地址：[https://github.com/tswawa/PanNest](https://github.com/tswawa/PanNest)
- 问题反馈：[GitHub Issues](https://github.com/tswawa/PanNest/issues)
- QQ 电子商务交流群：**1125134674**，互相交流学习。
