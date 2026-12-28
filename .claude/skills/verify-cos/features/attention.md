# 対応待ち

利用者は、見出しの右の数と会話の行の印で、次の手を打っていない仕事に気づく。条件は`docs/states.md`にある。

## Sub-features

- `attention-header` どの画面でも見出しの右に数が出る。どの幅でも種類ごとの数。この24時間に増えた分がある種類には点
- `attention-keep` 読んだだけ、読み込み直し、サーバーの立て直しでは消えない
- `attention-ack` 「対応済みにする」は押した1件だけを消し、立て直しても戻らない
- `attention-unsure` 一覧を読めない間は、前の数を出したまま「?」を付ける。ghの失敗は「確かめられない」として残す
- `attention-resolve` PRがマージされ、worktreeが消えると消える

## Driving it with cos-verify

Preconditions: `launch`と`doctor`が通っている。`launch`は`gh`を偽物（一時ディレクトリの`bin/gh`）に差し替える。本物のGitHubは呼ばない。

`caffeinate -i bun .claude/skills/verify-cos/scripts/cos-verify.ts drive attention`が、次の順に操作する。

- 一時ディレクトリに変更を残したworktreeを作り、ghを失敗にして「出荷して <置き場>」を送る
- 一覧に、PRになっていない変更、PR、確認待ちの順で出る。ホーム、botの一覧、読み込み直しでも数が残る
- 確認待ちを対応済みにして、サーバーを立て直す
- 幅390pxと900px、ダークを撮る
- 一覧の通信を止めて「?」を見る
- 「失敗する仕事を頼む」を送り、失敗が先頭になることを見る
- 「3体に頼む」を送り、実行中の数と対応待ちが同時に出る見出しを、幅390pxと1440pxで撮る
- ghをマージ済みにしてworktreeを消し、PRと変更の項目が消えるのを待つ（聞き直しが60秒おきなので、1分ほどかかる）

## Gotchas

- 検証用の過去の会話（`c-seed-`）も対応待ちに出る。件数は自分の会話のぶんで比べる
- この機能を2回流すときは、`cleanup`して立て直す。worktreeと対応済みの控えが残るため
