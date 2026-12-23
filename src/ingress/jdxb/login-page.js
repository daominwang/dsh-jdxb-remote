// 最小自包含登录页：仅一个密码输入框与提交按钮，无脚本、无外部资源、无 DSH 内容。
export const LOGIN_PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"

export const LOGIN_PAGE_HTML = [
  '<!doctype html>',
  '<html lang="zh-CN">',
  '<head>',
  '<meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width, initial-scale=1">',
  '<title>远程访问登录</title>',
  '<style>',
  'body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#f6f7f9;color:#1f2328;margin:0;display:grid;place-items:center;min-height:100vh}',
  'main{background:#fff;border:1px solid #d0d7de;border-radius:12px;padding:28px 24px;width:min(22rem,calc(100vw - 32px));box-shadow:0 8px 24px rgba(31,35,40,.08)}',
  'h1{font-size:1.15rem;margin:0 0 8px}',
  'p{font-size:.9rem;color:#57606a;margin:0 0 18px;line-height:1.5}',
  'label{display:block;font-size:.85rem;margin:0 0 6px}',
  'input[type=password]{box-sizing:border-box;width:100%;padding:10px 12px;font-size:1rem;border:1px solid #d0d7de;border-radius:8px;margin-bottom:14px}',
  'button{width:100%;padding:10px 12px;font-size:1rem;border:0;border-radius:8px;background:#1f6feb;color:#fff;cursor:pointer}',
  'button:hover{background:#1a5fd0}',
  '</style>',
  '</head>',
  '<body>',
  '<main>',
  '<h1>远程访问登录</h1>',
  '<p>请输入本机配置的访问秘密以继续。</p>',
  '<form method="post" action="/__jdxb/session">',
  '<label for="access_secret">访问秘密</label>',
  '<input type="password" id="access_secret" name="access_secret" autocomplete="current-password" required autofocus>',
  '<button type="submit">登录</button>',
  '</form>',
  '</main>',
  '</body>',
  '</html>',
  '',
].join('\n')

export function sendLoginPage(res) {
  const body = Buffer.from(LOGIN_PAGE_HTML, 'utf8')
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
    'content-security-policy': LOGIN_PAGE_CSP,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
  })
  res.end(body)
}
