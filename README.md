# LinkZ iOS 全自动侧载流水线

把「桌面记账网页 → 真正的 iOS App」做成一条**每 6 天自动跑、无人值守**的链路。

```
┌ 你的桌面网页（LinkZ 记账站）
│      ↓ 复制进仓库 web/
├ GitHub 仓库（lkz-666/linkz-ios-build，私有）
│    ├── linkz-ios/          壳工程（Swift + Z 字标图标 + 启动屏）
│    ├── web/                记账网页快照
│    └── .github/workflows/linkz-ios.yml
│            ↓ 每 6 天自动触发（cron: 0 9 */6 * *，UTC）
├ GitHub Actions（macOS runner）
│    └── 生成 LinkZ-unsigned.ipa（未签名）+ 网页快照制品
│            ↓
└ 本机 Windows（Sideloadly + 计划任务）
     └── 每天 09:30 自动拉最新 IPA → Sideloadly 用免费 Apple ID 重签 → 装到手机
         （Sideloadly 后台守护进程到期前自动续签，日常零操作）
```

## 一、仓库侧（已完成）

| 路径 | 说明 |
| --- | --- |
| `linkz-ios/LinkZ/` | 壳工程源码：WKWebView 加载线上站点（带 sharecode）、加载进度条、失败重试、下拉刷新、外部链接跳系统浏览器 |
| `linkz-ios/LinkZ/Assets.xcassets/` | AppIcon（满幅不透明 1024，App Store 不接受透明/圆角） |
| `linkz-ios/LinkZ/Base.lproj/LaunchScreen.storyboard` | 深蓝底 + 青绿 LinkZ 启动屏 |
| `linkz-ios/LinkZ/Info.plist` | 相机 / 麦克风 / 相册权限文案，竖屏、深色模式 |
| `linkz-ios/project.yml` | XcodeGen 工程定义（CI 里自动生成 .xcodeproj） |
| `web/` | 桌面记账网页快照（linkz.html / echarts / 云同步脚本 / PWA 图标） |
| `.github/workflows/linkz-ios.yml` | 打包流水线：`schedule: 0 9 */6 * *` + `workflow_dispatch` |

CI 产物：**未签名 IPA**（`LinkZ-unsigned.ipa`）——因为免费 Apple ID 的签名只能在你本机用 Sideloadly 完成。

## 二、本机侧（一次性准备 + 之后全自动）

一次性（需要你本人操作）：

1. **装 iTunes（网页版，非 Microsoft Store 版）** —— 提供 Apple 手机驱动，Sideloadly 必需。
2. **手机用数据线连电脑**，弹出「信任此电脑」→ 信任；iPhone 上开启「设置 → 隐私与安全性 → 开发者模式」。
3. **Sideloadly 里填 Apple ID + App 专用密码**（在 appleid.apple.com 生成 App 专用密码），并勾选 **Save Credentials / Auto Refresh**，之后才能无人值守续签。
4. **把 GitHub PAT 存到** `C:\Users\Lenovo\linkz-token.txt`（权限 `repo` + `workflow`），供自动拉取制品用。

装好后注册计划任务（管理员 PowerShell 执行一次）：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\register-scheduled-task.ps1
```

之后：CI 每 6 天出新 IPA → 本机每天 09:30 自动拉取并重签安装 → Sideloadly 守护进程到期前自动续签。

## 三、脚本

| 文件 | 作用 |
| --- | --- |
| `scripts/auto-install.ps1` | 查最近成功构建 → 下载制品 → 解压出 IPA → 启动 Sideloadly 并尝试自动点 Start |
| `scripts/register-scheduled-task.ps1` | 注册每天 09:30 + 开机触发的计划任务 |
| `../push-to-github.js` | 用 GitHub API 把本目录推送到仓库并触发 workflow |

## 四、注意事项

- 免费 Apple ID 签名的 App **7 天有效**；Sideloadly 守护进程会自动续签，但电脑必须开机且与手机同一网络（Wi-Fi 侧载）。
- 同一部手机用免费账号最多同时装 3 个自签 App、每周最多 10 个 App ID。
- 第一次安装后，手机上还需去「设置 → 通用 → VPN 与设备管理」信任一次开发者证书。
- App 内是独立的 WebView 存储，第一次进去要在「设置」里重新填一次 API Key / 登录云同步；之后与网页端通过云端同步。
