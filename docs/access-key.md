# 访问密钥

访问密钥是 `dsh-jdxb` 唯一的远程身份凭据。它是一个**单主人全权秘密**：持有密钥并成功登录的人可以像本机主人一样操作这台 DSH。

## 1. 生成与设置

- **详情页手动设置**：在本机 DSH 打开「插件 → JDXB 远程访问」详情页，在“访问密钥”卡片填写或点击“随机生成”，再点击“保存”。保存经 `configForms` → `configEditor` 写入托管字段 `jdxb.managedAccessSecret`，立即生效，无需重启。
- **随机生成**：浏览器 Web Crypto 或宿主 CSPRNG 生成 32 字节随机值，编码为 64 位小写十六进制字符串。
- **新装自动生成**：默认 `mode: jdxb` 且完全没有任何密钥来源时，插件在宿主就绪后生成随机密钥，只有成功持久化到当前活动 profile 才启动 ingress。已有来源即使非法也 fail-closed，不会自动补发或覆盖。
- **查看实际值**：仅本机桌面详情页可通过本机只读接口 `GET /jdxb-remote/api/access-key` 读取当前生效值（默认掩码、可切换显示）。该接口仅本机主人可读、禁止缓存；远程访问返回 403/401；状态接口、日志和通用 Settings 响应不输出明文。

## 2. 强度要求

手工填写的密钥必须同时满足：

- 至少 32 个 Unicode 码点；
- 不含空白或控制字符；
- 至少 8 种不同字符；
- Shannon 熵不低于 100 bit。

弱密钥、不可读或权限过宽的 POSIX 秘密文件、非法配置一律拒绝，不会降级为无鉴权。

## 3. 来源优先级

非空托管字段 `jdxb.managedAccessSecret` **>** 非空环境变量 `JDXB_ACCESS_SECRET` **>** 非空 `JDXB_ACCESS_SECRET_FILE` **>** 配置 `accessSecretFile` **>** 配置 `accessSecret`。

- 旧来源继续有效，不会被自动迁移、删除或覆盖；托管字段一旦保存即优先生效。
- 推荐使用详情页托管字段或随机生成。不要把真实密钥写进仓库、文档、聊天、命令行历史或日志。

## 4. 存储与保护

`managedAccessSecret` 由 DSH 写入当前活动 profile 的 Cordis YAML，落盘为**明文**，依赖你的用户目录与操作系统权限保护。DSH 通用 Settings 线可将其声明为 secret 并脱敏显示，但这不等于加密存储。请限制配置文件访问权限，不要同步到云盘、提交到 Git 或随日志打包。

旧文件来源 `accessSecretFile` / `JDXB_ACCESS_SECRET_FILE` 在 POSIX 上要求 `(mode & 0o077) === 0`（例如 `chmod 600`）；拒绝符号链接。Windows 上仅接受普通文件并依赖用户 ACL，本项目未验证 Windows ACL 强度。

## 5. 会话与轮换

- 登录成功返回 `jdxb_session` 签名 Cookie：`HttpOnly; SameSite=Strict; Path=/`；HTTPS 入口下带 `Secure`，mesh HTTP 下不带。默认 `sessionTtlSec=43200`（12 小时）。
- 保存新密钥后立即原地轮换：旧密钥和旧签名 Cookie 在下一次请求时失效，新密钥立即可登录，无需重启 listener。
- 轮换不会主动维护每连接会话表，因此不保证立即切断已经建立且持续活跃的 WebSocket 或长连接；怀疑泄露时除轮换外，还应断开可疑连接或停用入口。
- 没有按用户撤销或多会话管理：所有远程访问共享同一个主人身份。

## 6. 遗留兼容说明

上游 UUMit 的配对、邀请、授权、公开分享与按人权限不属于默认 JDXB 模式，也不会在默认模式加载。
