# botの一覧

利用者は、CoSが仕事を渡せるbotを一覧で見る。1体を開くと、定義の原文、記憶のファイル、過去の仕事が読め、仕事から元の会話のカードへ移れる。

## Sub-features

- `bots-sidebar` サイドバーの一番下にbot欄がある。初めは閉じていて、見出しで開閉する。botが多いときは欄の中がスクロールする
- `bots-list` 定義のファイルごとに1行出る。名前、説明、道具、記憶の種類、仕事の数、記憶のファイル数が付く
- `bots-order` bot欄、一覧、新しい会話の画面のbotは、最後に使ったものが上に並ぶ。一度も使っていないbotと読み込めない定義は下に名前順で並ぶ。入口は一覧の一番上に出る
- `bots-origin` 標準のbotと追加のbotが1つの一覧に並び、印で見分けられる。許していない道具のある追加のbotには、要る権限が出る
- `bots-clash` 標準のbotと名前が重なると、一覧に理由が出て、依頼は始まらない
- `bots-entrance` 入口のbot（cos）に印が付く
- `bots-skipped` 読み込まれない定義は、理由つきで出る
- `bot-definition` 定義の原文がそのまま読める
- `bot-memory` 記憶のファイルを開いて中身が読める
- `bot-jobs` 過去の仕事が並び、押すと元の会話のそのカードへ移る

## How to get to it (user POV)

- 左のサイドバーの一番下にある「bot」の見出しを押して開き、「一覧」を押す。URLは`/bots`になる
- 一覧のbotの名前を押す。URLは`/bots/<名前>`になる
- サイドバーのbot欄を開き、botの名前を押す。いま開いている会話で仕事中のbotを押したときは、その仕事のカードへ移る
- 会話の中の委譲のカードを開き、下の「<botの名前>の詳細」を押す

## Driving it with cos-verify

Preconditions:

- `launch`と`doctor`が通っている
- 検証用の定義`char-counter`、`reverser`、`no-description`と、追加のbotの`local/note-writer`が読まれている
- `char-counter`に、仕事（`c-seed-two-bots`ほか）と記憶のファイル2つがある

`caffeinate -i bun .claude/skills/verify-cos/scripts/cos-verify.ts drive bots`が、次の順に操作する。

- **サイドバーのbot欄。** `/`を開く。`[data-testid="toggle-bots"]`が会話の一覧より下にあり、`aria-expanded="false"`で、`[data-sidebar-bot]`は無い。見出しにフォーカスしてEnterを押すと開き、`[data-sidebar-bot]`の並びが`GET /api/bots`の`loadable`で`entrance`でないbotと同じになり、最後に使った時刻（`lastJobAt`）の新しい順に並ぶ。Spaceを押すと閉じる
- **低い画面。** 画面を1440x480にして開く。`[data-part="sidebar-bots-scroll"]`の中がスクロールし、見出しと`[data-testid="nav-bots"]`が画面の中にある
- **一覧へ。** 画面を1440x900に戻し、`[data-testid="nav-bots"]`を押す。URLが`/bots`になる
- **一覧。** `[data-bot-name]`が出るのを待つ。`[data-bot-name]`の行の`data-loadable`、`data-entrance`、`data-job-count`、`data-memory-file-count`が、`GET /api/bots`と同じになる。行は、入口、最後に使った順、使っていないbotと読み込めない定義の名前順で並ぶ
- **標準と追加。** 行の`data-origin`、`data-access`、`data-missing-access`がAPIと同じになる。`note-writer`は`data-origin="local"`で、`[data-part="missing-access"]`に設定の書き方が出る
- **入口。** `data-entrance="true"`の行は`cos`の1つだけである
- **読み込まれない定義。** `data-loadable="false"`の行があり、どれも`[data-part="skip-reason"]`に理由を持つ
- **詳細。** 仕事と記憶の両方があるbotの名前を押す。`[data-part="definition"]`の文が`GET /api/bots/<名前>`の`definition`と同じになる。`[data-memory-file]`の並びと、`[data-part="jobs"] [data-job-id]`の並びもAPIと同じになる
- **仕事から会話へ。** 過去の仕事の1件目を押す。URLが`/c/<会話のID>#job-<jobのID>`になり、その会話が読み込まれ、`#job-<jobのID>`のカードが画面の中にあって`data-focused="true"`が付く
- **使った後の並び。** `/`を開く。`[data-welcome-bot]`の並びが最後に使った順になる。一覧（`[data-part="welcome-bots"]`）は閉じて出て、見出しにフォーカスしてEnterを押すと開き、Tabで最初のbotのリンクへ移れる。`マネージャー`を含む文を送り、終わったら、読み込み直さずに`[data-sidebar-bot]`の上に`count-worker`、`counter-manager`、`reverse-worker`が並ぶ
- **名前の重なり。** `local/`に`char-counter`と同じ`name`の定義を置いて`/bots`を開く。`[data-clash="true"]`の行が2つ出て、`[data-part="clash"]`に理由が出る。1通送ると、`run_finished`が`error`で終わり、`detail`にファイルの名前がある。終わったら定義を消す
- **通信の宛先。** ページが読み込んだURLが、すべて検証のサーバーである

証拠は`bots-09-clash.png`と、`bots-01-list.png`、`bots-02-detail.png`、`bots-03-jump.png`、`bots-04-sidebar-closed.png`、`bots-05-sidebar-open.png`、`bots-06-sidebar-low.png`、`bots-07-welcome-order.png`、`bots-07-welcome-open.png`、`bots-08-sidebar-updated.png`に残る。

## Gotchas

- 一覧は20秒おきに読み直す。台本は開いた直後の値をAPIと比べる
- 過去の仕事は、会話の記録から数える。`launch`の後に送信すると、`char-counter`と`reverser`の仕事が増える
- `data-loaded-last-run`は、直近の依頼でClaude Codeがその定義を読み込んだかを表す。偽のclaudeは`cos`と自分の名前だけを返し、いまの定義とは合わないので、台本では判定に使わない
- サイドバーに並ぶのは、読み込める定義から入口を除いたbotである
