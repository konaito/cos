# 終わり方と利用上限

CoSの1通が普通に終わらなかったとき、利用者は何が起きたかを流れの中で読む。利用上限に当たったときは、戻る時刻がこのMacの時刻で出る。

## Sub-features

- `limit-record` 利用上限で終わった会話に、戻る時刻つきの表示が1つ出る
- `limit-live` 送って利用上限に当たると、未来の戻る時刻と残り時間が出る
- `limit-global` 利用上限の間は、会話の外（botの一覧）にも表示が出る
- `end-timeout` `end-max-turns` `end-error` `end-aborted` それぞれの終わり方が、状態と表示に出る
- `end-interrupted` 記録が途中で終わっている会話は中断として出て、止めるボタンは出ない
- `end-interrupted-retry` 動いているかの確認が1回届かなくても、届いた後に中断になる
- `end-clean` 普通に終わった会話には、表示が何も出ない

## How to get to it (user POV)

- 利用上限、時間切れ、ターン上限、エラー、中断で終わった会話を、左の一覧から開く。一覧の行の失敗の印は、対応待ちを読めている間は赤い×、読めていない間は黄色い三角である。持ち主が止めた返事には付かない。サーバーが途中で落ちた中断は、赤い×だけが付く
- 利用上限に当たっている間に、どの画面でも開く。表示は入力欄の上か、ページの上に出る

## Driving it with cos-verify

Preconditions:

- `launch`と`doctor`が通っている
- 検証用の会話`c-seed-timeout`、`c-seed-max-turns`、`c-seed-error`、`c-seed-aborted`、`c-seed-interrupted`、`c-seed-usage-limit`、`c-seed-plain`がある
- `end-clean`は、その`launch`でまだ利用上限に当たっていないときだけ確かめられる

`caffeinate -i bun .claude/skills/verify-cos/scripts/cos-verify.ts drive limits`が、次の順に操作する。

- **4つの終わり方。** `/c/c-seed-timeout`、`/c/c-seed-max-turns`、`/c/c-seed-error`、`/c/c-seed-aborted`を順に開く。会話の根の`data-run-status`と、最後の`[data-part="run-notice"]`の`data-status`が、その終わり方になる。委譲のある2本（timeoutとaborted）は、カードの`data-job-status`も記録の`job_finished`と同じになる
- **途中で終わった記録。** `/c/c-seed-interrupted`を開く。30秒以内に`data-run-status="aborted"`になり、`run-notice`に`data-interrupted="true"`が付く。カードは`aborted`になり、`[data-testid="stop"]`は無い
- **確認が届かないとき。** 閉じていない記録`c-seed-open-record`を置く。サーバーが開くときに閉じられないよう、控えの最後の行を欠けさせ、Claude Codeの記録は空のファイルにする。`agent-browser network route <URL>/api/conversations/c-seed-open-record --abort`で確認の通信だけを落として開く。`data-run-status`は`running`のままである。`network unroute`で戻すと、30秒以内に`aborted`になり、`data-interrupted="true"`が付く
- **記録の利用上限。** `/c/c-seed-usage-limit`を開く。`[data-testid="limit-banner"]`が1つだけあり、`data-resets-at`が記録の`limit.resetsAt`と同じで、`data-source="conversation"`である。`data-expired`は、その時刻を過ぎていれば`true`になる
- **何も出ない会話。** `/c/c-seed-plain`を開く。`run-notice`も`limit-banner`も無い
- **送って当たる。** 新しい会話で「上限に当たる依頼」を送る。`data-run-status="usage_limit"`になり、`limit-banner`の`data-resets-at`が`GET /api/state`の`limit.resetsAt`と同じで、`data-expired="false"`である
- **会話の外。** `/bots`を開く。botの一覧にも`limit-banner`が1つ出て、`data-source="server"`である
- **通信の宛先。** ページが読み込んだURLが、すべて検証のサーバーである

証拠は`limits-01-<終わり方>.png`、`limits-02-interrupted.png`、`limits-03-usage-limit-record.png`、`limits-04-usage-limit-live.png`に残る。

## Gotchas

- サーバーは利用上限を、戻る時刻を過ぎるまで覚えている。`limits`を1回流した`launch`では、`end-clean`は`SKIP`になる。確かめたいときは`cleanup`して立て直す
- `limit-banner`は画面に1つだけ出る。開いている会話の最後の1通が利用上限ならその記録の時刻を出し、それ以外はサーバーの覚えている時刻を出す
- 途中で終わった記録を中断と見せるのは、`GET /api/conversations/<ID>`が`replying: false`を返し、0.6秒後にもう一度聞いても同じときである。開いてすぐは`running`に見える
- 戻る時刻の表示はMacの時刻帯で出る。判定は`data-resets-at`（unix秒）で行い、表示の文字では行わない
