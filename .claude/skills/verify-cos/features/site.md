# サイトからの利用

利用者は公開したサイトからCoSと会話する。サーバーに届かない間も画面は開き、つながらないことが出る。戻ると、読み込み直さずに続きが読める。

## Sub-features

- `site-stream` サイトを通しても、返事が途中から流れてくる
- `site-model` サイトを通しても、CoSのモデルを選んで戻せる
- `site-cut` 動いている途中で切れると会話に表示が出て、戻ると続きから出る
- `site-down` サーバーが止まっていても画面は開き、つながらないと出る
- `site-recover` サーバーが戻ると、読み込み直さずに会話が読め、次の1通が送れる

## How to get to it (user POV)

- サイトのURLを開き、ログインする
- 使っている間にMacがスリープするか、サーバーかトンネルが止まる

## Driving it with cos-verify

Preconditions:

- `launch`と`doctor`が通っている

`caffeinate -i bun .claude/skills/verify-cos/scripts/cos-verify.ts drive site`が、サイトのURL（`state.json`の`siteUrl`）で次の順に操作する。

- **流れる文。** 新しい会話で1通送る。`data-run-status="running"`の間に、文の長さが3回以上変わる。`[data-part="connection-problem"]`は無い
- **モデル。** `[data-testid="model-select"]`で`opus`を選ぶと、`GET /api/models`の`choice`が`opus`になる。既定に戻すと空になる
- **途中で切る。** 「ゆっくり書いて」を送り、流れ始めたら偽のトンネルを切る。`[data-part="connection-lost"]`が出る。トンネルを戻すと文の長さが増え、表示が消える。`[data-role="user"]`は1つのままである
- **サーバーを止める。** サーバーのプロセスを止めて`/`を開く。入力欄があり、`[data-part="connection-problem"][data-problem="unreachable"]`が出る。会話を開くと`[data-part="connection-lost"]`が出る
- **戻す。** 同じポートでサーバーを起動する。ページを読み込み直さずに`data-run-status="done"`になり、表示が消える。もう1通送れる
- **通信の宛先。** ページが読み込んだURLが、すべてサイトである

証拠は`site-01-streamed.png`から`site-05-recovered.png`に残る。

## Gotchas

- 切断の表示は、5秒続いてから出る。会話の外では一覧の読み込み（4秒おき）の失敗で気づくので、出るまで10秒ほどかかる
- 本物のAccessとトンネルは通らない。`bun run check:public`で確かめる
- 途中で切れたときの503は、ブラウザのコンソールにエラーとして残る。この機能だけ、エラーが無いことは見ない
