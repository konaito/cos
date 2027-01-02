# エラーの返事のやり直し

返事がエラーで止まったとき、利用者は文を打ち直さずに、エラーの枠のボタンで同じ会話の続きからやり直せる。

## Sub-features

- `retry-button` いちばん後の返事がエラーのときだけ、枠に「もう一度試す」が出る
- `retry-keyboard` キーボードで押せて、続けて押しても1回だけ始まる
- `retry-running` やり直している間は、考え中の表示が出る
- `retry-again` また失敗すると、新しい枠にボタンが出て、前の枠からは消える
- `retry-reload` 読み込み直した後も押せる
- `retry-narrow` 390pxの幅で、横にはみ出さない

## How to get to it (user POV)

- 返事がエラーで止まった会話を開く

## Driving it with cos-verify

Preconditions:

- `launch`と`doctor`が通っている
- 検証用の会話`c-seed-error`、`c-seed-timeout`がある

`caffeinate -i bun .claude/skills/verify-cos/scripts/cos-verify.ts drive retry`が、次の順に操作する。

- **やり直して終わる。** 新しい会話で画像を貼り、`接続が切れる`を送る。`data-run-status="error"`になり、`[data-testid="retry-run"]`が1つ出る。読み込み直しても出る。390pxの幅で撮る。ボタンにフォーカスしてEnterを2回押す。`[data-part="run-activity"]`が出て、`done`で終わる。持ち主の発言と画像は1つのままで、ボタンは消える。記録の`retry`の付いた`notices`は1件で、同じ番号の`POST /api/conversations/<id>/retry`は409になる
- **また失敗する。** 新しい会話で`ずっと切れる`を送り、ボタンを押す。枠が2つになり、ボタンは後の枠にだけ出る
- **出さない場所。** `/c/c-seed-timeout`には出ない。`/c/c-seed-error`（やり直しの覚えが無い記録）には出る
