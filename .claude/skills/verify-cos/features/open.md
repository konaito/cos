# 会話を開く速さと待ち

公開の経路は手元より細く、返事が何秒も来ないことがある。利用者は、その経路でも長い会話をすぐ読めて、待つときは何を待っているかが分かる。

## Sub-features

- `open-brief` 長い会話を開いたとき、道具の長い入力と出力を省いて受け取る
- `open-detail` 道具を開くと全文が読める。読めなかったときはそう出て、もう一度読み込める
- `open-back` 一度開いた会話に戻ると、骨組みを挟まずに中身が出て、続きだけを受け取る
- `open-waiting` 返事が来ない間、何を待っているかが出る。8秒でつなぎ直す
- `open-list` 一覧の返事が遅くても一覧が出る。読み込み直すと、前回の一覧と題が先に出る

## How to get to it (user POV)

- 左の一覧から会話を選び、別の会話を見てから戻る
- 会話の中の「コマンドの実行」などを押して、渡した内容と結果を読む

## Driving it with cos-verify

Preconditions:

- `launch`と`doctor`が通っている
- 台本が、約1.2MBの会話`c-heavy-first`と`c-heavy-stalled`を記録の置き場に足す
- ブラウザは`scripts/slow-route.ts`の口（APIだけ2Mbps、遅延60ms）を通す

`caffeinate -i bun .claude/skills/verify-cos/scripts/cos-verify.ts drive open`が、次の順に操作する。

- **遅い一覧。** 一覧の返事を5秒遅らせて開く。`[data-conversation-link]`が出る
- **長い会話。** 会話を押し、最後の文が出るまでの時間をページの中で測る。2.5秒より短く、受け取った量は記録の3割より少ない。末尾が見えている
- **道具の全文。** 全文の口を落として道具を開くと、`[data-part="tool-detail-failed"]`が出る。戻して`retry-tool-detail`を押すと、入力と出力の最後の行まで出る
- **戻る。** 別の会話を開いてから戻る。骨組みは一度も出ず、受け取る量は2KBより少ない
- **返事が来ない。** 次の1本に返事をしない。`[data-part="waiting"]`が出て、つなぎ直した後に中身が出て、表示が消える
- **前回の一覧。** 一覧の返事を6秒遅らせて読み込み直す。3秒までに一覧と題が出る

証拠は`open-01-heavy.png`から`open-06-remembered-list.png`に残る。

## Gotchas

- 絞る口は別のプロセスで立てる。台本はブラウザの操作を同期で待つので、同じプロセスに置くと口も止まる
- 返事を遅らせた要求があると`agent-browser open`は戻らない。その間の移動はページの中から行う
- `data-loaded`は返事の見出しが届いた時点で`true`になる。中身が出たかは最後の文で見る
