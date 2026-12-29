# CoS

Claude CodeベースのChief of Staffです。Webのチャットで入口の1体（CoS）に頼むと、CoSが定義済みのbotから合う1体を選んで仕事を渡し、結果をまとめて返します。設計は`docs/design.md`にあります。

## botは`.claude/agents/`で定義する

- botの定義の正本は`.claude/agents/`のファイルです。標準のbotは`.claude/agents/<名前>.md`、利用者が足したbotは`.claude/agents/local/<名前>.md`に置きます。別の形式や別の置き場でbotを定義しないでください
- 入口のCoSは、定義の`description`を読んで合うbotに割り振ります。botを動かす仕組みは、CoSのサーバーが持ちます。botを立てる、様子を見る、追加で頼む、止めるは、サーバーの`start_bot`、`list_bots`、`tell_bot`、`stop_bot`で行います。組み込みの`Agent`は使いません。理由は`docs/design.md`の「組み込みのAgentを使わない理由」にあります
- この作りで満たせない条件が見つかったら、別の作りに替える前に、根拠の原文を付けて持ち主に伝えてください

## 公開のリポジトリに置かない物

- `.claude/agents/local/`の中身、`~/.cos/`の中身
- 特定の人のアカウント名、メールアドレス、手元の絶対パス、Cloudflareの識別子、privateのリポジトリの名前。値は`~/.cos/config.json`に置き、ここには見本だけを置きます
- 会話や試験の生の記録。`test/fixtures/`に足すときは、ID、日時、パス、署名を作り物に置き換えます

## 試験を流すとき

- 更新役は`bun test`を隔離の中で流し、落ちると反映が止まります。試験を足すか直したら、`bun test`に加えて`bun scripts/test-confined.ts`でも流してください。引数は`bun test`に渡ります

## 柵を変えるとき

- 設定に何も書いていないbotは、`claude --dangerously-skip-permissions`でできることが全部できます。柵を掛けるのは、入口のCoSと、持ち主が設定の`bots.<名前>.access`で`none`、`read`、`fenced`にしたbotです
- 例外は3つだけです。権限の設定と鍵の書き換え、調べものの役（定義の`cos-access: research`）の書き込みとコマンド、持ち主が画面で押していない公開・削除・本番反映は、どのbotでも止めます（`docs/design.md`の「どのbotにも掛ける3つの止め」）
- 名前の一覧をコードに書きません。botの役（マネージャー、実装、検証）は定義の`cos-access`、狭める指定は設定ファイルで決めます。守ってほしい手順は、定義の指示文に書きます
- 柵を掛けたbotでは、確かめられないとき（通信の失敗、読めない形、設定が無い）は、止める側にします
- 入口のCoSの`Bash`と`Read`は、持ち主の文が届いた返事でだけ通します。botの知らせだけで始まった返事に広げるかは、持ち主が決めます
- 防げる範囲を変えたら、`docs/design.md`の「柵」も直します
