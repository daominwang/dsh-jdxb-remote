// dsh-jdxb · DSH 插件详情页的访问密钥设置（dsh.client，手写加载器模块，不需要构建）。
// 外层由 window.__ModuleLoader__.load({ id, factory }) 登记，React 由 DSH 页面经 require 提供。
// 仅在插件启用（apply）时注册 plugins.bundle.config 槽位；组件自取 configForms 表单并订阅。
// 所有可见文案来自 DSH 客户端 locale 服务（命名空间 dsh-jdxb，zh/en 完整字典，其他语言由宿主回落到 en）。
// 密钥只存在于组件内存、只读接口响应与保存请求中，不写入持久化存储、URL 或日志。
window.__ModuleLoader__.load({
  id: 'dsh-jdxb',
  factory: (require) => {
    'use strict'
    var module = { exports: {} }
    var React = require('react')
    var h = React.createElement

    var ACCESS_KEY_PATH = '/jdxb-remote/api/access-key'
    var CONFIG_NAMESPACE = 'uumit-remote'
    var LOCALE_NAMESPACE = 'dsh-jdxb'
    var SLOT_NAME = 'plugins.bundle.config'
    var BUNDLE_KEY = 'dsh-jdxb'
    var SECRET_PATH = ['jdxb', 'managedAccessSecret']
    var STATUS_PATH = '/jdxb-remote/api/status'
    var INGRESS_RETRY_PATH = '/jdxb-remote/api/ingress/retry'
    var STATUS_POLL_INTERVAL_MS = 250
    var STATUS_POLL_TIMEOUT_MS = 8000
    var MIN_INGRESS_PORT = 1
    var MAX_INGRESS_PORT = 65535
    var MIN_SECRET_CHARS = 32
    var HEX = '0123456789abcdef'
    // 启动自动生成尚未完成时的有限退避：0.75s、1.5s、3s，之后每 5s 一次，共 6 次。
    var RETRY_DELAYS = [750, 1500, 3000, 5000, 5000, 5000]

    // 每个可见字符串都必须同时存在于 zh 与 en；键集合由 test/client.test.js 断言一致。
    var MESSAGES = {
      zh: {
        'title': '访问密钥',
        'field.label': '访问密钥',
        'field.placeholder': '填写或随机生成的访问密钥',
        'lead': '用于登录这台 DSH 的远程访问页面。保存后立即生效，请妥善保管。',
        'read.checking': '正在读取当前密钥…',
        'read.preparing': '正在准备访问密钥，请稍候…',
        'read.notReady': '访问密钥尚未就绪，请稍后重新打开本页；你也可以直接填写或随机生成后保存。',
        'read.ready': '当前访问密钥已填入输入框。',
        'read.legacy': '当前由旧配置来源生效，密钥已填入输入框。在这里保存后将优先使用新密钥，旧配置不会被删除。',
        'read.unavailable': '暂时读不到当前密钥。你仍可以填写或随机生成新密钥后保存。',
        'read.network': '无法连接本机服务，暂时读不到当前密钥。你仍可以填写或随机生成新密钥后保存。',
        'read.localOnly': '当前密钥只能在运行 DSH 的本机桌面查看和管理。请在本机桌面打开 DSH，在本插件详情页设置访问密钥。',
        'read.unsupported': '当前插件版本不支持在这里读取密钥，请更新插件。你仍可以填写或随机生成新密钥后保存。',
        'form.loading': '正在连接插件设置，请稍候…',
        'form.unavailable': '插件设置当前不可用，无法保存。请确认 dsh-jdxb 已启用后重新打开本页。',
        'form.readOnly': '当前设置为只读，暂时无法保存。',
        'notice.savingGenerated': '正在保存新生成的密钥…',
        'notice.savingManual': '正在保存…',
        'notice.savedGenerated': '新密钥已生成并保存，已立即生效。请使用新密钥登录。',
        'notice.savedManual': '保存成功，新密钥已立即生效。请使用新密钥登录。',
        'notice.savedRefreshed': '保存成功，当前生效密钥已刷新，请使用输入框中的密钥登录。',
        'notice.notWritableGenerated': '当前无法保存设置，生成的新密钥未保存。请稍后重试。',
        'notice.notWritableManual': '当前无法保存设置，新密钥未生效。请稍后重试。',
        'notice.refused': '保存未生效：设置可能已在其他地方更新，或当前不允许写入。请重试。',
        'notice.rejectedGenerated': '保存失败：无法连接本机设置服务，新生成的密钥未生效。请检查连接后重试。',
        'notice.rejectedManual': '保存失败：无法连接本机设置服务，新密钥未生效。请检查连接后重试。',
        'notice.cryptoFailed': '当前环境无法安全生成随机密钥，请检查浏览器支持，或手动填写后保存。',
        'validation.empty': '请填写访问密钥，或点击“随机生成”。',
        'validation.characters': '访问密钥不能包含空格、制表符等空白或控制字符。',
        'validation.too-short': '访问密钥至少需要 32 个字符。',
        'validation.too-few-characters': '访问密钥过于简单：至少需要 8 种不同的字符，建议点击“随机生成”。',
        'validation.low-entropy': '访问密钥过于简单：随机性不足，建议点击“随机生成”。',
        'action.generate': '随机生成',
        'action.save': '保存',
        'action.saving': '保存中…',
        'action.show': '显示',
        'action.hide': '隐藏',
        'aria.showKey': '显示访问密钥',
        'aria.hideKey': '隐藏访问密钥',
        'ingress.action.applying': '生效中…',
        'ingress.action.copy': '复制地址',
        'ingress.action.save': '保存端口',
        'ingress.action.saving': '保存中…',
        'ingress.address.label': '完整登录地址',
        'ingress.copy.done': '已复制完整登录地址。',
        'ingress.copy.failed': '复制失败：当前环境无法写入剪贴板，请手动选择并复制地址。',
        'ingress.errorCodeUnknown': '未知错误',
        'ingress.lead': '查看并复制完整登录地址；在本机桌面上可手动设置入口端口。',
        'ingress.notice.invalidConfig': '保存后入口未生效：入口配置无效或不同步，当前未监听。请检查配置后重试。',
        'ingress.notice.notWritable': '当前无法保存端口设置，端口未切换。请稍后重试。',
        'ingress.notice.ok': '端口已保存并生效：入口正在端口 {port} 上监听。',
        'ingress.notice.permission': '无法确认端口切换：当前页面没有本机管理权限，请在本机桌面查看入口状态。',
        'ingress.notice.refused': '保存未生效：设置可能已在其他地方更新，或当前不允许写入。端口未切换，请重试。',
        'ingress.notice.rejected': '保存失败：无法连接本机设置服务，端口未切换。请检查连接后重试。',
        'ingress.notice.saving': '正在保存端口设置…',
        'ingress.notice.switching': '设置已提交，正在等待入口在端口 {port} 上开始监听…',
        'ingress.notice.timeout': '切换超时：在等待时间内没有确认端口 {port} 正在监听，本次切换结果未确认。请重新读取状态或稍后重试。',
        'ingress.notice.unconfirmedCode': '保存后入口未生效：当前未监听。错误代码：{code}',
        'ingress.notice.unsupported': '无法确认端口切换：当前插件版本不支持读取入口状态，请更新插件。',
        'ingress.port.actual': '实际入口端口',
        'ingress.port.hint': '请输入 1–65535 的十进制整数，不能包含前导零、空格或其他字符。保存后入口会立即重建。',
        'ingress.port.inputLabel': '入口端口（1–65535）',
        'ingress.port.placeholder': '输入 1–65535 的整数',
        'ingress.port.target': '目标端口',
        'ingress.port.unknown': '未知',
        'ingress.readonly.disabled': '入口设置当前只读，已禁用编辑。',
        'ingress.readonly.envBoth': '启动环境已覆盖入口端口和入口地址（JDXB_INGRESS_PORT、JDXB_PUBLIC_URL），页面修改不生效，已禁用编辑。当前仍显示实际生效的入口。',
        'ingress.readonly.envPort': '启动环境已覆盖入口端口（JDXB_INGRESS_PORT），页面修改不生效，已禁用编辑。当前仍显示实际生效的入口。',
        'ingress.readonly.envUrl': '启动环境已覆盖入口地址（JDXB_PUBLIC_URL），页面修改不生效，已禁用编辑。当前仍显示实际生效的入口。',
        'ingress.readonly.formLoading': '正在连接插件设置，端口保存暂不可用。',
        'ingress.readonly.formNotReady': '插件设置尚未就绪，无法保存端口，请稍候。',
        'ingress.readonly.formReadOnly': '当前插件设置为只读，无法保存端口。',
        'ingress.readonly.formUnavailable': '插件设置当前不可用，无法保存端口。请确认 dsh-jdxb 已启用后重新打开本页。',
        'ingress.readonly.noUrl': '当前没有有效的入口地址，无法手动保存端口，已禁用编辑。',
        'ingress.readonly.stopped': '插件当前已停止，入口设置只读，已禁用编辑。',
        'ingress.readonly.unsupported': '当前插件版本不支持在详情页修改入口端口，已禁用编辑。',
        'ingress.retry.failed': '同值重试请求未获接受，可能没有本机权限、插件版本不支持或服务暂不可用；仍在等待入口状态确认。',
        'ingress.status.errorInUse': '目标端口已被占用（端口：{port}），入口当前未监听，旧入口已停用。请释放占用后重试。',
        'ingress.status.errorInvalid': '入口配置无效或不同步，插件已停止监听，当前入口不可用。',
        'ingress.status.errorOther': '入口出错，当前未监听。错误代码：{code}',
        'ingress.status.errorUnavailable': '入口当前不可用，未在监听。错误代码：{code}',
        'ingress.status.invalid': '入口状态响应无效，暂时无法确认监听情况，已禁用编辑。',
        'ingress.status.listening': '入口正在监听。',
        'ingress.status.listeningInvalid': '状态显示正在监听，但入口地址或端口无效，无法提供可复制的登录地址。',
        'ingress.status.loading': '正在读取入口状态…',
        'ingress.status.localOnly': '远程访问入口仅可在运行 DSH 的本机桌面查看和管理。此页面不会读取或显示入口地址。',
        'ingress.status.network': '暂时无法连接本机服务，读不到入口状态。请稍后重新打开本页。',
        'ingress.status.starting': '入口正在准备中，尚未开始监听。请稍候。',
        'ingress.status.startingPort': '入口正在准备中，尚未开始监听；目标端口 {port}。请稍候。',
        'ingress.status.stopped': '入口已停止，当前未监听。',
        'ingress.status.stopping': '入口正在停止，稍后将重新准备，请稍候。',
        'ingress.status.unavailable': '入口状态暂时不可用，已禁用编辑。请稍后重新打开本页。',
        'ingress.status.unsupported': '当前插件版本不支持在详情页管理入口，请更新插件。',
        'ingress.title': '远程访问入口',
        'ingress.validation.empty': '请输入入口端口。',
        'ingress.validation.format': '入口端口必须是 1–65535 的十进制整数，不能包含前导零、空格或其他字符。',
        'ingress.validation.range': '入口端口必须在 1–65535 之间。',
      },
      en: {
        'title': 'Access key',
        'field.label': 'Access key',
        'field.placeholder': 'Enter an access key, or generate one',
        'lead': 'Signs you in to this DSH remote access page. Changes take effect as soon as they are saved, so keep the key safe.',
        'read.checking': 'Reading the current access key…',
        'read.preparing': 'Preparing the access key, please wait…',
        'read.notReady': 'The access key is not ready yet. Reopen this page later, or enter or generate a new key and save it.',
        'read.ready': 'The current access key has been filled in.',
        'read.legacy': 'The current key is coming from a legacy source and has been filled in. Saving here will prefer the new key; the legacy configuration will not be deleted.',
        'read.unavailable': 'The current access key is temporarily unavailable. You can still enter or generate a new key and save it.',
        'read.network': 'Cannot reach the local service, so the current access key cannot be read right now. You can still enter or generate a new key and save it.',
        'read.localOnly': 'The access key can only be viewed and managed on the local desktop running DSH. Open DSH on that desktop and set the access key on this plugin details page.',
        'read.unsupported': 'This plugin version cannot read the access key here. Update the plugin; you can still enter or generate a new key and save it.',
        'form.loading': 'Connecting to plugin settings, please wait…',
        'form.unavailable': 'Plugin settings are currently unavailable, so the access key cannot be saved. Make sure dsh-jdxb is enabled and reopen this page.',
        'form.readOnly': 'Settings are read-only right now, so saving is unavailable.',
        'notice.savingGenerated': 'Saving the newly generated key…',
        'notice.savingManual': 'Saving…',
        'notice.savedGenerated': 'The new key was generated, saved, and is now active. Sign in with the new key.',
        'notice.savedManual': 'Saved successfully. The new key is active now. Sign in with the new key.',
        'notice.savedRefreshed': 'Saved successfully. The active key has been refreshed. Sign in with the key shown in the field.',
        'notice.notWritableGenerated': 'Settings cannot be saved right now. The generated key was not saved. Try again later.',
        'notice.notWritableManual': 'Settings cannot be saved right now. The new key is not active. Try again later.',
        'notice.refused': 'Not saved: the settings may have been updated elsewhere, or saving is not allowed right now. Please try again.',
        'notice.rejectedGenerated': 'Save failed: the local settings service is unreachable, so the newly generated key is not active. Check the connection and try again.',
        'notice.rejectedManual': 'Save failed: the local settings service is unreachable, so the new key is not active. Check the connection and try again.',
        'notice.cryptoFailed': 'A secure random key cannot be generated in this environment. Check browser support, or enter a key manually and save it.',
        'validation.empty': 'Enter an access key, or choose “Generate randomly”.',
        'validation.characters': 'The access key must not contain spaces, tabs, or other whitespace or control characters.',
        'validation.too-short': 'The access key must be at least 32 characters long.',
        'validation.too-few-characters': 'The access key is too simple: it needs at least 8 different characters. Choose “Generate randomly” instead.',
        'validation.low-entropy': 'The access key is too simple: it does not have enough randomness. Choose “Generate randomly” instead.',
        'action.generate': 'Generate randomly',
        'action.save': 'Save',
        'action.saving': 'Saving…',
        'action.show': 'Show',
        'action.hide': 'Hide',
        'aria.showKey': 'Show access key',
        'aria.hideKey': 'Hide access key',
        'ingress.action.applying': 'Applying…',
        'ingress.action.copy': 'Copy address',
        'ingress.action.save': 'Save port',
        'ingress.action.saving': 'Saving…',
        'ingress.address.label': 'Full sign-in address',
        'ingress.copy.done': 'Full sign-in address copied.',
        'ingress.copy.failed': 'Copy failed: this environment cannot write to the clipboard. Select and copy the address manually.',
        'ingress.errorCodeUnknown': 'unknown error',
        'ingress.lead': 'View and copy the full sign-in address; on the local desktop you can set the entry port manually.',
        'ingress.notice.invalidConfig': 'The entry did not take effect after saving: the configuration is invalid or out of sync and is not listening. Check it and try again.',
        'ingress.notice.notWritable': 'Port settings cannot be saved right now, so the port was not changed. Try again later.',
        'ingress.notice.ok': 'Port saved and active: the entry is listening on port {port}.',
        'ingress.notice.permission': 'Cannot confirm the port change: this page does not have local management permission. Check the entry status on the local desktop.',
        'ingress.notice.refused': 'Not saved: the settings may have been updated elsewhere, or saving is not allowed right now. The port was not changed. Please try again.',
        'ingress.notice.rejected': 'Save failed: the local settings service is unreachable, so the port was not changed. Check the connection and try again.',
        'ingress.notice.saving': 'Saving port settings…',
        'ingress.notice.switching': 'Settings submitted. Waiting for the entry to start listening on port {port}…',
        'ingress.notice.timeout': 'Switch timed out: port {port} was not confirmed listening within the wait time, so this change is unconfirmed. Refresh the status or try again later.',
        'ingress.notice.unconfirmedCode': 'The entry did not take effect after saving: it is not listening. Error code: {code}',
        'ingress.notice.unsupported': 'Cannot confirm the port change: this plugin version cannot read the entry status. Update the plugin.',
        'ingress.port.actual': 'Actual entry port',
        'ingress.port.hint': 'Enter a decimal integer from 1 to 65535 with no leading zeros, spaces, or other characters. Saving rebuilds the entry immediately.',
        'ingress.port.inputLabel': 'Entry port (1–65535)',
        'ingress.port.placeholder': 'Enter an integer from 1 to 65535',
        'ingress.port.target': 'Target port',
        'ingress.port.unknown': 'unknown',
        'ingress.readonly.disabled': 'Entry settings are read-only right now, so editing is disabled.',
        'ingress.readonly.envBoth': 'The startup environment overrides the entry port and address (JDXB_INGRESS_PORT, JDXB_PUBLIC_URL). Changes on this page will not take effect, so editing is disabled. The actual active entry is still shown.',
        'ingress.readonly.envPort': 'The startup environment overrides the entry port (JDXB_INGRESS_PORT). Changes on this page will not take effect, so editing is disabled. The actual active entry is still shown.',
        'ingress.readonly.envUrl': 'The startup environment overrides the entry address (JDXB_PUBLIC_URL). Changes on this page will not take effect, so editing is disabled. The actual active entry is still shown.',
        'ingress.readonly.formLoading': 'Connecting to plugin settings, so saving the port is temporarily unavailable.',
        'ingress.readonly.formNotReady': 'Plugin settings are not ready yet, so the port cannot be saved. Please wait.',
        'ingress.readonly.formReadOnly': 'Plugin settings are read-only right now, so the port cannot be saved.',
        'ingress.readonly.formUnavailable': 'Plugin settings are unavailable, so the port cannot be saved. Make sure dsh-jdxb is enabled and reopen this page.',
        'ingress.readonly.noUrl': 'There is no valid entry address right now, so the port cannot be saved manually. Editing is disabled.',
        'ingress.readonly.stopped': 'The plugin is stopped, so entry settings are read-only and editing is disabled.',
        'ingress.readonly.unsupported': 'This plugin version does not support changing the entry port here, so editing is disabled.',
        'ingress.retry.failed': 'The same-value retry request was not accepted, possibly because of missing local permission, an unsupported plugin version, or a temporarily unavailable service. Still waiting for the entry status to confirm.',
        'ingress.status.errorInUse': 'Target port is already in use (port: {port}). The entry is not listening and the old entry has been stopped. Free the port and try again.',
        'ingress.status.errorInvalid': 'The entry configuration is invalid or out of sync, so the plugin stopped listening. The entry is unavailable.',
        'ingress.status.errorOther': 'The entry failed and is not listening. Error code: {code}',
        'ingress.status.errorUnavailable': 'The entry is unavailable and not listening. Error code: {code}',
        'ingress.status.invalid': 'The entry status response is invalid, so listening cannot be confirmed and editing is disabled.',
        'ingress.status.listening': 'The entry is listening.',
        'ingress.status.listeningInvalid': 'The status reports listening, but the entry address or port is invalid, so there is no copyable sign-in address.',
        'ingress.status.loading': 'Reading entry status…',
        'ingress.status.localOnly': 'The remote access entry can only be viewed and managed on the local desktop running DSH. This page does not read or show the entry address.',
        'ingress.status.network': 'Cannot reach the local service right now, so the entry status is unavailable. Reopen this page later.',
        'ingress.status.starting': 'The entry is starting and not listening yet. Please wait.',
        'ingress.status.startingPort': 'The entry is starting and not listening yet; target port {port}. Please wait.',
        'ingress.status.stopped': 'The entry has stopped and is not listening.',
        'ingress.status.stopping': 'The entry is stopping and will be prepared again shortly. Please wait.',
        'ingress.status.unavailable': 'Entry status is temporarily unavailable, so editing is disabled. Reopen this page later.',
        'ingress.status.unsupported': 'This plugin version does not support managing the entry from the details page. Update the plugin.',
        'ingress.title': 'Remote access entry',
        'ingress.validation.empty': 'Enter an entry port.',
        'ingress.validation.format': 'The entry port must be a decimal integer from 1 to 65535, with no leading zeros, spaces, or other characters.',
        'ingress.validation.range': 'The entry port must be between 1 and 65535.',
      },
    }

    var C = {
      text: 'var(--dsw-alias-label-primary, #1f2328)',
      muted: 'var(--dsw-alias-label-secondary, #667085)',
      border: 'var(--dsw-alias-border-l2, rgba(128,128,128,.28))',
      inputBorder: 'var(--dsw-alias-border-l4, rgba(128,128,128,.38))',
      inputBg: 'var(--dsw-alias-bg-layer-3, rgba(127,127,127,.08))',
      surface: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,.04))',
      primaryBg: 'var(--dsw-alias-button-primary-fill, #2563eb)',
      primaryText: 'var(--dsw-alias-label-primary-foreground, #fff)',
      ok: 'var(--dsw-alias-state-success-primary, #16a34a)',
      warn: 'var(--dsw-alias-state-warn-primary, #b45309)',
      bad: 'var(--dsw-alias-state-error-primary, #dc2626)',
      radius: 'var(--dsw-radius-md, 10px)',
      mono: 'var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)',
    }

    var S = {
      card: {
        display: 'flex', flexDirection: 'column', gap: '10px', minWidth: 0, boxSizing: 'border-box',
        padding: '16px', border: '0.5px solid ' + C.border, borderRadius: 'var(--dsw-radius-lg, 14px)',
        background: C.surface, color: C.text,
      },
      title: { margin: 0, fontSize: '15px', lineHeight: '22px', fontWeight: 600, color: C.text },
      lead: { margin: 0, fontSize: '13px', lineHeight: '20px', color: C.muted },
      status: { margin: 0, fontSize: '13px', lineHeight: '20px' },
      inputRow: { display: 'flex', alignItems: 'stretch', gap: '8px', minWidth: 0 },
      input: {
        flex: '1 1 auto', minWidth: 0, width: '100%', height: '36px', boxSizing: 'border-box',
        padding: '0 12px', border: '0.5px solid ' + C.inputBorder, borderRadius: C.radius,
        background: C.inputBg, color: C.text, fontFamily: C.mono, fontSize: '13px', lineHeight: '20px',
      },
      buttonBase: {
        appearance: 'none', WebkitAppearance: 'none', display: 'inline-flex', alignItems: 'center',
        justifyContent: 'center', flex: '0 0 auto', height: '36px', padding: '0 16px', boxSizing: 'border-box',
        borderRadius: C.radius, border: '0.5px solid ' + C.inputBorder, background: 'transparent', color: C.text,
        fontFamily: 'inherit', fontSize: '13px', lineHeight: '20px', fontWeight: 500, whiteSpace: 'nowrap',
        cursor: 'pointer',
      },
      reveal: { padding: '0 12px' },
      primary: { border: '0.5px solid transparent', background: C.primaryBg, color: C.primaryText },
      actions: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px', marginTop: '2px' },
      notice: { margin: 0, fontSize: '13px', lineHeight: '20px', overflowWrap: 'anywhere' },
      ingressSection: {
        display: 'flex', flexDirection: 'column', gap: '8px', minWidth: 0, marginTop: '4px', paddingTop: '12px',
        borderTop: '0.5px solid ' + C.border,
      },
      ingressField: { display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: '4px 10px', minWidth: 0 },
      ingressLabel: { fontSize: '12px', lineHeight: '18px', color: C.muted, flex: '0 0 auto' },
      ingressValue: { fontFamily: C.mono, fontSize: '13px', lineHeight: '20px', color: C.text, overflowWrap: 'anywhere', wordBreak: 'break-all', minWidth: 0 },
      ingressPortValue: { fontFamily: C.mono, fontSize: '13px', lineHeight: '20px', color: C.text, fontWeight: 600 },
      ingressHint: { margin: 0, fontSize: '12px', lineHeight: '18px', color: C.muted, overflowWrap: 'anywhere' },
      ingressEdit: { display: 'flex', flexDirection: 'column', gap: '6px', minWidth: 0 },
    }

    function disabledStyle(on) {
      return on ? { opacity: 0.5, cursor: 'not-allowed' } : null
    }

    function buttonStyle(kind, disabled, extra) {
      return Object.assign({}, S.buttonBase, kind === 'primary' ? S.primary : null, extra || null, disabledStyle(disabled))
    }

    function fallbackMessage(key) {
      var value = MESSAGES.en[key]
      if (typeof value === 'string' && value.length > 0) return value
      value = MESSAGES.zh[key]
      return typeof value === 'string' && value.length > 0 ? value : key
    }

    // 优先使用 DSH locale 服务的绑定翻译（按宿主活动语言与回落链实时取值）。
    // 服务缺失、异常或返回了未翻译的键时安全回落到英文，再退到中文，绝不把内部键渲染到界面。
    function createTranslator(locale) {
      var bound = null
      if (locale && typeof locale.bind === 'function') {
        try {
          bound = locale.bind(LOCALE_NAMESPACE)
        } catch (error) {
          bound = null
        }
      }
      return function translate(key) {
        var value
        if (typeof bound === 'function') {
          try {
            value = bound(key)
          } catch (error) {
            value = undefined
          }
        }
        if (typeof value === 'string' && value.length > 0 && value !== key) return value
        return fallbackMessage(key)
      }
    }

    function isLocalPage(loc) {
      var host = String((loc && loc.hostname) || '').replace(/^\[|\]$/g, '')
      if (loc && loc.protocol === 'dsh-app:' && host === 'app') return true
      return host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host)
    }

    function pageIsRemote() {
      try {
        var loc = typeof window !== 'undefined' && window ? window.location : null
        return !!(loc && loc.hostname && !isLocalPage(loc))
      } catch (error) {
        return false
      }
    }

    function getWebCrypto() {
      try {
        if (typeof window !== 'undefined' && window && window.crypto && typeof window.crypto.getRandomValues === 'function') return window.crypto
        if (typeof globalThis !== 'undefined' && globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') return globalThis.crypto
      } catch (error) {
        // 取不到 Web Crypto 时按生成失败处理。
      }
      return null
    }

    function getDefaultFetch() {
      try {
        if (typeof window !== 'undefined' && window && typeof window.fetch === 'function') return window.fetch.bind(window)
        if (typeof fetch === 'function') return fetch
      } catch (error) {
        // 取不到 fetch 时按网络不可用处理。
      }
      return null
    }

    // 与 Host 的 validateAccessSecret 同规则：非空字符串、无空白/控制字符、至少 32 个码点、至少 8 种字符、Shannon 熵 >= 100 bit。
    // 只返回机器码，界面按当前语言翻译；绝不回显候选值。
    function validateAccessSecret(secret) {
      if (typeof secret !== 'string' || secret.length === 0) return { ok: false, code: 'empty' }
      if (/[\u0000-\u0020\u007f]/.test(secret)) return { ok: false, code: 'characters' }
      var chars = Array.from(secret)
      if (chars.length < MIN_SECRET_CHARS) return { ok: false, code: 'too-short' }
      var counts = new Map()
      for (var i = 0; i < chars.length; i++) counts.set(chars[i], (counts.get(chars[i]) || 0) + 1)
      if (counts.size < 8) return { ok: false, code: 'too-few-characters' }
      var bits = 0
      counts.forEach(function (n) {
        var p = n / chars.length
        bits -= n * Math.log2(p)
      })
      if (bits < 100) return { ok: false, code: 'low-entropy' }
      return { ok: true }
    }

    // 浏览器 Web Crypto：32 个随机字节 → 恰好 64 位小写 hex。不使用 Math.random、时间戳或 UUID。
    function generateAccessKey(cryptoImpl) {
      var source = cryptoImpl || getWebCrypto()
      if (!source || typeof source.getRandomValues !== 'function') throw new Error('JDXB_CRYPTO_UNAVAILABLE')
      var bytes = new Uint8Array(32)
      source.getRandomValues(bytes)
      var out = ''
      for (var i = 0; i < bytes.length; i++) {
        out += HEX[(bytes[i] >> 4) & 0x0f] + HEX[bytes[i] & 0x0f]
      }
      if (!validateAccessSecret(out).ok) throw new Error('JDXB_KEY_GENERATION_FAILED')
      return out
    }

    function sourceOf(value) {
      if (value === 'managed' || value === 'legacy-env' || value === 'legacy-config') return value
      return 'unknown'
    }

    // 只读的同源 GET。只有 200 且响应体 ok/data.key 合法时才视为当前密钥；错误响应内容一律丢弃。
    function fetchAccessKey(fetchImpl) {
      var fetcher = fetchImpl || getDefaultFetch()
      if (typeof fetcher !== 'function') return Promise.resolve({ kind: 'unavailable', reason: 'network' })
      var pending
      try {
        pending = fetcher(ACCESS_KEY_PATH, {
          method: 'GET',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { accept: 'application/json' },
        })
      } catch (error) {
        return Promise.resolve({ kind: 'unavailable', reason: 'network' })
      }
      return Promise.resolve(pending).then(function (response) {
        var status = response && typeof response.status === 'number' ? response.status : 0
        var reading
        try {
          reading = response && typeof response.json === 'function' ? Promise.resolve(response.json()) : Promise.resolve(null)
        } catch (error) {
          reading = Promise.resolve(null)
        }
        return reading.then(function (body) {
          if (status === 200 && body && body.ok === true && body.data && typeof body.data.key === 'string' && validateAccessSecret(body.data.key).ok) {
            return { kind: 'ready', key: body.data.key, source: sourceOf(body.data.source) }
          }
          if (status === 401 || status === 403) return { kind: 'local-only' }
          if (status === 404) return { kind: 'unsupported' }
          if (status === 503) {
            var code = body && body.error && body.error.code
            if (code === 'JDXB_KEY_NOT_READY') return { kind: 'preparing' }
            return { kind: 'unavailable', reason: 'host' }
          }
          if (status === 200) return { kind: 'unavailable', reason: 'invalid-response' }
          return { kind: 'unavailable', reason: 'host' }
        }, function () {
          return { kind: 'unavailable', reason: 'network' }
        })
      }, function () {
        return { kind: 'unavailable', reason: 'network' }
      })
    }

    function isPlainObject(value) {
      return value !== null && typeof value === 'object' && !Array.isArray(value)
    }

    function isIngressPortNumber(value) {
      return typeof value === 'number' && Number.isInteger(value) && value >= MIN_INGRESS_PORT && value <= MAX_INGRESS_PORT
    }

    function getUrlConstructor() {
      try {
        if (typeof URL === 'function') return URL
        if (typeof window !== 'undefined' && window && typeof window.URL === 'function') return window.URL
      } catch (error) {
        // 取不到 URL 构造器时拒绝推导或解析入口地址。
      }
      return null
    }

    // 只接受形如 scheme://host[:port] 的 http(s) origin：拒绝凭据、路径、查询、片段、反斜杠与空白；大小写/默认端口按 URL 规范归一。
    function parseHttpOrigin(raw) {
      if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) return null
      if (!/^https?:\/\/[^\/?#@\\\s]+$/i.test(raw)) return null
      var Ctor = getUrlConstructor()
      if (!Ctor) return null
      var parsed
      try { parsed = new Ctor(raw) } catch (error) { return null }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
      if (parsed.username !== '' || parsed.password !== '') return null
      if (parsed.search !== '' || parsed.hash !== '') return null
      if (parsed.pathname !== '/') return null
      if (!parsed.origin || parsed.origin === 'null') return null
      if (parsed.port !== '' && (!/^[0-9]+$/.test(parsed.port) || Number(parsed.port) < MIN_INGRESS_PORT || Number(parsed.port) > MAX_INGRESS_PORT)) return null
      return { origin: parsed.origin, protocol: parsed.protocol, hostname: parsed.hostname, port: parsed.port }
    }

    function buildIngressLoginUrl(publicUrl) {
      var origin = parseHttpOrigin(publicUrl)
      return origin ? origin.origin + '/__jdxb/login' : null
    }

    // 保留 status.public_url 的 scheme/host，仅替换为 1..65535 的有效端口；默认端口按 URL 规范省略。
    function buildIngressTargetUrl(publicUrl, port) {
      if (!isIngressPortNumber(port)) return null
      var parsed = parseHttpOrigin(publicUrl)
      if (!parsed) return null
      var Ctor = getUrlConstructor()
      if (!Ctor) return null
      var next
      try {
        next = new Ctor(parsed.origin)
        next.port = String(port)
      } catch (error) {
        return null
      }
      var check = parseHttpOrigin(next.origin)
      if (!check) return null
      if (check.protocol !== parsed.protocol || check.hostname !== parsed.hostname) return null
      var effectivePort = check.port === '' ? (check.protocol === 'https:' ? 443 : 80) : Number(check.port)
      if (effectivePort !== port) return null
      return check.origin
    }

    // 仅接受严格十进制、无前导零/空白/符号/非 ASCII 数字的 1..65535 端口。
    function validateIngressPort(raw) {
      if (typeof raw !== 'string' || raw.length === 0) return { ok: false, code: 'empty' }
      if (!/^[0-9]+$/.test(raw)) return { ok: false, code: 'format' }
      if (raw.length > 1 && raw.charAt(0) === '0') return { ok: false, code: 'format' }
      if (raw.length > 5) return { ok: false, code: 'range' }
      var port = Number(raw)
      if (!port || port < MIN_INGRESS_PORT || port > MAX_INGRESS_PORT) return { ok: false, code: 'range' }
      return { ok: true, port: port }
    }

    function formatMessage(template, values) {
      return String(template).replace(/\{([a-zA-Z0-9_]+)\}/g, function (match, name) {
        if (values && Object.prototype.hasOwnProperty.call(values, name)) return String(values[name])
        return match
      })
    }

    function getDefaultClipboard() {
      try {
        if (typeof window !== 'undefined' && window && window.navigator && window.navigator.clipboard) return window.navigator.clipboard
        if (typeof navigator !== 'undefined' && navigator && navigator.clipboard) return navigator.clipboard
      } catch (error) {
        // 取不到剪贴板时按复制失败处理。
      }
      return null
    }

    function safeStatusCode(value) {
      if (typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(value)) return value
      return null
    }

    function normalizeIngressSettings(raw) {
      if (!isPlainObject(raw)) return null
      var reasons = []
      if (Array.isArray(raw.reasons)) {
        for (var i = 0; i < raw.reasons.length && reasons.length < 8; i++) {
          if (typeof raw.reasons[i] === 'string' && raw.reasons[i].length <= 64) reasons.push(raw.reasons[i])
        }
      }
      var envRaw = isPlainObject(raw.envOverrides) ? raw.envOverrides : {}
      var configuredRaw = isPlainObject(raw.configured) ? raw.configured : {}
      var configuredPort = configuredRaw.ingressPort
      return {
        editable: raw.editable === true,
        reasons: reasons,
        envOverrides: { ingressPort: envRaw.ingressPort === true, publicUrl: envRaw.publicUrl === true },
        configured: {
          ingressPort: typeof configuredPort === 'number' && Number.isInteger(configuredPort) && configuredPort >= 0 && configuredPort <= MAX_INGRESS_PORT ? configuredPort : null,
          publicUrl: typeof configuredRaw.publicUrl === 'string' ? configuredRaw.publicUrl : null,
        },
      }
    }

    // 防御性解析 status.data：只保留展示所需的固定安全字段；last_error 仅保留安全 code，绝不保留 message。
    function parseIngressStatus(data) {
      if (!isPlainObject(data)) return null
      var state = typeof data.state === 'string' ? data.state : ''
      if (['starting', 'listening', 'error', 'unavailable', 'stopping', 'stopped'].indexOf(state) === -1) return null
      var listener = null
      if (isPlainObject(data.listener) && isIngressPortNumber(data.listener.port)) {
        listener = {
          port: data.listener.port,
          host: typeof data.listener.host === 'string' ? data.listener.host : null,
          url: typeof data.listener.url === 'string' ? data.listener.url : null,
        }
      }
      var publicUrl = typeof data.public_url === 'string' ? data.public_url : null
      var origin = publicUrl === null ? null : parseHttpOrigin(publicUrl)
      var lastError = null
      if (isPlainObject(data.last_error)) {
        var code = safeStatusCode(data.last_error.code)
        if (code) lastError = { code: code }
      }
      return {
        state: state,
        listener: listener,
        publicUrl: publicUrl,
        origin: origin,
        lastError: lastError,
        ingressSettings: normalizeIngressSettings(data.ingress_settings),
      }
    }

    // 只有 listening 且实际 listener.port 合法、public_url 是合法 http(s) origin 时才有可展示/复制的登录地址。
    function activeIngressOf(status) {
      if (!status || status.state !== 'listening') return null
      var origin = parseHttpOrigin(status.publicUrl)
      if (!origin) return null
      if (!status.listener || !isIngressPortNumber(status.listener.port)) return null
      return { loginUrl: origin.origin + '/__jdxb/login', port: status.listener.port }
    }

    // 只读同源 GET /jdxb-remote/api/status；不读取错误响应体作为状态，区分本机只读/旧版/网络/无效响应。
    function fetchIngressStatus(fetchImpl) {
      var fetcher = fetchImpl || getDefaultFetch()
      if (typeof fetcher !== 'function') return Promise.resolve({ kind: 'unavailable', reason: 'network' })
      var pending
      try {
        pending = fetcher(STATUS_PATH, {
          method: 'GET',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { accept: 'application/json' },
        })
      } catch (error) {
        return Promise.resolve({ kind: 'unavailable', reason: 'network' })
      }
      return Promise.resolve(pending).then(function (response) {
        var status = response && typeof response.status === 'number' ? response.status : 0
        if (status === 401 || status === 403) return { kind: 'local-only' }
        if (status === 404) return { kind: 'unsupported' }
        if (status !== 200) return { kind: 'unavailable', reason: 'host' }
        var reading
        try {
          reading = response && typeof response.json === 'function' ? Promise.resolve(response.json()) : Promise.resolve(null)
        } catch (error) {
          reading = Promise.resolve(null)
        }
        return reading.then(function (body) {
          if (!isPlainObject(body) || body.ok !== true || !isPlainObject(body.data)) return { kind: 'unavailable', reason: 'invalid-response' }
          var parsed = parseIngressStatus(body.data)
          if (!parsed) return { kind: 'unavailable', reason: 'invalid-response' }
          return { kind: 'ready', status: parsed }
        }, function () {
          return { kind: 'unavailable', reason: 'network' }
        })
      }, function () {
        return { kind: 'unavailable', reason: 'network' }
      })
    }

    // 仅用于和已持久化 configured.publicUrl 比较：严格按 new URL(raw).origin 规范化（默认端口/大小写/路径等价均由 URL 规则处理）。
    // 该归一化结果只参与“是否需要同值重试”的判断，绝不拿来展示或拼接登录地址；解析失败或非 http(s) 则不算同 pair。
    function normalizeConfiguredOrigin(raw) {
      if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) return null
      var Ctor = getUrlConstructor()
      if (!Ctor) return null
      var parsed
      try { parsed = new Ctor(raw) } catch (error) { return null }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
      if (!parsed.origin || parsed.origin === 'null') return null
      return parsed.origin
    }

    // 唯一允许的 POST：仅请宿主对已持久化的同值 pair 重新触发单飞重配。无请求体、无自定义密钥/授权头，不读取或回显响应体。
    function retryIngressBinding(fetchImpl) {
      var fetcher = fetchImpl || getDefaultFetch()
      if (typeof fetcher !== 'function') return Promise.resolve({ kind: 'network' })
      var pending
      try {
        pending = fetcher(INGRESS_RETRY_PATH, {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { accept: 'application/json' },
        })
      } catch (error) {
        return Promise.resolve({ kind: 'network' })
      }
      return Promise.resolve(pending).then(function (response) {
        var status = response && typeof response.status === 'number' ? response.status : 0
        if (status === 202) return { kind: 'accepted' }
        if (status === 401 || status === 403) return { kind: 'forbidden' }
        if (status === 404) return { kind: 'unsupported' }
        if (status === 409) return { kind: 'conflict' }
        return { kind: 'failed', status: status >= 100 && status <= 599 ? status : 0 }
      }, function () {
        return { kind: 'network' }
      })
    }

    // 保存后轮询终态：只有 listening + listener.port===目标端口 + public_url===目标 origin 才算成功。
    function classifyIngressPoll(status, attempt) {
      if (!status || !attempt) return { kind: 'pending' }
      if (status.state === 'listening') {
        if (status.listener && status.listener.port === attempt.targetPort && status.origin && status.origin.origin === attempt.targetUrl) return { kind: 'success' }
        return { kind: 'pending' }
      }
      if (status.state === 'error') {
        if (status.lastError && status.lastError.code === 'EADDRINUSE') return { kind: 'in-use' }
        return { kind: 'error' }
      }
      if (status.state === 'unavailable') {
        if (status.lastError && status.lastError.code === 'JDXB_INGRESS_SETTINGS_INVALID') return { kind: 'invalid' }
        return { kind: 'unavailable' }
      }
      if (status.state === 'stopped') return { kind: 'unavailable' }
      return { kind: 'pending' }
    }

    function readStateFromOutcome(outcome) {
      if (outcome.kind === 'ready') return { kind: 'ready', source: outcome.source }
      if (outcome.kind === 'preparing') return { kind: 'preparing' }
      if (outcome.kind === 'local-only') return { kind: 'local-only' }
      if (outcome.kind === 'unsupported') return { kind: 'unsupported' }
      if (outcome.kind === 'unavailable' && outcome.reason === 'network') return { kind: 'network' }
      return { kind: 'unavailable' }
    }

    function readMessageKey(state) {
      if (state.kind === 'checking') return 'read.checking'
      if (state.kind === 'preparing') return 'read.preparing'
      if (state.kind === 'not-ready') return 'read.notReady'
      if (state.kind === 'ready') return state.source === 'legacy-env' || state.source === 'legacy-config' ? 'read.legacy' : 'read.ready'
      if (state.kind === 'network') return 'read.network'
      if (state.kind === 'local-only') return 'read.localOnly'
      if (state.kind === 'unsupported') return 'read.unsupported'
      return 'read.unavailable'
    }

    function formMessageKey(formState) {
      if (formState.status === 'loading') return 'form.loading'
      if (formState.status === 'unavailable') return 'form.unavailable'
      if (formState.writable !== true) return 'form.readOnly'
      return ''
    }

    function createSettingsComponent(ctx, translate) {
      return function DshJdxbAccessKeySettings() {
        var locale = ctx.locale
        var form = ctx.configForms.get(CONFIG_NAMESPACE)
        var initialSnap = form.getSnapshot()
        var remoteInitial = pageIsRemote()
        // 仅用于在宿主切换语言或补注册字典后触发重渲染；translate 每次调用都读取当前活动语言。
        var setLocaleRevision = React.useState(0)[1]
        var sRead = React.useState(function () { return remoteInitial ? { kind: 'local-only' } : { kind: 'checking' } })
        var readState = sRead[0]
        var setReadState = sRead[1]
        var sInput = React.useState('')
        var inputKey = sInput[0]
        var setInputKey = sInput[1]
        var sReveal = React.useState(false)
        var revealed = sReveal[0]
        var setRevealed = sReveal[1]
        var sSaving = React.useState(false)
        var saving = sSaving[0]
        var setSaving = sSaving[1]
        var sNotice = React.useState(null)
        var notice = sNotice[0]
        var setNotice = sNotice[1]
        var sForm = React.useState({ status: initialSnap.status, writable: initialSnap.writable === true, revision: initialSnap.revision })
        var formState = sForm[0]
        var setFormState = sForm[1]

        var aliveRef = React.useRef(false)
        var savingRef = React.useRef(false)
        var editedRef = React.useRef(false)
        var authoritativeRef = React.useRef(null)
        var retryRef = React.useRef(0)
        var retryTimerRef = React.useRef(null)
        var readSeqRef = React.useRef(0)
        var sIngressRead = React.useState(function () { return remoteInitial ? { kind: 'local-only' } : { kind: 'checking' } })
        var ingressRead = sIngressRead[0]
        var setIngressRead = sIngressRead[1]
        var sIngressPort = React.useState('')
        var ingressPortInput = sIngressPort[0]
        var setIngressPortInput = sIngressPort[1]
        var sIngressSaving = React.useState(false)
        var ingressSaving = sIngressSaving[0]
        var setIngressSaving = sIngressSaving[1]
        var sIngressNotice = React.useState(null)
        var ingressNotice = sIngressNotice[0]
        var setIngressNotice = sIngressNotice[1]
        var sIngressAttempt = React.useState(null)
        var ingressAttempt = sIngressAttempt[0]
        var setIngressAttempt = sIngressAttempt[1]
        var sCopyNotice = React.useState(null)
        var copyNotice = sCopyNotice[0]
        var setCopyNotice = sCopyNotice[1]
        var sIngressRetryWarning = React.useState(null)
        var ingressRetryWarning = sIngressRetryWarning[0]
        var setIngressRetryWarning = sIngressRetryWarning[1]
        var ingressReadSeqRef = React.useRef(0)
        var ingressSavingRef = React.useRef(false)
        var ingressPollRef = React.useRef(null)
        var ingressPollSeqRef = React.useRef(0)
        var copySeqRef = React.useRef(0)

        function clearRetryTimer() {
          if (retryTimerRef.current !== null) {
            clearTimeout(retryTimerRef.current)
            retryTimerRef.current = null
          }
        }

        function scheduleRetry() {
          if (!aliveRef.current) return
          var attempt = retryRef.current
          if (attempt >= RETRY_DELAYS.length) {
            retryTimerRef.current = null
            setReadState({ kind: 'not-ready' })
            return
          }
          retryRef.current = attempt + 1
          if (retryTimerRef.current !== null) clearTimeout(retryTimerRef.current)
          retryTimerRef.current = setTimeout(function () {
            retryTimerRef.current = null
            if (!aliveRef.current) return
            void loadKey('auto')
          }, RETRY_DELAYS[attempt])
        }

        function applyOutcome(outcome, mode) {
          if (outcome.kind === 'ready') {
            retryRef.current = 0
            authoritativeRef.current = outcome.key
            setReadState({ kind: 'ready', source: outcome.source })
            // 后台重试不得覆盖用户正在手动输入或正在保存的内容。
            if (mode === 'initial' || (!editedRef.current && !savingRef.current)) {
              editedRef.current = false
              setInputKey(outcome.key)
            }
            return
          }
          if (outcome.kind === 'preparing') {
            setReadState({ kind: 'preparing' })
            scheduleRetry()
            return
          }
          retryRef.current = 0
          setReadState(readStateFromOutcome(outcome))
        }

        function loadKey(mode) {
          var seq = ++readSeqRef.current
          if (mode === 'initial') {
            clearRetryTimer()
            retryRef.current = 0
          }
          var fetcher = getDefaultFetch()
          if (!fetcher) {
            if (aliveRef.current && seq === readSeqRef.current) setReadState(readStateFromOutcome({ kind: 'unavailable', reason: 'network' }))
            return Promise.resolve()
          }
          return fetchAccessKey(fetcher).then(function (outcome) {
            if (!aliveRef.current || seq !== readSeqRef.current) return
            applyOutcome(outcome, mode)
          }, function () {
            if (!aliveRef.current || seq !== readSeqRef.current) return
            setReadState(readStateFromOutcome({ kind: 'unavailable', reason: 'network' }))
          })
        }

        async function refreshAfterAccepted(candidate, mode) {
          var successKey = mode === 'generated' ? 'notice.savedGenerated' : 'notice.savedManual'
          // Host mutate 返回 true 表示已提交并生效；先据此更新当前值与状态，再重新 GET 作为权威显示。
          authoritativeRef.current = candidate
          editedRef.current = false
          retryRef.current = 0
          setInputKey(candidate)
          setReadState({ kind: 'ready', source: 'managed' })
          setNotice({ kind: 'ok', key: successKey })
          var fetcher = getDefaultFetch()
          if (!fetcher) return
          var seq = ++readSeqRef.current
          var outcome
          try {
            outcome = await fetchAccessKey(fetcher)
          } catch (error) {
            return
          }
          if (!aliveRef.current || seq !== readSeqRef.current) return
          if (outcome.kind === 'ready') {
            authoritativeRef.current = outcome.key
            editedRef.current = false
            setReadState({ kind: 'ready', source: outcome.source })
            if (outcome.key !== candidate) {
              setInputKey(outcome.key)
              setNotice({ kind: 'ok', key: 'notice.savedRefreshed' })
            }
          }
        }

        async function refreshAfterFailure(mode) {
          var fetcher = getDefaultFetch()
          if (!fetcher) {
            if (mode === 'generated' && aliveRef.current) {
              authoritativeRef.current = null
              editedRef.current = false
              setInputKey('')
              setReadState(readStateFromOutcome({ kind: 'unavailable', reason: 'network' }))
            }
            return
          }
          var seq = ++readSeqRef.current
          var outcome
          try {
            outcome = await fetchAccessKey(fetcher)
          } catch (error) {
            outcome = { kind: 'unavailable', reason: 'network' }
          }
          if (!aliveRef.current || seq !== readSeqRef.current) return
          if (outcome.kind === 'ready') {
            authoritativeRef.current = outcome.key
            setReadState({ kind: 'ready', source: outcome.source })
            if (mode === 'generated') {
              editedRef.current = false
              setInputKey(outcome.key)
            }
            return
          }
          // 保存未生效后无法确认旧值仍有效：丢弃缓存，避免把未持久化的候选或过期值当成当前值。
          authoritativeRef.current = null
          var next = readStateFromOutcome(outcome)
          setReadState(next)
          if (mode === 'generated') {
            editedRef.current = false
            setInputKey('')
          }
          if (outcome.kind === 'preparing') scheduleRetry()
        }

        async function saveCandidate(candidate, mode) {
          if (savingRef.current) return
          var snap = null
          try {
            snap = form.getSnapshot()
          } catch (error) {
            snap = null
          }
          if (!snap || snap.status !== 'ready' || snap.writable !== true || typeof snap.revision !== 'number') {
            if (mode === 'generated') {
              editedRef.current = false
              setInputKey(authoritativeRef.current || '')
            }
            setNotice({ kind: 'error', key: mode === 'generated' ? 'notice.notWritableGenerated' : 'notice.notWritableManual' })
            return
          }
          savingRef.current = true
          clearRetryTimer()
          readSeqRef.current++
          setSaving(true)
          setNotice({ kind: 'saving', key: mode === 'generated' ? 'notice.savingGenerated' : 'notice.savingManual' })
          try {
            var accepted
            try {
              accepted = await form.mutate([{ op: 'set', path: ['jdxb', 'managedAccessSecret'], value: candidate }], snap.revision)
            } catch (error) {
              if (!aliveRef.current) return
              if (mode === 'generated') {
                editedRef.current = false
                setInputKey(authoritativeRef.current || '')
              }
              setNotice({ kind: 'error', key: mode === 'generated' ? 'notice.rejectedGenerated' : 'notice.rejectedManual' })
              return
            }
            if (!aliveRef.current) return
            if (accepted !== true) {
              if (mode === 'generated') {
                editedRef.current = false
                setInputKey(authoritativeRef.current || '')
              }
              setNotice({ kind: 'error', key: 'notice.refused' })
              await refreshAfterFailure(mode)
              return
            }
            await refreshAfterAccepted(candidate, mode)
          } finally {
            savingRef.current = false
            if (aliveRef.current) setSaving(false)
          }
        }

        function handleInput(event) {
          editedRef.current = true
          var value = event && event.target && typeof event.target.value === 'string' ? event.target.value : ''
          setInputKey(value)
          setNotice(null)
        }

        function handleToggleReveal() {
          setRevealed(!revealed)
        }

        function handleGenerate() {
          if (savingRef.current) return
          var candidate
          try {
            candidate = generateAccessKey()
          } catch (error) {
            setNotice({ kind: 'error', key: 'notice.cryptoFailed' })
            return
          }
          editedRef.current = false
          setInputKey(candidate)
          void saveCandidate(candidate, 'generated')
        }

        function handleSave() {
          if (savingRef.current) return
          var candidate = inputKey
          var check = validateAccessSecret(candidate)
          if (!check.ok) {
            setNotice({ kind: 'error', field: 'input', key: 'validation.' + check.code })
            return
          }
          void saveCandidate(candidate, 'manual')
        }

        function clearIngressPollTimers(poll) {
          if (!poll) return
          if (poll.intervalTimer !== null && poll.intervalTimer !== undefined) {
            clearTimeout(poll.intervalTimer)
            poll.intervalTimer = null
          }
          if (poll.deadlineTimer !== null && poll.deadlineTimer !== undefined) {
            clearTimeout(poll.deadlineTimer)
            poll.deadlineTimer = null
          }
        }

        function cancelIngressPoll() {
          ingressPollSeqRef.current++
          var poll = ingressPollRef.current
          ingressPollRef.current = null
          clearIngressPollTimers(poll)
        }

        function loadIngressStatus(mode) {
          var seq = ++ingressReadSeqRef.current
          return fetchIngressStatus().then(function (outcome) {
            if (!aliveRef.current || seq !== ingressReadSeqRef.current) return
            setIngressRead(outcome)
          }, function () {
            if (!aliveRef.current || seq !== ingressReadSeqRef.current) return
            setIngressRead({ kind: 'unavailable', reason: 'network' })
          })
        }

        function finishIngressPoll(poll, result) {
          if (!aliveRef.current || ingressPollRef.current !== poll || poll.seq !== ingressPollSeqRef.current) return
          clearIngressPollTimers(poll)
          ingressPollRef.current = null
          ingressPollSeqRef.current++
          ingressSavingRef.current = false
          setIngressSaving(false)
          setCopyNotice(null)
          setIngressRetryWarning(null)
          copySeqRef.current++
          var kind = result && result.kind
          if (kind === 'success') {
            setIngressRead({ kind: 'ready', status: result.status })
            setIngressNotice({ kind: 'ok', reason: 'applied', key: 'ingress.notice.ok', values: { port: poll.targetPort } })
          } else if (kind === 'in-use') {
            setIngressRead({ kind: 'ready', status: result.status })
            setIngressNotice({ kind: 'error', reason: 'in-use', key: 'ingress.status.errorInUse', values: { port: poll.targetPort } })
          } else if (kind === 'invalid') {
            setIngressRead({ kind: 'ready', status: result.status })
            setIngressNotice({ kind: 'error', reason: 'invalid-config', key: 'ingress.notice.invalidConfig' })
          } else if (kind === 'error' || kind === 'unavailable') {
            var code = result.status && result.status.lastError && result.status.lastError.code ? result.status.lastError.code : translate('ingress.errorCodeUnknown')
            setIngressRead({ kind: 'ready', status: result.status })
            setIngressNotice({ kind: 'error', reason: 'not-effective', key: 'ingress.notice.unconfirmedCode', values: { code: code } })
          } else if (kind === 'permission') {
            setIngressRead({ kind: 'local-only' })
            setIngressNotice({ kind: 'error', reason: 'permission', key: 'ingress.notice.permission' })
          } else if (kind === 'unsupported') {
            setIngressRead({ kind: 'unsupported' })
            setIngressNotice({ kind: 'error', reason: 'unsupported', key: 'ingress.notice.unsupported' })
          } else if (kind === 'timeout') {
            setIngressRead({ kind: 'checking' })
            setIngressNotice({ kind: 'timeout', reason: 'timeout', key: 'ingress.notice.timeout', values: { port: poll.targetPort } })
            void loadIngressStatus('refresh')
          }
        }

        function scheduleIngressPoll(poll) {
          if (!aliveRef.current || ingressPollRef.current !== poll || poll.seq !== ingressPollSeqRef.current) return
          if (poll.intervalTimer !== null) clearTimeout(poll.intervalTimer)
          poll.intervalTimer = setTimeout(function () {
            poll.intervalTimer = null
            if (!aliveRef.current || ingressPollRef.current !== poll || poll.seq !== ingressPollSeqRef.current) return
            void pollIngressOnce(poll)
          }, STATUS_POLL_INTERVAL_MS)
        }

        function requestIngressRetry(poll) {
          if (!aliveRef.current || ingressPollRef.current !== poll || poll.seq !== ingressPollSeqRef.current || poll.retryPending) return
          poll.retryPending = true
          var pending
          try {
            pending = retryIngressBinding()
          } catch (error) {
            pending = Promise.resolve({ kind: 'network' })
          }
          Promise.resolve(pending).then(function (outcome) {
            if (!aliveRef.current || ingressPollRef.current !== poll || poll.seq !== ingressPollSeqRef.current) return
            poll.retryPending = false
            var kind = outcome && outcome.kind
            if (kind === 'accepted') {
              setIngressRetryWarning(null)
            } else {
              setIngressRetryWarning({ kind: kind === 'forbidden' ? 'forbidden' : kind === 'unsupported' ? 'unsupported' : kind === 'network' ? 'network' : 'failed', key: 'ingress.retry.failed' })
            }
            scheduleIngressPoll(poll)
          }, function () {
            if (!aliveRef.current || ingressPollRef.current !== poll || poll.seq !== ingressPollSeqRef.current) return
            poll.retryPending = false
            setIngressRetryWarning({ kind: 'network', key: 'ingress.retry.failed' })
            scheduleIngressPoll(poll)
          })
        }

        function pollIngressOnce(poll) {
          return fetchIngressStatus().then(function (outcome) {
            if (!aliveRef.current || ingressPollRef.current !== poll || poll.seq !== ingressPollSeqRef.current) return
            if (outcome.kind === 'local-only') { finishIngressPoll(poll, { kind: 'permission' }); return }
            if (outcome.kind === 'unsupported') { finishIngressPoll(poll, { kind: 'unsupported' }); return }
            if (outcome.kind !== 'ready') { scheduleIngressPoll(poll); return }
            var verdict = classifyIngressPoll(outcome.status, poll)
            if (verdict.kind === 'pending') {
              setIngressRead({ kind: 'ready', status: outcome.status })
              scheduleIngressPoll(poll)
              return
            }
            finishIngressPoll(poll, { kind: verdict.kind, status: outcome.status })
          }, function () {
            if (!aliveRef.current || ingressPollRef.current !== poll || poll.seq !== ingressPollSeqRef.current) return
            scheduleIngressPoll(poll)
          })
        }

        function handleIngressPortInput(event) {
          if (ingressSavingRef.current) return
          var value = event && event.target && typeof event.target.value === 'string' ? event.target.value : ''
          setIngressPortInput(value)
          setIngressNotice(null)
          setCopyNotice(null)
        }

        function handleCopyIngressUrl() {
          if (ingressSavingRef.current) return
          var target = activeIngressOf(ingressRead && ingressRead.kind === 'ready' ? ingressRead.status : null)
          if (!target) return
          var seq = ++copySeqRef.current
          setCopyNotice(null)
          var clipboard = getDefaultClipboard()
          if (!clipboard || typeof clipboard.writeText !== 'function') {
            if (aliveRef.current && seq === copySeqRef.current) setCopyNotice({ kind: 'error', key: 'ingress.copy.failed' })
            return
          }
          var pending
          try {
            pending = clipboard.writeText(target.loginUrl)
          } catch (error) {
            if (aliveRef.current && seq === copySeqRef.current) setCopyNotice({ kind: 'error', key: 'ingress.copy.failed' })
            return
          }
          Promise.resolve(pending).then(function () {
            if (!aliveRef.current || seq !== copySeqRef.current) return
            setCopyNotice({ kind: 'ok', key: 'ingress.copy.done' })
          }, function () {
            if (!aliveRef.current || seq !== copySeqRef.current) return
            setCopyNotice({ kind: 'error', key: 'ingress.copy.failed' })
          })
        }

        async function handleSaveIngressPort() {
          if (ingressSavingRef.current) return
          var read = ingressRead
          if (!read || read.kind !== 'ready') return
          var view = read.status
          var settings = view.ingressSettings
          if (!settings || settings.editable !== true) return
          var baseOrigin = parseHttpOrigin(view.publicUrl)
          if (!baseOrigin) return
          var configured = settings.configured || null
          var wasInUse = !remoteInitial && view.state === 'error' && view.listener === null && view.lastError !== null && view.lastError.code === 'EADDRINUSE'
          var noEnvOverride = !settings.envOverrides || (settings.envOverrides.ingressPort !== true && settings.envOverrides.publicUrl !== true)
          var check = validateIngressPort(ingressPortInput)
          if (!check.ok) {
            setIngressNotice({ kind: 'error', reason: 'validation', field: 'port', key: 'ingress.validation.' + check.code })
            return
          }
          var snap = null
          try { snap = form.getSnapshot() } catch (error) { snap = null }
          if (!snap || snap.status !== 'ready' || snap.writable !== true || typeof snap.revision !== 'number' || !Number.isFinite(snap.revision)) {
            setIngressNotice({ kind: 'error', reason: 'not-writable', key: 'ingress.notice.notWritable' })
            return
          }
          var targetPort = check.port
          var targetUrl = buildIngressTargetUrl(view.publicUrl, targetPort)
          if (!targetUrl) {
            setIngressNotice({ kind: 'error', reason: 'validation', field: 'port', key: 'ingress.validation.format' })
            return
          }
          var configuredOrigin = configured ? normalizeConfiguredOrigin(configured.publicUrl) : null
          var needsSameValueRetry = wasInUse && noEnvOverride && configured !== null && configured.ingressPort === targetPort && configuredOrigin !== null && configuredOrigin === targetUrl
          ingressSavingRef.current = true
          cancelIngressPoll()
          setIngressSaving(true)
          setIngressAttempt({ port: targetPort, url: targetUrl })
          setIngressNotice({ kind: 'saving', reason: 'saving', key: 'ingress.notice.saving' })
          setCopyNotice(null)
          setIngressRetryWarning(null)
          copySeqRef.current++
          var accepted
          try {
            accepted = await form.mutate([
              { op: 'set', path: ['jdxb', 'ingressPort'], value: targetPort },
              { op: 'set', path: ['jdxb', 'publicUrl'], value: targetUrl },
            ], snap.revision)
          } catch (error) {
            ingressSavingRef.current = false
            if (!aliveRef.current) return
            setIngressSaving(false)
            setIngressNotice({ kind: 'error', reason: 'rejected', key: 'ingress.notice.rejected' })
            return
          }
          if (!aliveRef.current) {
            ingressSavingRef.current = false
            return
          }
          if (accepted !== true) {
            ingressSavingRef.current = false
            setIngressSaving(false)
            setIngressNotice({ kind: 'error', reason: 'refused', key: 'ingress.notice.refused' })
            return
          }
          var seq = ++ingressPollSeqRef.current
          var poll = { seq: seq, targetPort: targetPort, targetUrl: targetUrl, intervalTimer: null, deadlineTimer: null, retryPending: false }
          ingressPollRef.current = poll
          setIngressNotice({ kind: 'pending', reason: 'switching', key: 'ingress.notice.switching', values: { port: targetPort } })
          poll.deadlineTimer = setTimeout(function () {
            if (!aliveRef.current || ingressPollRef.current !== poll || poll.seq !== ingressPollSeqRef.current) return
            poll.deadlineTimer = null
            finishIngressPoll(poll, { kind: 'timeout' })
          }, STATUS_POLL_TIMEOUT_MS)
          // 真实 DSH 对同值 set 为 no-op，不触发 volatile 事件：仅“错误占用终态 + 目标等于已持久化 configured pair”才先请求宿主同值重试。
          if (needsSameValueRetry) {
            requestIngressRetry(poll)
          } else {
            scheduleIngressPoll(poll)
          }
        }

        React.useEffect(function () {
          aliveRef.current = true
          function sync() {
            if (!aliveRef.current) return
            var snap = form.getSnapshot()
            setFormState({ status: snap.status, writable: snap.writable === true, revision: snap.revision })
          }
          sync()
          var unsubscribe = typeof form.subscribe === 'function' ? form.subscribe(sync) : function () {}
          var unsubscribeLocale = null
          if (locale && typeof locale.subscribe === 'function') {
            unsubscribeLocale = locale.subscribe(function () {
              if (!aliveRef.current) return
              setLocaleRevision(function (n) { return n + 1 })
            })
          }
          if (!remoteInitial) {
            void loadKey('initial')
            void loadIngressStatus('initial')
          }
          return function () {
            aliveRef.current = false
            readSeqRef.current++
            clearRetryTimer()
            authoritativeRef.current = null
            editedRef.current = false
            ingressReadSeqRef.current++
            copySeqRef.current++
            ingressSavingRef.current = false
            cancelIngressPoll()
            try {
              if (typeof unsubscribe === 'function') unsubscribe()
            } catch (error) {
              // 卸载清理失败不影响已释放的组件。
            }
            try {
              if (typeof unsubscribeLocale === 'function') unsubscribeLocale()
            } catch (error) {
              // 同上。
            }
          }
        }, [])

        var locked = readState.kind === 'local-only'
        var canWrite = formState.status === 'ready' && formState.writable === true && !locked
        var buttonsDisabled = saving || !canWrite
        var inputDisabled = saving || locked
        var formKey = formMessageKey(formState)
        var formMessage = formKey ? translate(formKey) : ''
        var readMuted = readState.kind === 'checking' || readState.kind === 'preparing' || readState.kind === 'ready'
        var readStyle = Object.assign({}, S.status, { color: readMuted ? C.muted : C.warn })
        var noticeColor = notice && notice.kind === 'ok' ? C.ok : notice && notice.kind === 'error' ? C.bad : C.muted
        var noticeStyle = Object.assign({}, S.notice, { color: noticeColor })
        var inputStyle = Object.assign({}, S.input, notice && notice.field === 'input' ? { borderColor: C.bad } : null, disabledStyle(inputDisabled))

        function renderIngressSection() {
          var outcome = ingressRead || { kind: 'checking' }
          var ready = outcome.kind === 'ready'
          var model = ready ? outcome.status : null
          var settings = ready ? model.ingressSettings : null
          var baseOrigin = ready ? parseHttpOrigin(model.publicUrl) : null
          var active = ready ? activeIngressOf(model) : null
          var polling = ingressSaving && ingressNotice !== null && ingressNotice.kind === 'pending'
          var showActive = !!(ready && active && !ingressSaving)
          var attemptPort = ingressAttempt && isIngressPortNumber(ingressAttempt.port) ? ingressAttempt.port : null
          var configuredPort = settings && settings.configured && isIngressPortNumber(settings.configured.ingressPort) ? settings.configured.ingressPort : null
          var targetPort = attemptPort !== null ? attemptPort : configuredPort
          var formReady = formState.status === 'ready' && formState.writable === true && typeof formState.revision === 'number' && Number.isFinite(formState.revision)
          var canEdit = !remoteInitial && ready && settings !== null && settings.editable === true && baseOrigin !== null && formReady
          var controlsDisabled = ingressSaving || !canEdit
          var portCheckFailed = !!(ingressNotice && ingressNotice.field === 'port' && ingressNotice.kind === 'error')
          var summary
          if (polling) {
            summary = { kind: 'switching', key: 'ingress.notice.switching', values: { port: targetPort !== null ? targetPort : translate('ingress.port.unknown') } }
          } else if (ready) {
            if (model.state === 'listening') {
              summary = active ? { kind: 'listening', key: 'ingress.status.listening' } : { kind: 'invalid', key: 'ingress.status.listeningInvalid' }
            } else if (model.state === 'starting') {
              summary = targetPort !== null ? { kind: 'starting', key: 'ingress.status.startingPort', values: { port: targetPort } } : { kind: 'starting', key: 'ingress.status.starting' }
            } else if (model.state === 'stopping') {
              summary = { kind: 'starting', key: 'ingress.status.stopping' }
            } else if (model.state === 'error') {
              var errCode = model.lastError ? model.lastError.code : null
              if (errCode === 'EADDRINUSE') summary = { kind: 'error', key: 'ingress.status.errorInUse', values: { port: targetPort !== null ? targetPort : translate('ingress.port.unknown') } }
              else summary = { kind: 'error', key: 'ingress.status.errorOther', values: { code: errCode || translate('ingress.errorCodeUnknown') } }
            } else if (model.state === 'unavailable') {
              var unavailableCode = model.lastError ? model.lastError.code : null
              if (unavailableCode === 'JDXB_INGRESS_SETTINGS_INVALID') summary = { kind: 'unavailable', key: 'ingress.status.errorInvalid' }
              else summary = { kind: 'unavailable', key: 'ingress.status.errorUnavailable', values: { code: unavailableCode || translate('ingress.errorCodeUnknown') } }
            } else {
              summary = { kind: 'stopped', key: 'ingress.status.stopped' }
            }
          } else if (outcome.kind === 'local-only') {
            summary = { kind: 'local-only', key: 'ingress.status.localOnly' }
          } else if (outcome.kind === 'unsupported') {
            summary = { kind: 'unsupported', key: 'ingress.status.unsupported' }
          } else if (outcome.kind === 'unavailable') {
            if (outcome.reason === 'network') summary = { kind: 'network', key: 'ingress.status.network' }
            else if (outcome.reason === 'invalid-response') summary = { kind: 'invalid', key: 'ingress.status.invalid' }
            else summary = { kind: 'unavailable', key: 'ingress.status.unavailable' }
          } else {
            summary = { kind: 'loading', key: 'ingress.status.loading' }
          }
          var summaryColor = C.warn
          if (summary.kind === 'loading' || summary.kind === 'starting' || summary.kind === 'switching') summaryColor = C.muted
          else if (summary.kind === 'listening') summaryColor = C.ok
          else if (summary.kind === 'error' || summary.kind === 'invalid') summaryColor = C.bad
          var readonlyKey = ''
          if (!ingressSaving && ready) {
            if (!settings) readonlyKey = 'ingress.readonly.unsupported'
            else if (settings.editable !== true) {
              var reasons = settings.reasons || []
              var envPort = settings.envOverrides.ingressPort || reasons.indexOf('ENV_JDXB_INGRESS_PORT') !== -1
              var envUrl = settings.envOverrides.publicUrl || reasons.indexOf('ENV_JDXB_PUBLIC_URL') !== -1
              if (envPort && envUrl) readonlyKey = 'ingress.readonly.envBoth'
              else if (envPort) readonlyKey = 'ingress.readonly.envPort'
              else if (envUrl) readonlyKey = 'ingress.readonly.envUrl'
              else if (reasons.indexOf('PLUGIN_STOPPED') !== -1) readonlyKey = 'ingress.readonly.stopped'
              else readonlyKey = 'ingress.readonly.disabled'
            } else if (!baseOrigin) readonlyKey = 'ingress.readonly.noUrl'
            else if (formState.status === 'loading') readonlyKey = 'ingress.readonly.formLoading'
            else if (formState.status === 'unavailable') readonlyKey = 'ingress.readonly.formUnavailable'
            else if (formState.status !== 'ready') readonlyKey = 'ingress.readonly.formNotReady'
            else if (formState.writable !== true) readonlyKey = 'ingress.readonly.formReadOnly'
            else if (typeof formState.revision !== 'number' || !Number.isFinite(formState.revision)) readonlyKey = 'ingress.readonly.formNotReady'
          }
          var children = [
            h('h3', { id: 'jdxb-ingress-title', style: S.title, 'data-jdxb-ingress-title': '' }, translate('ingress.title')),
            h('p', { style: S.lead }, translate('ingress.lead')),
            h('p', { style: Object.assign({}, S.status, { color: summaryColor }), role: 'status', 'aria-live': 'polite', 'data-jdxb-ingress-status': summary.kind }, formatMessage(translate(summary.key), summary.values)),
          ]
          if (showActive && active) {
            children.push(
              h('div', { style: S.ingressField },
                h('span', { style: S.ingressLabel }, translate('ingress.address.label')),
                h('code', { style: S.ingressValue, 'data-jdxb-ingress-login-url': '' }, active.loginUrl)),
              h('div', { style: S.ingressField },
                h('span', { style: S.ingressLabel }, translate('ingress.port.actual')),
                h('span', { style: S.ingressPortValue, 'data-jdxb-ingress-actual-port': '' }, String(active.port))))
          } else if (ready && targetPort !== null) {
            children.push(h('div', { style: S.ingressField },
              h('span', { style: S.ingressLabel }, translate('ingress.port.target')),
              h('span', { style: S.ingressPortValue, 'data-jdxb-ingress-target-port': '' }, String(targetPort))))
          }
          var copyDisabled = !showActive || ingressSaving
          children.push(h('div', { style: S.actions },
            h('button', {
              type: 'button',
              style: buttonStyle('secondary', copyDisabled),
              onClick: handleCopyIngressUrl,
              disabled: copyDisabled,
              'data-jdxb-copy-ingress-url': '',
            }, translate('ingress.action.copy'))))
          if (copyNotice) {
            children.push(h('p', {
              style: Object.assign({}, S.notice, { color: copyNotice.kind === 'ok' ? C.ok : C.bad }),
              role: copyNotice.kind === 'ok' ? 'status' : 'alert',
              'aria-live': copyNotice.kind === 'ok' ? 'polite' : 'assertive',
              'data-jdxb-copy-notice': copyNotice.kind,
            }, translate(copyNotice.key)))
          }
          var portCheck = validateIngressPort(ingressPortInput)
          var saveDisabled = controlsDisabled || !portCheck.ok
          var actionKey = ingressSaving ? (polling ? 'ingress.action.applying' : 'ingress.action.saving') : 'ingress.action.save'
          var portDescribedBy = 'jdxb-ingress-port-hint' + (portCheckFailed ? ' jdxb-ingress-port-error' : '')
          var inputProps = {
            id: 'jdxb-ingress-port-input',
            type: 'text',
            inputMode: 'numeric',
            value: ingressPortInput,
            onChange: handleIngressPortInput,
            disabled: controlsDisabled,
            placeholder: translate('ingress.port.placeholder'),
            'aria-label': translate('ingress.port.inputLabel'),
            'aria-invalid': portCheckFailed ? 'true' : 'false',
            'aria-describedby': portDescribedBy,
            autoComplete: 'off',
            spellCheck: false,
            style: Object.assign({}, S.input, portCheckFailed ? { borderColor: C.bad } : null, disabledStyle(controlsDisabled)),
            'data-jdxb-ingress-port-input': '',
          }
          if (ingressSaving) inputProps['aria-busy'] = 'true'
          children.push(h('div', { style: S.ingressEdit },
            h('label', { htmlFor: 'jdxb-ingress-port-input', style: S.ingressLabel }, translate('ingress.port.inputLabel')),
            h('div', { style: S.inputRow },
              h('input', inputProps),
              h('button', {
                type: 'button',
                style: buttonStyle('primary', saveDisabled),
                onClick: handleSaveIngressPort,
                disabled: saveDisabled,
                'aria-busy': ingressSaving ? 'true' : 'false',
                'data-jdxb-save-ingress-port': '',
              }, translate(actionKey))),
            h('p', { id: 'jdxb-ingress-port-hint', style: S.ingressHint }, translate('ingress.port.hint'))))
          if (readonlyKey) {
            children.push(h('p', {
              style: Object.assign({}, S.status, { color: C.warn }),
              role: 'note',
              'data-jdxb-ingress-disabled-reason': readonlyKey,
            }, translate(readonlyKey)))
          }
          if (ingressNotice) {
            var noticeKey = ingressNotice.key
            var noticeValues = ingressNotice.values || {}
            var noticeKind = ingressNotice.kind
            var noticeIsAlert = noticeKind === 'error' || noticeKind === 'timeout'
            var noticeColor = noticeKind === 'ok' ? C.ok : noticeIsAlert ? C.bad : C.muted
            var noticeProps = {
              style: Object.assign({}, S.notice, { color: noticeColor }),
              role: noticeIsAlert ? 'alert' : 'status',
              'aria-live': noticeIsAlert ? 'assertive' : 'polite',
              'data-jdxb-ingress-notice': noticeKind,
              'data-jdxb-ingress-outcome': ingressNotice.reason || '',
            }
            if (ingressNotice.field === 'port') noticeProps.id = 'jdxb-ingress-port-error'
            children.push(h('p', noticeProps, formatMessage(translate(noticeKey), noticeValues)))
          }
          if (ingressRetryWarning) {
            children.push(h('p', {
              style: Object.assign({}, S.notice, { color: C.warn }),
              role: 'status',
              'aria-live': 'polite',
              'data-jdxb-ingress-retry-warning': ingressRetryWarning.kind || 'failed',
            }, translate(ingressRetryWarning.key || 'ingress.retry.failed')))
          }
          return h('section', {
            style: S.ingressSection,
            'data-jdxb-ingress-settings': '',
            'aria-labelledby': 'jdxb-ingress-title',
            'data-jdxb-ingress-editable': canEdit ? 'true' : 'false',
          }, children)
        }

        return h('section', {
          style: S.card,
          'data-jdxb-access-settings': '',
          'aria-labelledby': 'jdxb-access-key-title',
        },
        h('h3', { id: 'jdxb-access-key-title', style: S.title }, translate('title')),
        h('p', { style: S.lead }, translate('lead')),
        h('p', { style: readStyle, role: 'status', 'aria-live': 'polite', 'data-jdxb-key-status': readState.kind }, translate(readMessageKey(readState))),
        h('div', { style: S.inputRow },
          h('input', {
            type: revealed ? 'text' : 'password',
            value: inputKey,
            onChange: handleInput,
            disabled: inputDisabled,
            placeholder: translate('field.placeholder'),
            'aria-label': translate('field.label'),
            autoComplete: 'off',
            autoCapitalize: 'off',
            autoCorrect: 'off',
            spellCheck: false,
            style: inputStyle,
            'data-jdxb-access-key-input': '',
          }),
          h('button', {
            type: 'button',
            style: buttonStyle('secondary', locked, S.reveal),
            onClick: handleToggleReveal,
            disabled: locked,
            'aria-pressed': revealed ? 'true' : 'false',
            'aria-label': translate(revealed ? 'aria.hideKey' : 'aria.showKey'),
            'data-jdxb-reveal-key': '',
          }, translate(revealed ? 'action.hide' : 'action.show'))),
        formMessage ? h('p', { style: Object.assign({}, S.status, { color: C.muted }), role: 'status', 'data-jdxb-form-status': formState.status }, formMessage) : null,
        h('div', { style: S.actions },
          h('button', {
            type: 'button',
            style: buttonStyle('secondary', buttonsDisabled),
            onClick: handleGenerate,
            disabled: buttonsDisabled,
            'data-jdxb-generate-key': '',
          }, translate('action.generate')),
          h('button', {
            type: 'button',
            style: buttonStyle('primary', buttonsDisabled),
            onClick: handleSave,
            disabled: buttonsDisabled,
            'data-jdxb-save-key': '',
          }, translate(saving ? 'action.saving' : 'action.save'))),
        notice ? h('p', {
          style: noticeStyle,
          role: notice.kind === 'error' ? 'alert' : 'status',
          'aria-live': notice.kind === 'error' ? 'assertive' : 'polite',
          'data-jdxb-key-notice': notice.kind,
        }, translate(notice.key)) : null,
        renderIngressSection())
      }
    }

    module.exports.name = 'uumit-remote'
    module.exports.inject = ['slots', 'configForms', 'locale']
    module.exports.apply = function apply(ctx) {
      if (!ctx || !ctx.slots || typeof ctx.slots.inject !== 'function') return
      var locale = ctx.locale
      if (locale && typeof locale.register === 'function') {
        var installMessages = function () { return locale.register(LOCALE_NAMESPACE, MESSAGES) }
        if (typeof ctx.effect === 'function') ctx.effect(installMessages, 'dsh-jdxb: access-key dictionaries')
        else installMessages()
      }
      var translate = createTranslator(locale)
      var Settings = createSettingsComponent(ctx, translate)
      ctx.slots.inject(SLOT_NAME, function () {
        try {
          return ctx.slots.register({ name: SLOT_NAME, key: BUNDLE_KEY }, Settings)
        } catch (error) {
          return function () {}
        }
      })
    }
    module.exports.generateAccessKey = generateAccessKey
    module.exports.validateAccessSecret = validateAccessSecret
    module.exports.fetchAccessKey = fetchAccessKey
    module.exports.ACCESS_KEY_PATH = ACCESS_KEY_PATH
    module.exports.SECRET_PATH = SECRET_PATH.slice()
    module.exports.RETRY_DELAYS = RETRY_DELAYS.slice()
    module.exports.fetchIngressStatus = fetchIngressStatus
    module.exports.retryIngressBinding = retryIngressBinding
    module.exports.normalizeConfiguredOrigin = normalizeConfiguredOrigin
    module.exports.STATUS_PATH = STATUS_PATH
    module.exports.INGRESS_RETRY_PATH = INGRESS_RETRY_PATH
    module.exports.STATUS_POLL_INTERVAL_MS = STATUS_POLL_INTERVAL_MS
    module.exports.STATUS_POLL_TIMEOUT_MS = STATUS_POLL_TIMEOUT_MS
    module.exports.validateIngressPort = validateIngressPort
    module.exports.buildIngressLoginUrl = buildIngressLoginUrl
    module.exports.buildIngressTargetUrl = buildIngressTargetUrl
    module.exports.activeIngressOf = activeIngressOf
    module.exports.classifyIngressPoll = classifyIngressPoll
    return module.exports
  },
})
