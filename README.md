# dsh-jdxb · 节点小宝远程访问插件

[English README](README.en.md) · [Android 客户端](https://github.com/daominwang/dsh-jdxb-remote-app) · [架构说明](docs/architecture.md)

`dsh-jdxb` 是一个给 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai) 使用的**单主人私有远程访问插件**。它把运行在电脑上的 DSH Web 服务经自有访问密钥和签名会话，暴露到插件唯一受控的入站入口，让你可以从手机或其他电脑继续使用这台电脑上的 DSH。

> **项目状态：实验性预览版，已发布到 npm（[`dsh-jdxb`](https://www.npmjs.com/package/dsh-jdxb)，`beta` 标签）。** 本仓库基于 MIT 许可的上游 [dsh-uumit-remote](https://github.com/uumit-ai/dsh-uumit-remote) 改造，以节点小宝（原内部代号 JDXB）作为默认远程访问方式；npm 包名与内部配置键仍为 `dsh-jdxb` / `jdxb` 以保证兼容。请阅读[安全模型](#安全模型)和[已知限制](#已知限制)后再部署。

## 它做什么

- **单主人、私有**：只有一个高熵访问密钥，不提供多用户、邀请、按人授权或公开访问。持有访问密钥即拥有这台 DSH 的完整远程操作权限。
- **两种入站模式**
  - `loopback`（默认）：只监听 `127.0.0.1:<ingressPort>`，由你在外部网关或映射层提供 HTTPS。
  - `jdxb-mesh`（显式启用）：绑定 `0.0.0.0:<ingressPort>`，用于通过节点小宝虚拟组网私网 IP（`100.64.0.0/10`）访问，不需要把入口直接映射到公网。
- **插件详情页管理**：在本机 DSH 的插件详情页查看、复制完整登录地址，设置或随机生成访问密钥，以及修改监听端口。
- **不再默认依赖 UUMit**：默认模式不连接 UUMit 控制面、不加载 frp、不提供旧的配对/邀请/授权界面，也不在插件代码中硬编码组网 IP。
- **纯 JavaScript、零运行时依赖**：只需要 Node.js 与兼容的 DSH 宿主，无需安装依赖或构建即可加载。

> 节点小宝只是你自备的虚拟组网或端口映射通道。本插件不调用任何节点小宝 API，也不需要节点小宝的 AppKey/Token；项目与 DeepSeek、UUMit、节点小宝均无官方关联或背书。

## 工作原理

```text
手机 / 其他电脑（浏览器或 Android App）
  │  经 HTTPS 外部映射，或经节点小宝虚拟组网 HTTP
  ▼
JdxbCarrier（src/carrier/jdxb）
  │  Node http.Server；loopback 模式仅 127.0.0.1，mesh 模式为 0.0.0.0
  ▼
JdxbIngress（src/ingress/jdxb）
  │  访问密钥 → 签名会话 Cookie；只有 /__jdxb/login 与 /__jdxb/session 可在未认证时访问
  │  移除远端伪造的转发与身份头；认证后由 Proxy gate 校验 Origin
  ▼
原 LoopbackProxy + InnerAuth + gate（src/proxy）
  │  使用 DSH 自己的内部凭据访问本机 DSH
  ▼
本机 DSH Web origin（仅回环）
```

更详细的模块边界见 [docs/architecture.md](docs/architecture.md)。

## 环境要求

| 项目 | 要求 |
| --- | --- |
| Node.js | `^22.19.0 || >=24.0.0`（与 `package.json` 的 `engines` 一致） |
| DSH | 声明 `>=0.2.1-rc.2`；访问密钥/入口端口详情页依赖 DSH 0.3 的 `configForms`、`configEditor` 等能力，旧宿主会 fail-closed |
| 网络 | loopback 模式需要你自行提供指向本机回环端口的 HTTPS 入口；mesh 模式需要设备已加入同一节点小宝私有网络 |
| 构建 | 无构建步骤、无 `dependencies` / `devDependencies` |

## 安装

本插件已发布到 npm（包名 `dsh-jdxb`，当前预览版可通过 `beta` 标签获取）。推荐在 DSH 桌面端插件管理界面搜索并安装 `dsh-jdxb`；也可以从源码本地安装。不同 DSH 版本的插件命令可能不同，以下均为示例，请以你的 DSH 文档或插件管理界面为准。

```bash
# 示例：安装 npm 上的预览版
dsh plugin --profile web add dsh-jdxb@beta

# 或从源码本地安装：先获取仓库，再把工作树以本地路径链接进 web profile
git clone https://github.com/daominwang/dsh-jdxb-remote.git
cd dsh-jdxb-remote
dsh plugin --profile web add link:<本仓库的绝对路径>
# 重启 dsh web，或在桌面端重载插件
```

DSH 桌面端可以通过官方插件管理界面安装 npm 包，也可以选择本地目录。包内 [cordis.patch.yml](cordis.patch.yml) 只插入本插件并设置 `mode: jdxb`。

## 快速开始

1. **选择入口模式并准备网络**

   **A. loopback（默认）**：先用你的外部 HTTPS 网关/反向代理把公网地址指向本机 `127.0.0.1:<ingressPort>`。插件本身不终止 TLS。

   **B. jdxb-mesh（虚拟组网）**：在电脑和手机安装节点小宝、登录同一账号并加入同一私有网络，然后显式启用 mesh 模式。

2. **配置本机入口**（把尖括号内容替换为你自己的值，不要提交真实密钥或地址）

   可以在 DSH profile 的插件配置中设置（id 沿用上游的 `uumit-remote`）：

   ```yaml
   - id: uumit-remote
     name: 'dsh-jdxb'
     config:
       mode: jdxb
       jdxb:
         # loopback 示例：network: loopback, ingressHost: 127.0.0.1
         network: jdxb-mesh
         ingressHost: '0.0.0.0'
         ingressPort: 18443
         publicUrl: 'http://<你的电脑组网IP>:18443'
         sessionTtlSec: 43200
   ```

   也可以用环境变量提供同名配置（非空环境变量优先）：`JDXB_NETWORK`、`JDXB_INGRESS_HOST`、`JDXB_INGRESS_PORT`、`JDXB_PUBLIC_URL`、`JDXB_SESSION_TTL_SEC`。其中 `JDXB_INGRESS_PORT` 或 `JDXB_PUBLIC_URL` 非空时，详情页的入口端口设置变为只读，运行时忽略页面里的修改。

   - `ingressPort` 必须是固定非零端口才能对外提供服务；代码缺省值 `0` 仅用于测试临时端口。
   - `publicUrl` 必须等于浏览器实际访问的 origin：`https://` 外部域名，或仅 `jdxb-mesh` 下允许的 `http://<100.64.0.0/10 规范 IPv4>:<同端口>`。不能填 DSH 桌面自身的回环地址。

3. **打开本机 DSH 的插件详情页**
   在「插件 → 节点小宝远程访问（`dsh-jdxb`）」中查看实际生效的入口与完整登录地址（`publicUrl + /__jdxb/login`）。新装且完全没有任何密钥来源时，插件会生成高熵随机访问密钥并经 DSH 配置持久化；也可以手工填写或点击“随机生成”。远程页面只用于输入访问密钥登录，不能读取密钥或修改入口。

4. **远程登录**
   在手机或其他电脑打开详情页展示的完整登录地址，输入访问密钥。会话默认 12 小时；清除浏览器/App 的 Cookie 或轮换密钥后需重新登录（服务端不提供远程注销所有会话的端点）。

## 访问密钥与入口端口

- **密钥来源优先级**：非空托管字段 `jdxb.managedAccessSecret` > 非空环境变量 `JDXB_ACCESS_SECRET` > 非空 `JDXB_ACCESS_SECRET_FILE` > 配置 `accessSecretFile` > 内联 `accessSecret`。已有来源即使非法也 fail-closed，不会自动补发。
- **密钥强度**：至少 32 个 Unicode 码点、不含空白/控制字符、至少 8 种不同字符、Shannon 熵不低于 100 bit。随机生成为 32 字节 CSPRNG 的 64 位小写十六进制。
- **落盘位置**：托管密钥由 DSH `configEditor` 写入当前活动 profile 的 Cordis YAML（字段 `jdxb.managedAccessSecret`），**明文存储**，依赖你的用户目录权限保护。不要同步、提交或分享 profile 配置。
- **轮换**：在详情页保存新密钥后立即原地生效，旧密钥与旧签名会话在下一次请求时失效；不保证立即切断已经建立且持续活跃的 WebSocket/长连接。
- **端口修改**：详情页只接受十进制 `1..65535`，一次原子保存会同步 `ingressPort` 与同 scheme/host、仅换端口的 `publicUrl`，宿主停旧 listener 后按新端口重建。端口占用时 fail-closed，不换随机端口、不回退、不自动重试；释放占用后对同一端口再次点击保存即可触发一次受控重试。

详见 [docs/access-key.md](docs/access-key.md) 与 [docs/ingress-port.md](docs/ingress-port.md)。

## 配置参考

| 配置项（`jdxb.*`） | 环境变量 | 默认 | 说明 |
| --- | --- | --- | --- |
| `network` | `JDXB_NETWORK` | `loopback` | 仅 `loopback` 或 `jdxb-mesh` |
| `ingressHost` | `JDXB_INGRESS_HOST` | loopback 为 `127.0.0.1`；mesh 缺省 `0.0.0.0` | loopback 只接受字面量 `127.0.0.1`；mesh 接受 `0.0.0.0` 或 `127.0.0.1` |
| `ingressPort` | `JDXB_INGRESS_PORT` | 代码默认 `0`（临时端口，仅测试/兼容） | 启动 schema 为整数 `0..65535`；对外使用请固定为 `1..65535` |
| `publicUrl` | `JDXB_PUBLIC_URL` | 无（启用 ingress 时必填） | 浏览器实际访问的 origin；禁止 userinfo、query、hash、路径；`http://` 仅限回环或 mesh 私网 IPv4 |
| `sessionTtlSec` | `JDXB_SESSION_TTL_SEC` | `43200` | 会话与 Cookie 有效期，整数 `1..2592000` 秒 |
| `managedAccessSecret` | — | 新装无任何来源时自动生成 | 详情页管理的访问密钥；不要手工写入文档或日志 |
| `accessSecret` | `JDXB_ACCESS_SECRET` | 无 | 兼容旧来源，不推荐内联或放环境变量 |
| `accessSecretFile` | `JDXB_ACCESS_SECRET_FILE` | 无 | 兼容旧文件来源；POSIX 要求 `0600` 等仅主人可读权限，Windows 仅接受普通文件、未验证 ACL 强度 |

未列出的普通未知 `jdxb` 键目前被忽略；与权限相关的键（如 `mode`、`tier`、`visibility`、`allowPublic`）只接受缺省或 `private`，其他值或相关环境变量会被拒绝。旧的 UUMit/frp 配置（`apiBase`、`serviceName`、`autoConnect`、`UUMIT_*` 等）不属于默认节点小宝模式。

## 安全模型

- **访问控制**：单主人私有。未认证请求不能进入代理或 DSH；登录成功返回 `HttpOnly; SameSite=Strict; Path=/` 的签名会话 Cookie（HTTPS 下加 `Secure`，mesh 的 HTTP 下不加，因为浏览器不会通过 HTTP 发送 Secure Cookie）。
- **入口面最小化**：只有登录页与 `POST /__jdxb/session` 未认证可达。远端传入的 `x-uumit-*`、`Forwarded`、`X-Forwarded-*`、`X-Real-IP`、`Via`、`Proxy-*` 等头会被移除；认证后仅合成单值 `private/owner` 兼容元数据，且不把远端 Cookie/身份送给 DSH。
- **DSH 内部凭据不下发**：代理仍使用 DSH 自己的内部凭据访问回环 DSH；远程浏览器只持有插件签发的会话 Cookie。
- **状态与密钥不回显给远程**：`/jdxb-remote/api/status`、`/jdxb-remote/api/access-key` 等本机管理接口仅本机主人可读且 `no-store`；经远程 ingress 访问返回 403/401。
- **loopback 默认最严格**：载体只绑定 `127.0.0.1`；HTTP 仅允许回环主机，公网映射应使用 HTTPS。
- **mesh 是显式放宽，请理解代价**：`jdxb-mesh` 绑定 `0.0.0.0` 时 listener 在所有本地接口可见，而不只虚拟网卡；明文 HTTP 下访问密钥与 Cookie 在插件监听段不加密，机密性依赖节点小宝私有网络的链路与成员可信。建议用系统防火墙把入口端口限制为仅虚拟组网来源，不要在不可信共享组网或公共网络使用，也不要把 `http://` listener 直接暴露公网。
- **失败关闭**：配置非法、宿主能力不足或端口占用时不降级为无鉴权，不回退到 UUMit/frp，不保证自动重试。
- **legacy 模式**：只有显式 `mode: uumit` 才会加载上游旧控制面、旧代理与旧 UI，可能读取旧凭据并联网。它不属于默认行为，未针对本改造验证，不建议新部署使用。

## 已知限制

- **实验性预览版**：API、配置和文档可能变化，按现状提供、不附带任何保证。
- **真实外部环境需自行验收**：仓库的自动化以本地回环、模拟网关和独立进程测试为主，不构成对节点小宝公网映射、DNS、TLS、真实手机到端到端链路的验证。请在自己的网络环境中实测。
- **上游已知缺陷 DEFECT-JDXB-UPSTREAM-01**：DSH 已发出响应头后中途断连时，复用的原 `LoopbackProxy` 不会及时销毁下游响应，客户端可能挂起到自身超时；后续新请求仍正常。这是上游既有行为，本改造未修复。
- **仅单主人**：不支持多用户、邀请、按人授权、按成员撤销；访问密钥等同于主人全部权限。轮换后不强制立即断开活跃长连接。
- **不提供 TLS 终止**：HTTPS 由你的外部网关负责；mesh HTTP 不要在不可信网络使用。
- **配置落盘为明文**：`managedAccessSecret` 位于用户 profile 的 YAML 中，不是加密保险箱；请保护好本机账户与配置目录。Windows 下秘密文件的 ACL 强度未验证。
- **旧来源兼容**：文件/环境变量/内联密钥不会被自动迁移或覆盖；托管字段一旦存在即优先。
- **Android App 为独立项目**：见 [dsh-jdxb-remote-app](https://github.com/daominwang/dsh-jdxb-remote-app)，其签名发行包只在该仓库的 GitHub Releases 分发。

## 开发与测试

需要 Node.js 22.19+ 或 24+。测试只依赖 Node 内置模块：

```bash
npm test                 # 单元/集成测试
npm run test:jdxb        # 节点小宝独立子进程端到端测试
npm run selfcheck:jdxb   # 本地模拟链路自检
node scripts/check-compat.mjs
```

`npm run test:frps` 是上游 legacy frp 协议的可选用例，需要外部 frps 二进制。建议在 Node.js 22.19 与 24 上分别运行主测试、兼容检查和 `npm pack --dry-run`；公开仓库不分发 CI/工作流配置。本地测试全部通过不等于真实公网/真实设备已验收。

## 许可与署名

本项目基于 [dsh-uumit-remote](https://github.com/uumit-ai/dsh-uumit-remote)（Copyright © 2026 UUMit，MIT License）修改，保留上游 MIT 许可与版权声明，详见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。Android 客户端是独立仓库、独立版本与独立许可文件。