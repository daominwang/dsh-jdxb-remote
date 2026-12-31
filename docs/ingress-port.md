# 入口地址与端口设置

## 1. 入口地址从哪来

只有真实处于 `listening` 状态且配置校验通过时，详情页才展示并允许复制完整登录地址：

```text
status.public_url + '/__jdxb/login'
```

实际端口只取 `status.listener.port`；页面不使用 DSH 桌面自身 origin，也不内置组网 IP 或业务端口。桌面自身的本机地址（如 `127.0.0.1:<DSH 端口>`）不是远程入口。

## 2. 手动修改端口

在本机 DSH 插件详情页的“远程访问入口”区块填写端口并点击“保存端口”：

1. 只接受十进制整数 `1..65535`；拒绝 `0`、前导零、越界、小数、空白或非数字。客户端和服务端各自校验。
2. 一次 `configForms.mutate` 同时更新 `jdxb.ingressPort`（number）与 `jdxb.publicUrl`（string）。新 `publicUrl` 只能从当前有效 `status.public_url` 保留 scheme 与 host、仅替换为目标端口（标准 HTTP 80 端口按 URL 规范省略）。
3. 宿主先停旧 listener，再按新端口重建。只有真实 `listening` 且端口与公开 origin 匹配才视为成功。
4. 修改端口属于更换 origin；请同时把节点小宝映射/虚拟组网目标与手机端 App 的服务器地址改为同一端口。

## 3. 端口被占用：fail-closed 与受控恢复

- 目标端口被占用（`EADDRINUSE`）时：旧监听已停，不切换端口、不回退到旧端口或随机端口、不降级、不自动重试；页面明确报错。
- 释放占用后，对**同一端口再次点击“保存端口”**：客户端先做一次原子 `mutate`（真实 DSH 对同值保存可能是 no-op），再由本机宿主接受一次受控 `POST /jdxb-remote/api/ingress/retry`；该请求只重试当前已持久化配置。`202` 仅表示受理，页面继续轮询到真实 `listening` 才报成功。

## 4. 环境变量覆盖

`JDXB_INGRESS_PORT` 或 `JDXB_PUBLIC_URL` 任一非空时，详情页入口设置为只读并显示原因；运行时忽略页面或配置中的 volatile 改动，不重建 listener。空字符串不覆盖。日常调整端口建议直接在详情页操作，不要同时设置这两个环境变量。

## 5. 模式相关规则

- `loopback`：`ingressHost` 只能是 `127.0.0.1`；`publicUrl` 为 `https://…` 或仅回环主机可用 `http://`。
- `jdxb-mesh`：`ingressHost` 可为 `0.0.0.0` 或 `127.0.0.1`；`publicUrl` 的 `http://` 只允许规范 IPv4 且位于 `100.64.0.0/10`；端口必须与 `ingressPort` 一致。
- 修改不得悄悄改变上次有效入口的 scheme/host；跨主机或 scheme 的改动需要重新配置启动项，而不是通过“保存端口”完成。

## 6. 持久化错配

如果 profile 中持久化的端口与 `publicUrl` 端口不一致（且不是下述兼容例外），或与生效 network 不兼容，启动/热加载时保持 fail-closed（不监听），由本机主人修正配置后重载。环境变量覆盖场景下以环境变量计算有效入口。

- **默认端口反向代理例外**：`publicUrl` 使用该 scheme 的默认端口（`https` 443 / `http` 80）且 `ingressPort` 为另一个固定非零端口时，启动/重载允许（用于外部 HTTPS 网关转发到本机回环端口）；手动“保存端口”仍要求两者同步为同一端口。
- `ingressPort` 为 `0`（临时端口，仅测试/兼容）时不校验端口一致性；运行时若实际监听端口与 `publicUrl` 端口不同，会在启动日志中输出明确告警。
