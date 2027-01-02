# 会話

利用者は画面を開いてすぐ、入力欄からCoSに頼む。過去の会話は左の一覧から選ぶ。CoSの文は書いている途中から出る。動いている間は止められる。

## Sub-features

- `chat-list` 会話の一覧が、サーバーの持つ会話と同じ順で出る
- `chat-new` 最初の画面が新しい会話で、開いてすぐ入力欄にカーソルがある。会話は最初の送信で作られる
- `chat-ime` 日本語の変換中のEnterでは送信されない
- `chat-send` 送った文と、CoSの返事が1往復ぶん出る
- `chat-stream` CoSの文が、終わる前から少しずつ伸びる
- `chat-stop` 動いている間だけ止めるボタンが出て、押すと中断で終わる
- `chat-draft` 送っていない文が会話ごと（新しい会話の画面を含む）に残り、期限が過ぎると消える
- `chat-model` 入力欄の下で、CoSのモデルとeffortを選べる。選んだ値は読み込み直しても残り、次の返事の起動に渡る
- `chat-title` 返事の後に、会話の題が内容に合ったものに変わり、開いたままの一覧に出る
- `chat-bot-name` 返事の中の bot の名前に点線の下線が付き、ホバー、キーボードのフォーカス、タップで役割が出る
- `chat-image` 返事に書かれた作業の置き場の画像のパスが画像で出て、押すと大きく見られる

## How to get to it (user POV)

- `/`を開く。新しい会話の画面が出る
- 左の一覧の会話を選ぶ。URLは`/c/<会話のID>`になる
- 左上の「新しい会話」を押す
- 入力欄に書いて、Enterか送信のボタンで送る。Shift+Enterは改行になる

## Driving it with cos-verify

Preconditions:

- `launch`と`doctor`が通っている
- サーバーのclaudeの起動コマンドが偽物である。`drive`は送信の前にこれを確かめる

`caffeinate -i bun .claude/skills/verify-cos/scripts/cos-verify.ts drive chat`が、次の順に操作する。

- **最初の画面。** `/`を開く。会話の根の`data-conversation-id`が空で、`[data-testid="composer-input"]`にカーソルがある
- **続けて開く。** 過去の会話を8本続けて開き、どれも読み込める。戻る操作で前の会話へ移ると、`data-connection="open"`になる
- **一覧。** `[data-conversation-link]`の並びは、`GET /api/attention`に項目がある会話が先、残りが後で、それぞれ`GET /api/conversations`の順になる。見出しは`[data-thread-group]`で、先の分は`attention`の下に出る
- **新しい会話。** 過去の会話を1つ開いてから`[data-testid="new-conversation"]`を押す。3秒以内に`/`へ移り、入力欄にカーソルがある。`GET /api/conversations`の件数は増えない
- **変換中のEnter。** 入力欄に`compositionstart`と、`isComposing: true`のEnterを送る。`[data-role="user"]`は増えず、入力した文も残る
- **送信。** `composer-input`に「ありがとう」を入れ、Enterを押す。会話の根に新しいIDが付き、URLが`/c/<会話のID>`になり、`GET /api/conversations`にも同じIDがある
- **流れる文。** `data-run-status="running"`の間、最後の`[data-role="assistant"]`の文の長さを、ページに入れたMutationObserverで記録する。長さが3回以上、増える向きにだけ変わる
- **終わり。** `data-run-status="done"`になる。`[data-role="user"]`と`[data-role="assistant"]`が1つずつあり、`[data-testid="stop"]`は無い。保存された記録が`user_queued`、`user`、`run_started`、`text`、`run_finished`の5件で、`run_started`の`profile`が`fake`である
- **止める。** 「ゆっくり書いて」を送る。`[data-testid="stop"]`が出て文が流れ始めたら押す。`data-run-status="aborted"`になり、`[data-part="run-notice"][data-status="aborted"]`が出て、止めるボタンが消える。`GET /api/conversations/<ID>`が`running: false`、`lastStatus: "aborted"`を返す
- **プロバイダー。** `[data-testid="provider-select"]`は`cam`で、`agy`、`grok`は押せない。一時の置き場の`model-choice.json`に`grok`を書いて送ると、`[data-part="provider-blocked"]`と失敗の理由が出て、CoSは起動しない。`cam`に戻せる
- **モデルとeffort。** 新しい会話で`[data-testid="model-select"]`と`[data-testid="effort-select"]`が出て、どちらも空（既定）である。偽のclaudeの`haiku`を選ぶとeffortの選択が消える。`opus`と`high`を選ぶと`GET /api/models`の`choice`が同じになり、読み込み直しても残る。送ると、`fake-claude.log`のCoSの起動の引数に`--model=opus`と`--effort=high`がある。幅375pxのダークテーマで、ページが横にはみ出さない。最後に既定へ戻す
- **下書き。** 新しい会話と過去の会話2本に別々の文を書いて行き来し、それぞれの文だけが残る。読み込み直しても残る。期限の切れた値を保存領域に置いて開くと、文は出ず、値も消える。新しい会話で送信を3秒遅らせて続きを書くと、続きは出来た会話へ移り、新しい会話には何も残らない。送った文は、戻っても出ない
- **画像。** 作業の置き場にPNGとSVGを置き、そのパスを書いた過去の返事`c-seed-images`を開く。2枚が読み込まれ、置き場の外のパスは画像にならない。画像を押すと`dialog`が開き、もう1回押すと原寸になり、Escで閉じる。幅375pxのダークテーマではみ出さない
- **bot の名前。** 過去の返事`c-seed-bot-names`を開く。`[data-part="bot-name"]`は`reverser`と追加のbotの`note-writer`だけで、インラインコード、パス、読み込まれない定義、定義に無い名前、英語の文の`progress`には付かない。名前に点線の下線がある。ホバーとShift+Tabのフォーカスで`[data-part="bot-role"]`に定義の説明の最初の1文が出て、外すかEscで閉じる。幅375pxのダークテーマで、`click()`（タップ）でも画面の中に出て、ほかの所を押すと閉じる。証拠は`chat-13-bot-role.png`、`chat-14-bot-role-narrow-dark.png`
- **題。** 「題の確かめをする」を送る。返事の後に、サーバーが題を作る呼び出し（`--no-session-persistence`で立つ偽のclaude）をして、一覧の行と`GET /api/conversations/<ID>`の題が「偽の題」になる。ほかの会話は、偽のclaudeが`NONE`を返すので冒頭の文のままである。証拠は`chat-12-title.png`
- **エラー。** ページのエラーと、コンソールのエラーと警告が無い。`connection`のほかの機能の最後に確かめる
- **通信の宛先。** ページが読み込んだURLが、すべて検証のサーバーである

証拠は`chat-01-new.png`、`chat-02-replied.png`、`chat-03-streaming.png`、`chat-04-stopped.png`、`chat-05-model.png`、`chat-06-model-narrow-dark.png`、`chat-07-draft-back.png`、`chat-08-draft-home.png`に残る。

## Gotchas

- 記録が空の会話でもすぐヘッダが届くよう、サーバーはSSEの最初に`: open`を1行書く。無いと、最初の`ping`（3秒おき）まで届かない。画面も`GET /api/conversations/<ID>`で会話があることを確かめて、先に入力できるようにしている。`chat-new`が3秒で通らなくなったら、ここを疑う
- 流れる文は数百ミリ秒で終わる。外から`eval`を繰り返して長さを読む方法では取りこぼすので、ページの中で記録している
- 返事の途中の送信は[pipeline.md](./pipeline.md)で見る
- 離れたページのSSEの接続が残ると、同じ宛先への上限（6本）を使い切り、次のページの通信が全部止まる。2026-12-28まで、会話のページを7つ続けて開くと起きていた
