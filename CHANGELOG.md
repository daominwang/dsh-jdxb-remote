# Changelog

本文件记录 `dsh-jdxb` 公开预览版的重要变更。版本号仍在很大程度上沿用上游；本项目已发布 npm 预览版（npm 当前 `0.1.0-beta.10`；本次 GitHub 发布 `0.1.0`）。Android 客户端有独立仓库和独立变更记录。

## 公开预览版

### 0.1.0
- 登录限速：退避期内仍允许使用正确访问密钥登录并复位计数；在读取请求体前同步登记登录尝试，收紧并发请求下的限速窗口。
- 入口与管理加固：监听端口与 `publicUrl` 端口不一致时告警；动态分发管理连接方法；缺少托管密钥且无法持久化时直接 fail-closed；读取秘密文件时使用 `O_NOFOLLOW`。

### 默认节点小宝单主人远程访问
- 新增 `JdxbCarrier` 与 `JdxbIngress`，默认 `mode: jdxb` 只经唯一受控入口访问 DSH；不加载 UUMit 控制面、frp 或旧分享/配对 UI。
- 新增显式 `jdxb-mesh` 虚拟组网模式：允许绑定 `0.0.0.0` 与 `100.64.0.0/10` 私网 `http://` origin；默认 `loopback` 仍只绑定 `127.0.0.1`。
- 访问密钥采用来源优先级、强度校验与 fail-closed；默认路径不硬编码任何组网 IP 或真实入口地址。

### 详情页设置
- 访问密钥：在插件详情页查看（默认掩码）、手工填写、随机生成并立即保存；新装无任何来源时经 DSH `configEditor` 自动生成并持久化；轮换后旧密钥/旧会话失效。
- 远程访问入口：展示并复制实际生效的完整登录地址；支持手动保存 `1..65535` 端口，原子同步 `ingressPort` 与 `publicUrl`、重建 listener；端口占用时 fail-closed，释放后支持受控同值重试。
- 环境变量 `JDXB_INGRESS_PORT` / `JDXB_PUBLIC_URL` 覆盖时对应详情页设置只读。

### 品牌显示名称调整
- 面向用户的显示名称由内部代号 JDXB 调整为软件名称**节点小宝**：README、文档、插件详情页标题、本机状态页与运行日志统一使用新名称。
- npm 包名 `dsh-jdxb`、配置键 `jdxb.*`、环境变量 `JDXB_*`、登录路径 `/__jdxb/*`、错误码与内部模块名保持不变，以保证既有安装、配置与脚本兼容。
- npm 上已发布的 `0.1.0-beta.9` 为改名前的版本；`0.1.0-beta.10` 已发布本次节点小宝品牌改名内容。

### 项目拆分与公开整理
- Android 客户端拆分为独立仓库 [dsh-jdxb-remote-app](https://github.com/daominwang/dsh-jdxb-remote-app)，插件仓库不再包含 App 源码或 APK。
- 重写公开 README/文档，移除内部验收日志、个人路径、真实组网地址与过时截图；保留上游 UUMit 的 MIT 许可与版权声明并补充署名。

## 上游历史

`0.1.0-beta.0` 至 `0.1.0-beta.9` 的变更来自上游 [dsh-uumit-remote](https://github.com/uumit-ai/dsh-uumit-remote)。本仓库为公开预览版重建了干净历史，不再随仓库分发上游逐版本日志。