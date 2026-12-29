# サーバーの停止と復帰

サーバーが止まると、開いたままの画面につながらないことが出る。戻ると、読み込み直さずに会話が読めて、次の1通が送れる。

## Sub-features

- `connection-down` サーバーを止めると、会話の中と外につながらないと出る
- `connection-recover` サーバーが戻ると、読み込み直さずに会話が読め、次の1通が送れる

## How to get to it (user POV)

- CoSを開いている間に、サーバーが止まる

## Driving it with cos-verify

Preconditions:

- `launch`と`doctor`が通っている

`caffeinate -i bun .claude/skills/verify-cos/scripts/cos-verify.ts drive connection`が、次の順に操作する。

- **止める。** 1通送って終わったら、サーバーのプロセスを止める。会話の画面に`[data-part="connection-lost"]`が出る。新しい会話の画面に移ると`[data-part="connection-problem"][data-problem="unreachable"]`が出る
- **戻す。** 会話の一覧から元の会話に戻り、同じポートでサーバーを起動する。ページを読み込み直さずに`data-run-status="done"`になり、表示が消える。もう1通送れる

証拠は`connection-01-server-down-conversation.png`から`connection-03-recovered.png`に残る。

## Gotchas

- 切断の表示は、5秒続いてから出る。会話の外では一覧の読み込み（4秒おき）の失敗で気づくので、出るまで10秒ほどかかる
- 止まっている間の失敗は、ブラウザのコンソールにエラーとして残る。この機能では、エラーが無いことは見ない
