# Codeck iOS App 安装与在线升级指南

Codeck iOS 是基于纯原生 **SwiftUI** 构建的轻量级客户端（iOS 17+，单 Target，仅占 **1 个 App ID**），专为无 Mac 场景优化：通过 GitHub Actions 云端 macOS 自动编译 `.ipa`，并自动发布 **SideStore / AltStore 在线更新源**。

## 核心功能

- **Unified Inbox（统一收件箱）**：集中展示待回答问题、权限/风控审批、Proposed Task（支持一键「批准并派工」或临场调整目标）、夜间复盘提案，以及按状态排序的全局会话动态。
- **原生 Remote 对话**：实时 `/agent` WebSocket 流、Markdown 排版与一键复制、折叠式工具/思考/文件改动卡片、原生相册/文件上传、Apple 语音听写、以及一键打开内置完整终端。
- **工作台（Workstation）**：管理 Bots、启停/立即运行 Automations、站内阅读 Published Pages 并通过系统分享面板发送 7 天安全分享链接。
- **安全与体验**：Keychain 存储 Owner Token、自签 TLS 证书 SHA-256 指纹首次核对信任（无需安装系统描述文件）、Face ID / 设备密码锁、深浅外观切换、本地待办通知。
- **在线升级中心**：App 内自动对比服务端 `/api/mobile/release` 与最新 GitHub Release，发现新版本后直接提醒并一键跳至 SideStore / AltStore / IPA 更新。

---

## 安装方式（无需 Mac）

### 方式一：SideStore（强烈推荐 · 支持手机直接在线升级 + Wi-Fi 自动续签）

适合所有未越狱 iPhone，使用普通免费 Apple ID 即可。首次配对后**再也不需要连电脑**，后续升级只需在手机上点一下 **Update**。

1. **在 iPhone 安装 SideStore**（仅首次需要一台 Windows 或 Linux 电脑 + 数据线）：
   - 按官网指引 <https://sidestore.io/> 安装 SideStore 并完成一次 pairing file 配对，同时安装 StosVPN / WireGuard 本地回环。
2. **添加 Codeck 在线更新源**（二选一）：
   - 用 iPhone Safari 打开你的 Codeck 安装页：`https://<你的Codeck地址>/ios/install`，点击 **「添加到 SideStore」**；
   - 或在 SideStore 的 **Sources → ＋** 手动粘贴在线更新源地址：
     ```text
     https://github.com/prak9/codeck/releases/latest/download/altstore-source.json
     ```
3. 在 SideStore 的 **Browse** 中找到 **Codeck**，点 **GET** 即可自动签名并安装（仅占用 1 个 App ID）。
4. **后续在线升级**：
   - 每次仓库推送新 `ios-v*` 标签（或在 GitHub Actions 手动点 `Run workflow`）后，约 2 分钟即自动出包并刷新更新源。
   - 打开 Codeck App，在 **Inbox 顶部横幅** 或 **设置 → 在线升级** 看到新版本提示；打开 SideStore 点 **Update** 即可直接覆盖在线升级，钥匙串里的服务器地址和令牌全部保留。

### 方式二：TrollStore（巨魔商店 · 永久免签，适合兼容系统版本）

1. 在 iPhone Safari 打开最新 IPA 下载地址：
   ```text
   https://github.com/prak9/codeck/releases/latest/download/Codeck.ipa
   ```
   （或打开 `https://<你的Codeck地址>/ios/install` 点「直接下载 .ipa」）。
2. 下载完成后点右上角分享图标 → 选择 **TrollStore** 安装。
3. 升级时直接下载新版 `.ipa` 覆盖安装即可。

### 方式三：第三方签名工具（ESign / Feather / Sideloadly / 个人证书）

- 从上述 `Codeck.ipa` 链接下载云端构建好的安装包，导入 ESign / Feather（或电脑端 Sideloadly）签名安装；如果使用自签/企业证书，也可在 ESign / Feather 中直接添加上述 `altstore-source.json` 作为软件源实现应用内一键更新。

---

## 首次连接 Codeck 服务器

1. 打开手机上的 **Codeck** App。
2. 填入你的服务器 HTTPS 地址（例如 `https://192.168.1.10:4310` 或公网反代域名）和启动日志中的 **Owner 访问令牌**。
3. 如果服务器使用 `~/.codeck` 自动生成的自签名 TLS 证书，App 会弹出证书 **SHA-256 指纹** 确认框——核对无误后点 **「信任并连接」**，指纹将安全固定在本机钥匙串中。

---

## 发布新版本（触发在线升级）

在仓库根目录推送一个新的 `ios-v*` 标签，GitHub Actions 会自动在 `macos-15` 上编译打包并更新 GitHub Release 与 `altstore-source.json`：

```bash
git tag ios-v1.0.1
git push origin ios-v1.0.1
```

也可以直接在 GitHub 网页进入 **Actions → Build & Release Codeck iOS → Run workflow** 手动输入版本号触发发版。
