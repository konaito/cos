# 動いているbotの数

利用者は、左のサイドバーの丸で、会話ごとに何体のbotが動いているかを読む。

## Sub-features

- `ring-row` 動いている会話の行に丸が出る。中の数字は、その会話で動いているbotの数になる。同じbotが2体なら2、botの下で動くbotも1体と数える
- `ring-thinking` CoSだけが動いている間は、数字なしの輪が回る
- `ring-heading` 「bot」の見出しに、いま開いている会話の数が出る。bot欄を閉じていても見える。0なら出ない
- `ring-bot` bot欄の各botは、いま開いている会話で動いているときだけ、数の入った丸が付く
- `ring-elsewhere` 会話を開いていないときと、ほかの会話だけで動いているときは、見出しに丸が出ず、botは待機中になる

## How to get to it (user POV)

- 会話でbotに仕事を頼み、左のサイドバーを見る
- 「bot」の見出しを押して開くと、botごとの数が見える

## Driving it with cos-verify

Preconditions:

- `launch`と`doctor`が通っている
- botの定義に`char-counter`がある

`caffeinate -i bun .claude/skills/verify-cos/scripts/cos-verify.ts drive running`が、次の順に操作する。

- **考えている間。** `/`で「大勢に頼む」を送る。行の`data-running-count`が0になり、見出しに丸は無い
- **増える。** 12体まで増える。bot欄を閉じたまま、見出しの数も12になる。開くと`char-counter`の`data-running-jobs`が12になる
- **見た目。** 行の高さが32pxのままで、2桁の数字が輪の内側に収まる。動きを減らす設定では`animation-name`が`none`になる
- **会話を開いていないとき。** 新しい会話の画面へ移る。見出しの丸が消え、botは全部0になる。元の会話の行は12のままになる
- **ほかの会話。** 「ゆっくり書いて」を送る。その会話の行は0で、見出しに丸は無く、`char-counter`は0になる
- **減って消える。** 元の会話へ戻り、終わるのを待つ。画面の変化を全部記録した列が、0、1、2と増えて12になり、減って消える。どの時点でも、見出しの数が開いている会話の行と同じになる
- **入れ子。** 新しい会話で「マネージャーに頼む。文字数と逆順」を送る。`counter-manager`と、その下の`count-worker`、`reverse-worker`が動き、行と見出しの数が3になる。終わると消える
- **通信の宛先。** ページが読み込んだURLが、すべて検証のサーバーである

証拠は`running-01-thinking-light.png`から`running-07-nested.png`に残る。01から05は、ライトとダークを1枚ずつ撮る。

## Gotchas

- 画面にダークへ切り替える操作は無い。台本は`<html>`に`dark`のクラスを付けて撮る
- 会話の一覧は4秒おき、botの一覧は2秒おきに読む。開いている会話の変化ではどちらもすぐ読み直すが、ほかの会話の数は遅れて変わる
