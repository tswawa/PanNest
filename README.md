<div align="center">

<img src="app/public/pannest.png" alt="PanNest" width="104">

# PanNest

多账号网盘管理工作台

[![Release](https://img.shields.io/github/v/release/tswawa/PanNest?label=release)](https://github.com/tswawa/PanNest/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/tswawa/PanNest/total?label=downloads)](https://github.com/tswawa/PanNest/releases)
[![Windows 和 macOS](https://img.shields.io/badge/Windows%20%7C%20macOS-0078d4)](https://github.com/tswawa/PanNest/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**[下载 Windows / macOS 版](https://github.com/tswawa/PanNest/releases/latest)** · [使用说明](#使用说明) · [问题反馈](https://github.com/tswawa/PanNest/issues)

</div>

![PanNest 分享仓库](docs/screenshots/library.png)

PanNest 可以把同一批文件传到多个网盘，也可以把分享链接转存到其他账号。不同网盘的链接可以放在一张卡片里，单独复制或连同提取码一起复制。

## 使用说明

从 [Releases](https://github.com/tswawa/PanNest/releases/latest) 下载对应版本。

- **Windows x64** 下载 `PanNest-版本号-win-x64.zip`，解压后双击 `PanNest.exe`。
- **Mac** 在「关于本机」里查看芯片。Apple 芯片选 `mac-arm64.dmg`，Intel 处理器选 `mac-x64.dmg`。打开磁盘映像，把 PanNest 拖入「应用程序」。

Mac 版使用本地签名，未经 Apple 公证。如果首次打开时被系统拦截，请核对下载来源和 SHA-256，再按 [Apple 的说明](https://support.apple.com/zh-cn/102445) 操作。

首次打开时扫码登录，其他账号从左下角「账号管理」添加。Mac 版的数据保存在 `~/Library/Application Support/PanNest/`，可从「文件」菜单打开导出文件夹。

### 批量上传

打开「传输任务 → 批量转存 → 本机文件」，拖入文件或文件夹。每个账号分别设置保存目录、提取码和有效期，下次打开沿用上次的选择。

| 选项 | 作用 |
| --- | --- |
| 合并到一个批次文件夹 | 在网盘里把这批文件放进同一个目录，按文件夹分享 |
| 自动分享 | 上传或转存完成后，由目标账号生成分享链接 |
| 自动合并 | 在分享仓库里把这批链接放进同一张卡片，不移动文件 |

### 链接转存

不同网盘的链接可以混在一起粘贴，也可以从 TXT、CSV 或分享仓库导入。勾选目标账号后，按钮上会显示实际任务数。

- **单网盘账号转存**：直接存到同一平台的其他账号。
- **跨网盘账号转存**：先下载到本机，再上传到其他网盘。所有目标完成传输后，立即删除临时文件。

![为不同账号选择转存目录](docs/screenshots/transfer.png)

### 分享仓库

把一张卡片拖到另一张上即可合并。卡片菜单里可以移出单条链接，也可以全部拆分。

- **补链**：点击「检测有效性」，勾选失效链接后批量重新分享。
- **统计**：同步各网盘返回的下载、转存和浏览次数。某次只更新了浏览量，已有的下载和转存次数会保留。
- **导出**：TXT 每条链接下方是提取码，条目间空一行。CSV 另附账号、文件路径和统计数据。

### 账号与文件

支持百度网盘、夸克网盘、UC 网盘、迅雷云盘和中国移动云盘。同一平台可登录多个账号。点击账号卡片切换文件列表，切到「全盘」可跨账号搜索。

| 账号管理 | 文件管理 |
| :---: | :---: |
| ![账号管理](docs/screenshots/accounts.png) | ![文件管理](docs/screenshots/files.png) |

### 传输任务

按网盘、批次或状态筛选任务。「全部停止」立即停止当前列表中进行和排队的任务。「清除记录」只移除已结束的记录，文件和分享链接保留。

![上传、转存和分享记录](docs/screenshots/tasks.png)

## 本地开发

Windows x64 / macOS · Node.js 24 · Electron · Vue 3 · TypeScript · SQLite

```sh
npm --prefix app ci
npm --prefix app run build
npm --prefix app run desktop
```

运行 `npm --prefix app run package` 在 `release/` 生成当前系统的安装包。Mac 版按 Node.js 的架构构建，Apple 芯片和 Intel 各有一份 DMG。

## 许可证

PanNest 采用 MIT 许可证。Copyright © 2026 tswawa.

## 交流与建议

- 项目地址：[https://github.com/tswawa/PanNest](https://github.com/tswawa/PanNest)
- 问题反馈：[GitHub Issues](https://github.com/tswawa/PanNest/issues)
- QQ 电子商务交流群：**1125134674**，互相交流学习。

<!-- github-only -->

## 🧋 支持项目

如果这个项目对你有所帮助，欢迎请作者喝杯奶茶。

付款时请备注项目名。想在下方的致谢名单里留名，可以顺手写上昵称。

<p>
  <img src="docs/support/wechat.png" alt="微信支付二维码" width="168">
  <img src="docs/support/alipay.png" alt="支付宝二维码" width="168">
</p>

<details>
<summary>❤️ 致谢名单</summary>

| 日期 | 昵称 | 赞赏金额 |
| :---: | :---: | :---: |

</details>
