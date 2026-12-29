// 持ち主でない人がログインしたときの画面。画面のファイルもサーバーのデータも読まず、この文だけを返す。
const PAGE = `<!doctype html>
<html lang="ja">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>使う権限がありません</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:20vh auto;padding:0 1.5rem;line-height:1.7}</style>
<main data-part="not-owner">
<h1>使う権限がありません</h1>
<p>ログインはできましたが、このアカウントではこのサイトを使えません。</p>
<p><a href="/cdn-cgi/access/logout">ログアウトする</a></p>
</main>
</html>
`;

export function notOwnerPage(): Response {
  return new Response(PAGE, {
    status: 403,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
    },
  });
}
