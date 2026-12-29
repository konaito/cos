# 委譲のカード

CoSがbotに仕事を渡すたびに、右のアクティビティにカードが1枚出る。会話の中には出ない。利用者は、どのbotに何を渡し、botが何をして、何が返ったかをカードで読む。

## Sub-features

- `job-card` `job_started`ごとに1枚出て、botの名前と状態が付く
- `job-live` 動いている間は、閉じたカードの中に直近の動きが出る。アクティビティには仕事のカードだけが並ぶ
- `job-prompt` 渡した依頼文の全文を開いて読める
- `job-transcript` botの発言と、道具の呼び出しと結果を開いて読める
- `job-reply` 返ってきた報告を開いて読める
- `job-command-line` 作業の履歴のコマンドやパスは、折り返さず1行で出る。はみ出した分は箱の中だけを横に動かして、最後まで読める
- `job-parallel` 同時に動く2枚が、どちらも動いている状態で出る
- `job-nested` マネージャーが呼んだワーカーは、マネージャーのカードの中に同じ部品のカードで出る
- `job-deep` 孫がいても同じ入れ子で出る。実行中も終了後も、状態、経過時間、直近の操作、追加の指示が読め、狭い画面でも切れない
- `job-failed` 失敗した委譲は失敗と分かり、返ってきたものが開いた状態で出る

## How to get to it (user POV)

- botに仕事を渡した会話を開く。動いていれば右のアクティビティが開き、終わった会話では見出しの右のbotのボタンで開く。カードは動いている仕事が上で、その中と残りは新しい仕事が上に並ぶ。マネージャーのカードの中は、動いている仕事が上で、その中と残りは立てた順に並ぶ
- 終わったカードは閉じていて、報告の1行目だけが出る。カードの見出しを押すと開く
- 開いたカードの「渡した依頼文」「botの会話」「返ってきた報告」の見出しを押して開く
- 開いたカードの下の「<botの名前>の詳細」を押すと、そのbotの詳細へ移る
- botの詳細の「過去の仕事」から来ると、アクティビティが開いてそのカードまで移り、強調される（[bots.md](./bots.md)）

## Driving it with cos-verify

Preconditions:

- `launch`と`doctor`が通っている
- 検証用の会話`c-seed-two-bots`がある
- botの定義に`char-counter`、`reverser`、`counter-manager`、`count-worker`、`reverse-worker`、`deep-director`、`deep-manager`、`deep-worker`がある

`caffeinate -i bun .claude/skills/verify-cos/scripts/cos-verify.ts drive delegation`が、次の順に操作する。

- **記録のカード。** `/c/c-seed-two-bots`を開く。会話の中にカードは無く、アクティビティは閉じている。開くと、終わった仕事だけなので新しい仕事が上に並び、カードはどれも閉じている。全部のカードの見出しを押して開く。`[data-job-id]`の並びと`data-bot-id`、`data-job-status`が、保存された記録の`job_started`と`job_finished`と同じになる。どのカードにも`[data-part="prompt"]`、`[data-part="transcript"]`、`[data-part="reply"]`がある
- **道具の数。** カードごとの`[data-tool-id]`の数が、記録の`tool_call`の数と同じになる
- **依頼文。** 1枚目の`[data-part="prompt"] > summary`を押す。中の`pre`の文が、`job_started`の`prompt`と同じになる
- **botの会話と報告。** `transcript`の`summary`を押すと開く。`reply`は最初から開いていて、本文がある
- **本物の記録。** 写した記録の中に、2件目の`job_started`が1件目の`job_finished`より前にある会話があれば開く。カードの並びが記録と同じになる。無ければ`SKIP`と出す
- **同時の2枚。** 新しい会話で「同時に2件頼む。文字数と逆順」を送る。カードが2枚とも`data-job-status="running"`で、どちらも`data-step-count`が1以上になる。閉じたままのカードに`[data-part="live"]`の文がある。5秒以内にアクティビティが開いていて、botごとに実行中のカードが1枚ある。見出しの下は`[data-part="job-list"]`だけで、ほかの一覧は無い。会話の中にカードは無い
- **botだけが動く間。** `data-run-status`が`done`、会話の根の`data-running-jobs`が2になる。`[data-testid="stop"]`と`[data-part="run-activity"]`は無く、`[data-testid="stop-all"]`がある
- **終わり。** `data-running-jobs`が0になる。実行中のカードは5秒以内に無くなる。アクティビティは開いたままで、閉じて開き直せる。2枚とも`done`で、記録の`job_finished`とも合う。話しかけなくても、CoSの返事が後ろに付く
- **入れ子。** 新しい会話で「マネージャーに頼む。文字数と逆順」を送る。`counter-manager`のカードの中に、`count-worker`と`reverse-worker`のカードが`running`で出る。終わると外に見えるカードは1枚になり、カードと「botの会話」を開くと、ワーカーの2枚が`done`で出る
- **リンク。** 別の画面から`/c/<会話のID>#job-<終わったワーカーのID>`を開く。アクティビティが開き、親のカードが開いて、そのワーカーのカードが強調されて見える。幅390pxでも入力欄を塞がず、閉じられる
- **断られた呼び出し。** 続けて同じ会話で「bot が止められる依頼」を送る。カードは増えず、`[data-tool-name="mcp__cos__start_bot"][data-tool-state="error"]`が1つ出る
- **失敗。** 続けて「失敗する bot に頼む」を送る。`[data-job-status="error"]`のカードが出て、その`[data-part="reply"]`が開いた状態で本文を持つ
- **混ざった順。** 新しい会話で「長いコマンドを頼む」の後に「失敗する bot に頼む」を送る。先に立てた実行中のカードが、後から立てて失敗したカードより上になる。終わると新しい順に戻り、「伝えて」で先の bot が動き出すと上へ戻る
- **入れ子の混ざった順。** 「マネージャーに頼む。文字数と逆順」のカードを開き、先に立てたワーカーを止める。開いておいたそのワーカーのカードが下へ移り、開いたままになる
- **長いコマンド。** 新しい会話で「長いコマンドを頼む」を送る。改行を含む長いコマンドの箱（`[data-part="scroll-line"]`）が、畳んだカードに途中まで出る。選ぶと全文になり、矢印キーで横に動く。位置を決めて待ち、履歴が増えても位置が変わらない。開き直して「botの会話」の行を横に動かすだけで全文になる。箱を押すと行が開く。広い幅と390pxで、どの箱も同じ高さの1行で、カードもパネルも横にはみ出さない。箱の上の縦の送りはパネルに届く
- **3段。** 新しい会話で「三段で頼む」を送る。`deep-director`の中に`deep-manager`、その中に`deep-worker`が出る。実行中と終了後のそれぞれで、畳んだ状態と開いた状態を、広い幅と390pxで見る。末端には`Write`と`Bash`の操作と`[data-part="job-message"]`が出る。横のはみ出しと、省略記号で切れた行が無い
- **通信の宛先。** ページが読み込んだURLが、すべて検証のサーバーである

証拠は`delegation-10-nested3-*.png`、`delegation-11-command-*.png`、`delegation-12-command-end.png`と、`delegation-01-record.png`から`delegation-09-linked-narrow.png`と、混ざった順の`delegation-13-order-mixed.png`から`delegation-15-order-nested-mixed.png`に残る。

## Gotchas

- 同時の2枚は約6秒動く。`FAKE_CLAUDE_SPEED`を上げると、2枚とも動いている時間が短くなり、`job-parallel`を取りこぼす
- 動いている間の`reply`は`<details>`ではなく`<div data-part="reply" data-pending="true">`で、開けない
- カードは、失敗したときだけ最初から開いている。閉じているカードの中には、`prompt`、`transcript`、`reply`の要素が無い
- 古い記録（`detached`の無い`job_started`）で`job_finished`が無いまま`run_finished`が来た委譲は、画面がrunの状態で閉じる。`detached`の付いた委譲は、`job_finished`だけで閉じる
