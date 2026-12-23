# 兼容性说明

## 运行时声明

```json
"engines": {
  "node": "^22.19.0 || >=24.0.0",
  "dsh": ">=0.2.1-rc.2"
}
```

- `engines.node` 面向 DSH Web/CLI 使用的 Node.js 及桌面端内置 Node。
- `engines.dsh` 是继承自上游的最低声明，未设置经验证的最高版本。更新版本的 DSH 会尝试加载；缺少所需能力时默认 JDXB 进入 `unavailable` 并 fail-closed，不会回退到无鉴权或 UUMit legacy。

## 宿主能力与降级

默认 JDXB 路径复用上游宿主能力探测，需要 `ctx.webServer.getOrigin`、`ctx.webServer.register`、`ctx.connection` 及相应入口 URL/认证能力。

- 宿主版本低于下界、缺少必要能力或初始化失败：不创建 listener、不加载 legacy；仅尝试注册只读状态入口并记录安全摘要原因。
- 配置非法或 `carrier.start()` 失败（如 `EADDRINUSE`）：`unavailable/error`，fail-closed，无 UUMit/frp 回退，不保证自动重试或换端口。
- 访问密钥与入口端口详情页依赖 DSH 0.3 的 `configForms`、`configEditor`、客户端 locale 与配置槽位；旧宿主不显示新设置页或不会自动生成托管密钥，仍保持 fail-closed。

## 验证范围与边界

- 项目在 Node.js 22/24 上运行本地单元/集成测试与独立子进程模拟；建议在 Node.js 22.19 与 24 上分别执行主测试、兼容检查与打包检查。公开仓库不包含 CI/工作流配置。
- 真实 DSH 宿主、浏览器、节点小宝组网与手机端的行为受版本、平台、系统权限和网络影响。公开仓库不附带内部历史验证日志，也不把本地模拟结论表述为对所有真实环境的保证。
- 发布前请在你的 DSH 版本上实际加载，并在你的外部网络/设备上完成自己的验收。

## legacy 说明

只有显式 `mode: 'uumit'` 才加载上游 UUMit/frp/RemoteAgent/旧 UI。它不属于默认路径，未针对本改造验证，可能读取旧凭据并联网，风险自负。
