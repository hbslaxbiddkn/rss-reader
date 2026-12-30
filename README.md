# RSS阅读器（Windows 桌面端 + Android APK + iOS IPA）

跨平台聚合资讯与自定义 RSS 阅读应用，支持**分组新闻浏览、自定义 RSS/Atom 订阅源、自定义分组、双层分组收藏、整组离线图文缓存、Markdown/HTML ZIP 导出、JSON 配置备份**。

## 平台与构建产物

- **Windows 桌面客户端（Tauri 2 + Rust + 内嵌 SQLite）**：
  `release/RSS阅读器.exe`（独立运行，数据存储于 `%APPDATA%\rss-reader\data`）
- **Android 客户端（Capacitor 8 + CapacitorHttp + IndexedDB，包名 `com.rssreader.app`）**：
  `release/RSS阅读器-android.apk`（独立运行，支持分组浏览、自定义 RSS、分组收藏、离线图文缓存及系统分享导出 ZIP/JSON）
- **iOS 客户端（Capacitor 8 + SwiftPM + GitHub Actions 云打包，最低支持 iOS 15.0+，Bundle ID `com.rssreader.app`）**：
  通过 `.github/workflows/build-ios-ipa.yml` 在 macOS runner 产出未签名 `RSSReader-ios-unsigned.ipa`，可通过 Sideloadly 或 AltStore 签名安装至 iOS 设备。

## 常用开发与打包命令

```powershell
# 开发调试（Vite + 本地后端）
npm.cmd run dev

# 类型检查、编译与测试
npm.cmd run typecheck
npm.cmd run build
npm.cmd test

# 构建 Windows Tauri 桌面客户端
npm.cmd run pack:win:tauri

# 同步前端到 Android 工程并编译 APK
npm.cmd run android:sync
cd android
.\gradlew.bat assembleDebug --no-daemon

# 同步前端到 iOS 工程（编译由 GitHub Actions 完成）
npm.cmd run ios:sync
```

## iOS 云端构建与安装

1. 在 GitHub 仓库打开 **Actions -> Build iOS Unsigned IPA -> Run workflow**（或向 `main` 分支推送代码自动触发）。
2. 构建完成后在页面底部 **Artifacts** 下载 `RSSReader-ios-unsigned.zip` 并解压得到 `RSSReader-ios-unsigned.ipa`。
3. 使用 **Sideloadly** 或 **AltStore** 将 `.ipa` 签名安装到 iOS 设备。
4. 首次打开前在设备前往 **设置 -> 通用 -> VPN与设备管理** 信任开发者证书；如系统提示，开启 **设置 -> 隐私与安全性 -> 开发者模式**。

## ADB 安装 Android APK

```powershell
adb install -r release\RSS阅读器-android.apk
```
