# サーバーの停止と復帰

サーバーが止まると、開いたままの画面につながらないことが出る。戻ると、読み込み直さずに会話が読めて、次の1通が送れる。

## Sub-features

- `connection-down` サーバーを止めると、会話の中でも外でも、見出しの横につながらないと出る
- `connection-recover` サーバーが戻ると、読み込み直さずに会話が読め、次の1通が送れる

## How to get to it (user POV)

- CoSを開いている間に、サーバーが止まる

## Driving it with cos-verify

Preconditions:

- `launch`と`doctor`が通っている

`caffeinate -i bun .claude/skills/verify-cos/scripts/cos-verify.ts drive connection`が、次の順に操作する。

- **止める。** 1通送って終わったら、サーバーのプロセスを止める。会話の画面で「CoS」の横に`[data-part="connection-problem"][data-problem="unreachable"]`が出る。会話の中に帯は出ず、入力欄は動かない。押すと中身（`[data-part="update-detail"]`）が開く。390pxでは header に出る。新しい会話の画面に移っても出ている
- **戻す。** 会話の一覧から元の会話に戻り、同じポートでサーバーを起動する。ページを読み込み直さずに`data-run-status="done"`になり、表示が消える。もう1通送れる

証拠は`connection-01-server-down-conversation.png`（中身を開いた`-detail`、390pxの`-narrow`もある）から`connection-03-recovered.png`に残る。

## Gotchas

- 切断の表示は、5秒続いてから出る。会話の画面では会話の接続（SSE）の切れで、外では一覧の読み込み（4秒おき）の失敗で気づく。外では出るまで10秒ほどかかる
- 止まっている間の失敗は、ブラウザのコンソールにエラーとして残る。この機能では、エラーが無いことは見ない
