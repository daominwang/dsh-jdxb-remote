# 架构说明

本文面向想阅读、修改或审计 `dsh-jdxb` 的开发者，只描述当前公开代码的结构与安全边界。

## 1. 分层

```text
DSH 宿主（Cordis 插件）
  index.js / client.js          插件注册、配置、宿主能力探测、本机详情页 UI
        │
src/carrier/jdxb/               JdxbCarrier：唯一的入站 http.Server 与配置校验
        │
src/ingress/jdxb/               JdxbIngress：登录、会话、头部清洗（Origin 由下游 proxy gate 校验）
        │
src/proxy/ + src/control/       上游复用的 LoopbackProxy、InnerAuth、gate、设备存储
        │
ctx.webServer.getOrigin()       本机 DSH Web origin（仅回环）
```

默认 `mode: 'jdxb'` 只装配上述链路。`src/frp/**`、`src/tunnel.js`、`src/agent.js` 等上游 UUMit/frp 代码只在显式 `mode: 'uumit'` 的 legacy 路径中使用。

## 2. 模块职责

| 路径 | 职责 |
| --- | --- |
| `index.js` | DSH 插件入口：解析配置，探测宿主能力；加载时仅注册本插件与本机管理路由；激活后启动 carrier/ingress；处理访问密钥持久化与入口端口热重建 |
| `client.js` | DSH 客户端模块：只在插件启用时注册详情页配置槽位，渲染访问密钥与入口端口设置 |
| `src/carrier/jdxb/config.js` | `loopback` / `jdxb-mesh` 的 host、port、origin 校验与默认值；fail-closed |
| `src/carrier/jdxb/carrier.js` | 创建并拥有 `http.Server` listener；生命周期与快照；不解析业务请求 |
| `src/ingress/jdxb/config.js` | ingress 公共 origin、Cookie 安全属性、TTL 等配置 |
| `src/ingress/jdxb/session.js` | 访问密钥派生的签名会话签发与校验、过期、Cookie 序列化 |
| `src/ingress/jdxb/headers.js` | 入站头清洗与兼容身份元数据合成 |
| `src/ingress/jdxb/index.js` | 唯一入口：`/__jdxb/login`、`POST /__jdxb/session`、鉴权后转发到原代理 |
| `src/ingress/jdxb/jdxb-management.js` | 本机管理 API 的来源判定（仅回环/桌面外壳/本机主人）与响应保护 |
| `src/ingress/jdxb/access-key*.js` | 密钥来源优先级、强度校验、托管字段更新与启动自动生成 |
| `src/ingress/jdxb/ingress-settings.js` | 入口端口的读取、校验、原子切换与受控同源重试策略 |
| `src/proxy/**` | 上游回环代理、内部认证与准入；使用 DSH 内部凭据访问本机 DSH |
| `src/jdxb-network.js` | `100.64.0.0/10` 规范 IPv4 判定 |
| `src/ui/**` | 本机状态与设置 API、静态登录页/独立页面 |
| `src/compat/**` | 宿主能力探测、版本比较、兼容性判定与更新检查辅助 |
| `src/control/**`、`src/frp/**`、`src/tunnel.js`、`src/agent.js` | 上游 legacy 能力，默认不加载 |

## 3. 数据流与信任边界

1. **入站**：外部浏览器只能到达 `JdxbCarrier` 的 listener。`loopback` 仅绑定 `127.0.0.1`；`jdxb-mesh` 显式绑定 `0.0.0.0`（或 `127.0.0.1`）。
2. **公开端点**：未认证流量只能命中登录页与提交访问密钥的会话端点。其余路径一律先校验签名会话。
3. **头部净化**：移除远端提供的转发链、真实 IP 与 `x-uumit-*` 头；认证成功后由 ingress 自己生成私有主人兼容元数据。
4. **转发**：`JdxbIngress` 调用未修改的 `LoopbackProxy`；代理再以 DSH 内部凭据访问本机 DSH，远端 Cookie/身份不会透传给 DSH。
5. **响应**：登录 Cookie 为 `HttpOnly`、`SameSite=Strict`、`Path=/`，HTTPS 时加 `Secure`；管理 API 只对本机主人开放并禁止缓存。

## 4. 配置与热更新

- 入口 carrier 配置在激活时解析；环境变量非空时覆盖 `jdxb` 子配置。
- 托管访问密钥由 DSH `configEditor` 写入活动 profile；保存成功后原地更新运行时引用，旧签名会话自然失效。
- 入口端口修改通过 `configForms.mutate` 原子同步 `jdxb.ingressPort` 与 `jdxb.publicUrl`；宿主停止旧 listener 后按新配置重建。端口占用时保持 fail-closed，不自动重试。
- 缺少必要宿主能力或配置非法时返回 `unavailable/fail-closed`，不会回退到 UUMit/frp 或无鉴权模式。

## 5. 测试结构

- `test/*.test.js`、`test/key/`、`test/carrier/`、`test/ingress/`：单元与本地集成测试，使用临时回环端口和模拟宿主。
- `test/e2e/jdxb-independent.test.js`：独立子进程运行的节点小宝链路端到端测试。
- `scripts/jdxb-selfcheck.mjs`：本地模拟自检；只验证模拟链路，不代表真实外部网络已验收。

历史内部验收记录不随公开仓库分发。测试结果请以当前版本在本地的实际运行结果为准。