# 虚拟组网模式（`jdxb-mesh`）

`jdxb-mesh` 是显式启用的入站模式，用于手机或其他电脑通过节点小宝等虚拟组网访问本机 DSH，不需要把入口直接暴露到公网。默认 `loopback` 行为保持不变。

> 下文的 `100.64.1.2` 等地址仅作格式示例，不是任何真实主机地址，也不是项目默认配置。

## 1. 为什么需要它

节点小宝虚拟组网通常向设备分配 `100.64.0.0/10` 范围内的私网地址。Windows 路由通过虚拟网络驱动转发入站，但本机网卡上不一定存在可直接 `listen` 的该地址（直接绑定可能得到 `EADDRNOTAVAIL`）。因此 mesh 模式：

- 允许 `JdxbCarrier` 显式绑定 `0.0.0.0:<ingressPort>`（或 `127.0.0.1`），接收虚拟网络驱动转进来的入站；
- 允许 `publicUrl` 使用 `http://<组网 IPv4>:<同端口>`，因为虚拟网络里的浏览器发送的 `Host`/`Origin` 是组网 IP 与端口，原代理的 Host/Origin 准入仍按原规则执行；
- 仍然要求显式配置，不会自动探测或猜测任何组网地址。

## 2. 配置

以下是本项目自定义配置，不是节点小宝官方环境变量：

```yaml
- id: uumit-remote
  name: 'dsh-jdxb'
  config:
    mode: jdxb
    jdxb:
      network: jdxb-mesh
      ingressHost: '0.0.0.0'
      ingressPort: 18443
      publicUrl: 'http://<你的电脑组网IP>:18443'
      sessionTtlSec: 43200
```

| 配置 | 环境变量 | 默认 | mesh 规则 |
| --- | --- | --- | --- |
| `network` | `JDXB_NETWORK` | `loopback` | 仅 `loopback` 或 `jdxb-mesh` |
| `ingressHost` | `JDXB_INGRESS_HOST` | mesh 缺省 `0.0.0.0` | 接受 `0.0.0.0` 或 `127.0.0.1` |
| `ingressPort` | `JDXB_INGRESS_PORT` | 代码默认 `0` | 真实使用固定为 `1..65535`；页面保存只接受该范围 |
| `publicUrl` | `JDXB_PUBLIC_URL` | 无，必填 | `https://…`，或 `http://<100.64.0.0/10 规范 IPv4>:<与 ingressPort 相同>`；禁止 userinfo/路径/query/hash |
| `sessionTtlSec` | `JDXB_SESSION_TTL_SEC` | `43200` | `1..2592000` 秒 |

非空环境变量优先于 `jdxb` 配置。`JDXB_INGRESS_PORT` / `JDXB_PUBLIC_URL` 任一非空时，详情页入口设置只读。

## 3. 数据链路

```text
手机/其他电脑（同一私有网络）
  → 浏览器 or Android App 访问 http://<本机实际组网IP>:<入口端口>/__jdxb/login
  → 虚拟组网隧道
  → JdxbCarrier 监听 0.0.0.0:<入口端口>
  → JdxbIngress：访问密钥 → 签名会话；伪造头清洗（Origin 由 Proxy gate 校验）
  → LoopbackProxy + InnerAuth → 本机 DSH Web origin
```

插件不调用任何节点小宝 API，不创建或修改其映射、路由或防火墙规则。

## 4. 安全边界

- **绑定范围扩大**：`0.0.0.0` 意味着入口端口在所有本地接口（含局域网接口）上监听，而不只是虚拟网卡。请用系统防火墙限制该端口只接受虚拟组网来源，并在不可信网络停用入口。
- **监听段是明文 HTTP**：访问密钥与签名 Cookie 在插件监听段不加密，链路保密性依赖私有组网本身与成员可信度。不要在共享组网、不可信 Wi-Fi 或直接公网映射上使用 `http://` 入口；公网场景请使用 HTTPS 反向代理/网关。
- **认证边界不变**：单主人私有、高熵访问密钥、签名 Cookie、失败退避、伪造头移除与 Origin 校验全部保留。未认证请求不进入代理；公开状态与密钥接口经远程 ingress 不可读。
- **节流与滥用**：登录端点有基本失败退避，但不要把入口暴露给不可信的大范围人群。
- **防泄漏**：不要在文档、截图、提交或 issue 中公开自己的真实组网 IP、端口、访问密钥或 profile 配置。本仓库公开版本只使用占位符或保留示例地址。
- **手机端**：可使用手机浏览器，或独立的 Android 客户端 [dsh-jdxb-remote-app](https://github.com/daominwang/dsh-jdxb-remote-app)。App 不会改变服务端边界。

## 5. 验证边界

`npm test`、`npm run test:jdxb`、`npm run selfcheck:jdxb` 覆盖本地回环与模拟链路，可用于回归。真实组网是否可达取决于你的节点小宝账号、设备在线状态、路由、防火墙与手机端网络；这些必须由你在自己的环境验证，项目不声称任何特定外部网络已经实测通过。完整测试记录仅在本地运行产生，不随仓库提交。
