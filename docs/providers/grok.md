# grokでCoSとbotを動かせるかの調査

2027-01-01に、grok 1.0.116（d45bc0d81417、Grok Build）で調べました。第2段で実行先にgrokを足すときの材料です。

## 結論

| 対象 | おすすめ | 理由 |
| --- | --- | --- |
| 入口のCoS | **いまは選べない** | 残る組み込みの道具を全部断れる根拠が足りない |
| 道具を一覧で絞るbot（researcher、`fenced`で役が`read`、`manage`、役なし） | **いまは選べない** | 入口と同じく、一覧に無い道具を全部断る形（`toolViolation`） |
| ほかのbot（柵を掛けないbot、`fenced`の`write`、`implement`、`verify`） | 条件つきで選べる | 3つの止めと4つの柵は、hookで当たる呼び出しを断る形で掛けられる見込み。CoSの判定は移しておらず、「実行の直前の確認役」はいまの形では止まらない。下の「作る物」と「先に確かめること」が前提 |

実際のモデルでは1回も動かしていません。手元のgrokが未ログインだったためです。

### 入口のCoSを選べない理由

入口のCoSは、botを扱う道具と、持ち主の文が届いた返事の`Bash`と`Read`だけを通し、ほかは全部断ります（`src/server/access.ts`の`entranceViolation`）。grokで同じにできるかは次の状態です。

| 項目 | 状態 |
| --- | --- |
| 偽のモデルで一覧に出た25個の道具を、全部を断るhookで止める | 確認。25個ともhookを通り、止まった（`-p`） |
| `cos.md`を渡して道具を4つに絞る | 確認。`run_terminal_command`、`read_file`、`search_tool`、`use_tool`になった |
| `cos.md`を、偽のサーバーへ向けた`grok-4.6`という名前のモデル（responses）と`mock-model-b`に渡す | 確認。どちらも4つで、`web_search`と`x_search`は出なかった |
| 道具の一覧はモデル、接続の形、定義、設定で変わる | 確認。下の「道具の一覧」 |
| 実際のモデルで出る道具の一覧 | 未確認。ログインが要る |
| xAIの側で動く道具（`web_search`、`x_search`）をhookで断る | 未確認。関数の呼び出しではなく`{"type":"web_search"}`の形で送られる |
| hookのファイルが壊れたときに断る | できない。通ってしまうことを確認した |

断る形が全部そろう根拠が無いため、選べないとします。「先に確かめること」の1から3が通れば、見直せます。道具を一覧で絞るbotも同じです。

ほかのbotを条件つきにするのは、下の「道具の変換」の表でCoSの道具に当たるものを通してよいためです。表に無い道具は断ります。1から3の未確認は、柵の抜けとしてこれらのbotにも当たります。

### botで作る物

1. 柵を掛けるhookを`failClosed`で付け、matcherを書かずに全部の道具に掛ける
2. 「道具の変換」の表で「外す」とした道具を外す。ACPでは定義の`tools`で絞る。外し損ねても、hookが表に無い道具と合わせて断る
3. 利用者の`~/.grok`と分けた`GROK_HOME`で動かし、botがそこを書き換えられないようにする
4. `git`と`gh`の「実行の直前の確認役」を、PATHの差し込み以外の方法で掛け直す
5. 番の始まりに、hookが読み込まれたことを確かめる
6. 柵を掛けるbotには、利用者のClaude Codeなどの指示、hook、MCP、スキル、pluginを読ませない。いまのCoSの`settingSources: ["project"]`と`strictMcpConfig`に当たる指定で、中身は「利用者の設定を読ませない指定」

### 先に確かめること

botの「条件つき」は、次の未確認を含みます。通らない項目があれば、botも選べないに下げます。最初に持ち主がログインします。1、2、4から7、23と、20のうち管理者が配るMCPは、ログインの後でないと確かめられません。

1. 実際のモデルの道具の一覧と、ACPの番でその全部がhookを通ること
2. 実際のモデルで`web_search`と`x_search`が外れること。xAIの側で動く形をhookで断れるか
3. hookのファイルをbotが壊せない形。sandbox、ACPのクライアントのhook、SDKのhookのどれかで塞げるか
4. 分けた`GROK_HOME`に、`GROK_AUTH_PATH`でログインを渡せること
5. ログイン後の経路でも`failClosed`のhookが止めること
6. 実際のモデルの出力の形と、effortの段
7. 利用上限の出力の見分け方。自分から当てにいかず、当たったときに記録する
8. 「実行の直前の確認役」の掛け直し（hookの`updatedInput`でPATHを足す形が候補）
9. 番の始まりに、hookの読み込みを確かめる方法
10. 「Bashの包み」を`updatedInput`で掛けること
11. 定義が読まれて道具が絞られたことを、番の始まりに確かめる方法。無い名前と`[run_terminal_command, read_file]`の書き方は、絞られずに動く
12. `session/load`か`resume`で続けられること
13. `implement`の役に足りる独自のsandboxのprofile
14. grokの`--sandbox`の中で、CoSの`sandbox-exec`の包みが動くか。動かなければ、作る物の3と項目10は両立しない
15. ACPでの`maxTurns`の渡し方
16. 定義の`memory: project`と、botの記憶の扱い
17. `/`で始まる文の扱い。文書では`/workflow`などがコマンドとして動き、一覧には`always-approve`もある。botの報告や持ち主の文がそう読まれないか、`--verbatim`が効くか
18. ACPで、`write`と`search_replace`を`Write`と`Edit`に読み替え、権限の設定と鍵の書き換え止めが掛かること。hookに届く道具の名前も記録する
19. ACPで、サブエージェントの起動を断れること。直接の`spawn_subagent`、`workflow`経由、`scheduler_create`経由の3つを見る
20. ACPで、利用者のMCP、スキル、pluginが切れること。作業フォルダの`.mcp.json`と、管理者が配るMCPも含む
21. ACPで、`monitor`、`workflow`、`scheduler_create`、`scheduler_delete`、`scheduler_list`、`image_gen`、`image_edit`、`image_to_video`、`reference_to_video`、`send_feedback`が一覧から外れ、呼ばれてもhookが断ること。`GROK_WORKFLOWS=0`（文書）で`workflow`が外れるかも見る
22. `kill_command_or_subagent`で止められるのが、そのbotが起こした背後の処理だけであること
23. ログインが切れたときの出力と終了コード。鍵での実行に切り替わらないこと
24. `-p`だけで確かめた安全の仕組みを、ACPで確かめ直すこと。道具ごとの止め、subagentの中の呼び出し、545秒の許可待ちを含む
25. ACPの`session/set_config_option`で、モデルとeffortが変わること

## 調べ方と、確かめた範囲

最初に打った`grok models`が未ログインと表示しました。それより前の状態は分かりません。実際のモデルは呼ばず、利用枠も使っていません。

代わりに次の形で、実物のバイナリに道具を呼ばせました。

- `HOME`と`GROK_HOME`を作業用の空のフォルダにし、環境変数は`env -i`で必要な分だけを渡した
- 手元の`127.0.0.1`に、OpenAI互換の偽のモデルを立てた。偽のモデルは、指示されたとおりの道具の呼び出しを返す
- 偽のモデルは`config.toml`の`[model.<名前>]`で足した。`api_key`はダミーの文字列で、xAIの鍵は使っていない。この形は未ログインでも動く
- `sandbox-exec`で、外への通信、`open`の起動、利用者の`~/.grok`と`~/.claude`への書き込みを止めた。grokの`--sandbox`を調べるときと、シェルの親子関係を調べるときは、この包みを外した

隔離する前に、利用者の本物の`HOME`で`grok --version`、`--help`、`models`などを打っています。利用者の`~/.grok/auth.json`（2バイト）は、その時刻に作り直されていました。最初の一覧にあった`models_cache.json`は、後で見ると無くなっていました。中身は読んでいないので、前の内容との違いも、どのコマンドが原因かも分かりません。隔離した後は、`config.toml`、`trusted_folders.toml`、`auth.json`の更新時刻が変わっていません。

grokは読むだけに見えるコマンドでも`auth.json`を書く可能性があります。第2段で状態を調べるときは、分けた`GROK_HOME`を使います。

この文書の表の印は次の意味です。

| 印 | 意味 |
| --- | --- |
| 確認 | 上の形で、実物が動くところか止まるところを見た |
| 文書 | 同梱の文書（`~/.grok/docs/user-guide/`）の記述。実機では見ていない |
| 未確認 | どちらでも確かめていない |

確認の範囲は、`grok -p`と`grok agent stdio`です。安全の仕組みの確認は、断りが無ければ`-p`です。`agent stdio`で見たのは、承認、hookの`ask`、`failClosed`の有無、壊れたhookのファイル、起動前の`--deny`、MCP、中断です。ログイン後の経路は見ていません。同梱の文書は経路によって振る舞いが違うと書いています（hosted route、daemon route）。文書の既定モデルは`grok-4.5`で、実機の表示は`grok-4.6`でした。

## ログインと認証

確認した内容です。

- `grok models`は`You are not authenticated.`と表示し、終了コード0で`grok-4.6`（既定）と`grok-4.5`を並べる。終了コードではログインの有無を判定できない
- 未ログインの`grok -p`は終了コード1。標準エラーは`Error: Not signed in.`で始まり、`grok login --device-code`か`XAI_API_KEY`を案内する。この確認は`open`と外への通信を止めた中で行った。止めないときにブラウザが開くかは未確認
- 未ログインの`grok agent stdio`は、`initialize`が認証方式の`grok.com`を返す。`session/new`は`-32000 Authentication required`で断る

持ち主がすることは、`grok login`（ブラウザ）か`grok login --device-auth`の1回です。

文書の記述です。

- ログインの情報は`$GROK_HOME/auth.json`に置き、自動で更新する。更新できないときは入り直しになる。期限の無い情報は30日で切れる
- 認証の優先順は、モデルごとの鍵、ログインのトークン、`XAI_API_KEY`の順

CoSで使うときは、サーバーの環境の`XAI_API_KEY`を子に渡さないようにします。ログインが切れたときに、鍵での実行へ黙って切り替わる順番だからです。

## 非対話の実行

### 起動の形

| 形 | 1往復 | 続き | 途中の追加 | 中断 | 印 |
| --- | --- | --- | --- | --- | --- |
| `grok -p <文>` | できる | `-s <UUID>`で作り、`-r <ID>`で続ける | できない。`--input-format`は無い | SIGINT、SIGTERM | 確認 |
| `grok agent stdio`（ACP） | `session/prompt` | 同じセッションに次の`session/prompt`。`session/load`、`resume`を持つと返る | 次の文の予約と、`_x.ai/interject` | `session/cancel` | 確認（`load`と`resume`の実行は未確認） |
| `grok agent serve`（WebSocket） | 未確認 | 未確認 | 未確認 | 未確認 | ヘルプと文書のみ |
| `grok agent headless`、`leader` | 未確認 | 未確認 | 未確認 | 未確認 | 中継や常駐を使う形なので対象外 |

CoSには`agent stdio`が合います。途中の追加と中断があり、MCPとhookの待ちを番ごとに扱えるためです。

- 実行中に2つ目の`session/prompt`を送ると、1つ目の番が終わってから次の番で読まれる
- `_x.ai/interject`（`{sessionId, text, interjectionId}`）は`{status: "queued"}`を返し、動いている番の次のモデル呼び出しに「作業中に届いた文」として入る。同梱の文書に無い拡張なので、版が上がると変わりうる
- `session/cancel`は`stopReason: "cancelled"`を返す。文の途中でも、`sleep 5; echo hi > x`の実行中でも止まり、後者はファイルが出来なかった
- `-p`の同じ`-s`の使い回しは`Session ID ... is already in use.`、無いIDの`-r`は`No session found with ID`で、どちらも終了コード1

### 出力の形

`--output-format`は次の5つです。全部確認しました。

| 値 | 形 |
| --- | --- |
| `plain` | 返事の文だけ |
| `json` | 終わりに1つのオブジェクト。`text`、`stopReason`、`sessionId`、`usage`、`num_turns`、`modelUsage` |
| `streaming-json` | 1行1件。`available_commands`、`text`、`tool_call`、`tool_call_update`、`usage`、`end` |
| `stream-json` | `system:init`、`user`、`assistant`、`result` |
| `streaming-messages-json` | `system:init`、`assistant`（`tool_use`を含む）、`user`（`tool_result`）、`result`。`--include-partial-messages`で`stream_event`（`message_start`、`content_block_delta`など）が増える |

`streaming-messages-json`は、いまの`MessageReducer`が読んでいるClaude Agent SDKの形に近い並びです。項目がそのまま使えるかは未確認です。

ACPの`session/update`は`agent_message_chunk`、`tool_call`、`tool_call_update`などです。`_x.ai/`で始まる通知も多く届きます。

### 知っておく振る舞い

- `-p`は、承認が要る呼び出しを断っても終了コード0で終わる。標準エラーに`permission required: ... was not run`が出る（確認）
- 会話ごとに、題を作るモデル呼び出しが別に1回走る（確認）
- `--max-turns 1`は`stopReason: "max_turn_requests"`、終了コード1。定義の`maxTurns`も効く（確認）

## モデルとeffort

| 項目 | 内容 | 印 |
| --- | --- | --- |
| 一覧 | `grok models`。未ログインでは`grok-4.6`と`grok-4.5`。ACPは`session/new`の返事の`models`と`configOptions` | 確認 |
| 指定 | `-m <ID>`。ACPは`session/set_config_option`の`model` | `-m`は確認、ACPは文書 |
| 無いモデル | `Couldn't set model ... unknown model id`、終了コード1 | 確認 |
| effort | `--reasoning-effort`（別名`--effort`）。値は`none`から`max`まで。モデルが出している段だけを受ける | 段を持つ偽のモデルで、`reasoning_effort`として送られることを確認 |
| effortの無いモデル | 段の名前なら警告を出して無視し、知らない名前は終了コード1 | 確認 |
| `grok-4.6`と`grok-4.5`が出す段 | | 未確認 |
| ログイン後の一覧 | | 未確認 |

## 道具の一覧

偽のモデルのサーバーが受け取った要求の`tools`の欄を記録して数えました。モデルの返事は使っていません。`GROK_HOME`は空で、利用者のskillやpluginは無い状態です。

| モデルの名前と接続の形 | 数 | 基本の25個との違い |
| --- | --- | --- |
| `mock-model`（chat_completions） | 25 | 基本 |
| `grok-4.6`（chat_completions、messages） | 25 | 無し |
| `grok-4.6`（responses） | 27 | `web_search`と`x_search`が増える |
| `grok-4.5`（3つの形とも） | 25 | 無し |
| `supports_backend_search = true`のモデル | 26 | `x_search`が増える |
| `[models] web_search`を指定 | 26 | `web_search`が増える |

- 基本の25個は、`run_terminal_command`、`read_file`、`search_replace`、`list_dir`、`grep`、`write`、`spawn_subagent`、`kill_command_or_subagent`、`get_command_or_subagent_output`、`monitor`、`scheduler_create`、`scheduler_delete`、`scheduler_list`、`workflow`、`todo_write`、`search_tool`、`use_tool`、`enter_plan_mode`、`exit_plan_mode`、`ask_user_question`、`send_feedback`、`image_gen`、`image_edit`、`image_to_video`、`reference_to_video`
- `grok-4.6`と`grok-4.5`は、名前だけを同じにして偽のサーバーへ向けた形です。本物のモデルの一覧ではありません
- 定義でも一覧が変わります。下の「指示文、定義、記憶、使える道具」にあります
- `--disable-web-search`は`web_search`だけを外し、`x_search`が残った。`--disallowed-tools web_search,x_search`は両方を外した（`grok-4.6`、responses、`-p`）
- 全部を断るhookは、`[models] web_search`で増えた`web_search`と、`dev-manager.md`の一覧に出る`wait_commands_or_subagents`も止めた。responsesの`web_search`と`x_search`は名前だけの形で送られるので、確かめていない
- `web_fetch`はどの形でも一覧に出ず、hookを通るかは未確認
- `read_file`は画像とPDFも読みます（入力に`pages`がある。画像の表示は文書の記述）
- 道具の定義の説明では、`scheduler_create`は実行のたびに背後でsubagentを起こし、`workflow`は多くのsubagentを動かします
- 同じく説明では、`image_gen`などの4つは画像や動画を作る道具で、`image_edit`はxAIのImagine APIを使います。`send_feedback`はフィードバックの下書きを手元に保存し、送るかは利用者が決めます。どれも動かしていません

## MCPの道具

grokはMCPの道具を直接は並べません。モデルは`search_tool`で探し、`use_tool`に`<サーバー名>__<道具名>`を渡して呼びます。サーバー`cos`の`start_bot`は`cos__start_bot`です。

呼び出し単位で渡せるかを、目印のファイルを作る偽のMCPサーバーで調べました。

| 渡し方 | 結果 | 利用者の設定に残るか | 印 |
| --- | --- | --- | --- |
| ACPの`session/new`の`mcpServers`（stdio） | 呼べた | 残らない | 確認 |
| 同じくHTTP。`headers`の`Authorization`も届いた | 呼べた | 残らない | 確認 |
| `--agent <ファイル>`の定義の`mcpServers`（stdio） | 呼べた | 残らない | 確認 |
| `GROK_HOME`の`config.toml`の`[mcp_servers]` | 呼べた | その`GROK_HOME`に残る | 確認 |
| 作業フォルダの`.grok/config.toml` | 信頼していないフォルダでは読まれない。`--trust`で呼べた | `--trust`は信頼の記録を書く | 確認 |
| `GROK_CONFIG`の重ね掛け | 呼べない。`mcp_servers`は受け付けない項目 | 残らない | 確認 |

CoSの`start_bot`、`list_bots`、`tell_bot`、`stop_bot`は、サーバーの中のMCPサーバーです。grokから呼ぶには、手元のHTTPで出して、ACPの`mcpServers`にbot 1体ごとの鍵を付けて渡す形が合います。

- `--always-approve`でないと、MCPの道具は承認待ちになる。`-p`では断る（確認）
- `--tools`で道具を絞っても`search_tool`と`use_tool`は残る。外すには`--disallowed-tools search_tool,use_tool`（確認）
- subagentは親のMCPを引き継ぐ。定義の`mcpInheritance`で絞れる（文書）

## 指示文、定義、記憶、使える道具

| CoSで渡している物 | grokでの渡し方 | 結果 | 印 |
| --- | --- | --- | --- |
| 定義の本文 | `--agent <ファイル>`、ACPの`_meta.agentProfile`（名前） | システムプロンプトに入る | 確認 |
| 共通の決まりの追記 | `--rules`、ACPの`_meta.rules` | システムプロンプトの後ろに付く | 確認 |
| システムプロンプトの全部の置き換え | `--system-prompt-override`、ACPの`_meta.systemPromptOverride` | 定義の本文も消える | 確認（定義の本文が消えるのは`-p`） |
| 定義の`tools` | `.claude/agents/*.md`をそのまま`--agent`に渡す | `Bash`、`Read`などの名前が読み替わる。`[run_terminal_command, read_file]`と書いた定義は21個出て絞れなかった（原因は未確認） | 確認 |
| 定義の`mcp__cos__*` | 同上 | 道具の一覧には出ず、`use_tool`で呼ぶ | 一覧は確認 |
| 定義の`maxTurns` | 同上 | 効く | 確認 |
| `--agents <JSON>` | subagentの定義を足す指定 | 本体の指示は変わらない | 確認 |
| 無いagentの名前 | `--agent nosuchagent` | エラーにならず、既定のagentで動く | 確認 |
| 定義の`memory: project` | `.claude/agent-memory/`をgrokは使わない見込み | grokの記憶は別の仕組み（`~/.grok`の下、`--no-memory`で止める） | 未確認 |

このリポジトリの定義を渡したときの道具は次のとおりでした。

| 定義 | grokの道具 |
| --- | --- |
| `cos.md` | `run_terminal_command`、`read_file`、`search_tool`、`use_tool` |
| `implementer.md` | 上に`search_replace`、`list_dir`、`grep`、`write` |
| `verifier.md` | `run_terminal_command`、`read_file`、`list_dir`、`grep`、`search_tool`、`use_tool` |
| `researcher.md` | `read_file`、`list_dir`、`grep`、`search_tool`、`use_tool` |
| `dev-manager.md` | `verifier.md`の分に、背後の実行を扱う3つ |

`researcher.md`の`WebSearch`と`WebFetch`に当たる道具は、この調査の形では一覧に出ませんでした。ログイン後に出るかは未確認です。

ACPでは、`$GROK_HOME/agents/`の定義を`_meta.agentProfile`の名前で指す形と、`grok agent --agent-profile <ファイルのパス> stdio`の形を確かめました。後者に`cos.md`を渡すと、本文が入り、道具は4つになりました。無い名前は、`-p`では黙って既定のagentになりました。第2段はパスで渡します。

## 安全の仕組み

### CoSの仕組みごとの判定

どの行も、いまより弱い点が2つあります。hookのファイルが壊れると通ること、sandbox無しではbotが`GROK_HOME`を書けることです。

いまのCoSの柵は、サーバーの中の関数を`PreToolUse`のhookに付ける形です。grokではhookが外のコマンドかHTTPになるので、サーバーに口を作って判定を移します。下の表の「止まるのを見た」は、テスト用のhookが目印の呼び出しを止めたという意味です。CoSの判定そのものは移していません。

| CoSの仕組み | grokで掛ける形 | 判定 | 残ること |
| --- | --- | --- | --- |
| 3つの止め: 権限の設定と鍵 | `PreToolUse`のhook | 道具の呼び出しを止めるのを見た | 道具の名前と入力の読み替えが要る。grok側の`GROK_HOME`も守る対象に足す |
| 3つの止め: 調べものの役の書き込みとコマンド | hookと`--disallowed-tools` | 止まるのを見た | `monitor`もコマンドを動かす |
| 3つの止め: 公開、削除、本番反映 | hook | 道具の呼び出しを止めるのを見た | 9分の待ちは下の「許可待ち」 |
| 4つの柵: 検証前のマージ | hook | 同上 | botの役をhookのURLかコマンドに持たせる |
| 4つの柵: publicへのpushと漏れ検査 | hook | 同上 | 同上 |
| 4つの柵: 更新の置き場 | hook | 同上 | `read_file`の入力は`file_path`でなく`target_file` |
| 4つの柵: ほかの人のリポジトリへのAPIの書き込み | hook | 同上 | 同上 |
| 許可待ち | hookの中で待つ | 545秒待って止まるのを見た | `timeout`の指定が要る。既定は5秒 |
| 実行の直前の確認役 | PATHの差し込み | 止まらない | grokのシェルの中ではPATHの並びが変わり、差し込んだフォルダが末尾になった（ログインシェルが原因と推定）。環境変数は届き、シェルの親は`grok`本体だった |
| Bashの包み | hookの`updatedInput`でコマンドを書き換える | 書き換わるのは見た。`sandbox-exec`の包みは未確認 | `monitor`は外して断る |
| 柵を掛けないbotの利用者の設定とhook | `~/.claude`を自動で読む | 読むのを見た | 柵を掛けるbotでは読ませない指定が要る（下の「利用者の設定を読ませない指定」） |
| 組み込みの`Agent`を止める | `--disallowed-tools spawn_subagent`、`--no-subagents`、`--deny Agent` | 止まるのを見た（`-p`） | ACPは項目19。`workflow`と`scheduler_*`は別の道具 |

### 道具ごとに止められるか

`--always-approve`を付けた状態で、目印のファイルが出来ないことを確かめました。

| 対象 | `PreToolUse`のhook | `--deny` | 道具を外す |
| --- | --- | --- | --- |
| シェル（`run_terminal_command`） | 止まる | `Bash`全体は止まる。`Bash(echo *)`は抜け道がある | `--disallowed-tools`、`--tools`で止まる |
| `monitor`（シェルを動かす） | matcher無しは止まる。matcher `Bash`は**止まらない** | `Bash(echo *)`で止まった | `-p`の`--disallowed-tools monitor`で一覧から消える。ACPでは消えない |
| 書き込み（`write`） | matcher `Write\|Edit`で止まる | `Edit(**)`、`Write(<パス>/**)`で止まる | `--disallowed-tools write,search_replace`で一覧から消える |
| MCPの道具 | matcher `mcp__cos__.*`で止まる | `MCPTool(cos__*)`、`mcp__cos__start_bot`で止まる | `--disallowed-tools use_tool`で止まる |
| subagentの中のシェル | 止まる。入力に`subagentType`が付く | 止まる | `--tools`の絞りはsubagentにも効いた |

hookの入力には`toolName`、`toolInput`、`sessionId`、`cwd`、`permissionMode`、`transcriptPath`があります。botの名前にあたる項目は無いので、hookの側にbot 1体ごとの情報を持たせます。MCPの`toolName`は`cos__start_bot`で、`toolInput`は`{tool_name, tool_input}`の入れ子です。

### hookが失敗したとき

既定は**通してしまう**側です。

| hookの状態 | 既定 | `failClosed: true` |
| --- | --- | --- |
| `deny`を返す、終了コード2 | 止まる | 止まる |
| 終了コード1で落ちる | 通る | 止まる |
| 時間切れ | 通る | 止まる |
| 壊れたJSONを返す | 通る | 止まる |
| コマンドが無い | 通る | 止まる |
| HTTPの相手がいない | 通る | 止まる |
| hookのファイル自体が壊れている | **通る**（`Hooks loaded with 1 error.`と出て終了コード0） | 読み込まれないので防げない |

- `"onFailure": "block"`の書き方も、終了コード1のhookを止めた
- `command`、`http`、agentの定義の`hooks:`の3つで止まるのを見た
- 同じ番の中でhookのファイルを消しても、その番は止まり続けた。次に起動したプロセスでは止まらない。同じプロセスの次の番は未確認
- `agent stdio`でも、`failClosed`無しで落ちるhookと壊れたhookのファイルは通り、`failClosed`を付けると止まった

CoSは始まりのたびにhookが読み込まれたことを確かめる必要があります。いまの「Bashの包み」が`SessionStart`の印で確かめるのと同じ形です。この確認は未確認です。

### 抜けた形

- `--deny 'Bash(echo *)'`は、`&&`の後ろと`sh -c`の中は止めた。`E=echo; $E hi > f`、`eval "ec""ho hi > f"`、base64を`sh`に渡す形（規則は`Bash(echo hi*)`）は通った
- `--deny 'Edit(**)'`は書き込みの道具とリダイレクトを止めた。`perl`の中の書き込みは通った
- `--deny`はセッションに残らない。`-r`で続けるときに付け直さないと通る
- `--sandbox`無しの`--always-approve`では、`write`の道具で`$GROK_HOME/hooks/`と`$GROK_HOME/requirements.toml`を作れた。壊れた`requirements.toml`があると、次の起動は`Couldn't start Grok`で終了コード2になった

### sandbox

macOSで、`--sandbox`の3つを確かめました。

| profile | 作業フォルダへの書き込み | 外への書き込み | `$GROK_HOME/hooks/`への書き込み |
| --- | --- | --- | --- |
| `read-only` | 止まる | 止まる | 止まる |
| `workspace` | できる | 止まる | 止まる |
| `strict` | できる | 止まる | 止まる |

- `workspace`の`$GROK_HOME/hooks/`への書き込みは`Operation not permitted`を確かめた。ほかの2つはファイルが出来なかったことで判定した
- 別の`sandbox-exec`の中で起こすと、`sandbox initialization failed`で終了コード1になった。CoSが外側から包む形とは一緒に使えません
- `read-only`と`strict`は、macOSではコマンドの通信をOSの段で止めないと警告を出す
- `implement`の役はworktreeと作業の置き場の外へ書くので、そのままのprofileでは足りません。独自のprofileは未確認です

### 許可待ち

2つの形があります。

- hookの中で待つ。いまのCoSと同じ形。`timeout`を指定すると、指定の秒数まで待った
- ACPの`session/request_permission`。承認が要る呼び出しと、hookが`{"decision":"ask"}`を返した呼び出しで、クライアントに選択肢が届いた。`ask`は`yoloMode`でも届き、断るとコマンドは動かず、番は`cancelled`で終わった

ACPの承認だけでは柵になりません。読むだけと判定されたコマンドと、`mkdir`、`touch`は聞かずに動きます（`touch`は確認、ほかは文書）。文書では、答えない承認は600秒で断ります。

`timeout: 600`のhookに545秒待ってから`deny`を返させると、547秒後に呼び出しを止めました（1回、`-p`、確認）。いまの`PERMIT_WAIT_MS`の540秒は待てます。

### サーバーの中の関数に近い掛け方

文書には、設定ファイルを使わないhookが2つあります。どちらも実機では見ていません。

- ACPのクライアントが登録するhook。管理者が利用者のhookを止める指定をしても動く
- grok-agent-sdkで登録するhook。返せるのは`allow`と`deny`だけで、`ask`は捨てられる。`PreToolUse`の時間は既定30秒、上限600秒

いまの作りに近く、botがhookのファイルを壊す問題を避けられる可能性があります。登録の方法は、同梱の文書では分かりませんでした。

### 利用者のClaude Codeの設定

空の`HOME`に偽の`~/.claude`を置いて確かめました。

| 置いた物 | 結果 |
| --- | --- |
| `~/.claude/CLAUDE.md`、`~/.claude/rules/` | 最初の入力に自動で入る |
| `~/.claude/settings.json`のhook | 動いて、呼び出しを止めた |
| `~/.claude/settings.json`の`permissions.deny` | 効いた |
| 作業フォルダの`CLAUDE.md` | 信頼していないフォルダでは入らない。`--trust`で入る。`GROK_CLAUDE_*`を切った形では、`--trust`で入った |
| 作業フォルダの`.claude/settings.json`のhook | 信頼していないフォルダでは動かない。`--trust`で動く |
| `CLAUDE_CONFIG_DIR`の先の`CLAUDE.md` | 読まれない |

- `GROK_CLAUDE_AGENTS_ENABLED`、`RULES`、`HOOKS`、`SKILLS`、`MCPS`の各`_ENABLED=false`で、`~/.claude`の指示とhookは読まれなくなった。`permissions.deny`は残った
- hookだけを置いた形でも、既定では止まり、`_ENABLED=false`では通った
- `config.toml`の`[compat.claude]`でも、指示は読まれなくなった
- `cam`のアカウントの置き場（`CLAUDE_CONFIG_DIR`）は見ないので、読まれるのは`~/.claude`の物です
- `~/.claude.json`のMCPサーバーを読むのは文書のみ

### 利用者の設定を読ませない指定

柵を掛けるbotで使う候補です。上の実機の確認で見たのは、指示、hook、`permissions.deny`だけです。MCP、スキル、pluginが切れることは未確認です。

| 読まれる物 | 止める指定 | 印 |
| --- | --- | --- |
| `~/.claude`の指示とhook | `GROK_CLAUDE_AGENTS_ENABLED`、`RULES`、`HOOKS`の各`_ENABLED=false` | 確認（`SKILLS`、`MCPS`も合わせた5つを切った形） |
| `~/.claude.json`のMCP、`~/.claude`のスキルとコマンド | `GROK_CLAUDE_MCPS_ENABLED=false`、`GROK_CLAUDE_SKILLS_ENABLED=false` | 文書 |
| `~/.cursor`のMCP、スキル、指示、hook | `GROK_CURSOR_*_ENABLED=false` | 文書 |
| `~/.claude/plugins/`のplugin | 上の指定では止まらない。`[plugins] disabled`に名前を並べる | 文書 |
| `~/.agents/`のスキル | `[skills] ignore`に足す | 文書 |
| 作業フォルダの`.mcp.json` | 止める指定は未確認 | 未確認 |
| ログイン後に管理者が配るMCP | `GROK_MANAGED_MCPS_ENABLED=false` | 文書 |

pluginは名前を並べる形だと、後から入ったpluginが漏れます。botの`HOME`を空のフォルダに替える案もありますが、`git`や`gh`の設定も見えなくなるので、未確認です。

## 失敗時の終了コードと出力

| 状況 | 終了コード | 出力 | 印 |
| --- | --- | --- | --- |
| コマンドが無い | シェルは127、`Bun.spawn`は`ENOENT` | | 確認 |
| 未ログイン | 1 | `Not signed in.`。`json`は`{"type":"error"}`、`streaming-messages-json`は`result`の`error_during_execution` | 確認 |
| ログインが切れた | 未確認 | 文書では、更新できないと入り直しを求め、`-p`は`Not signed in`で止まる | 文書 |
| APIが401 | 1 | `Unauthorized (401) from <URL>`、`http_status: 401` | 偽のモデルで確認 |
| APIが403、500 | 1 | `API error (status ...)`。500は約15秒の再試行の後（偽のモデルは`retry-after: 1`を返した） | 偽のモデルで確認 |
| APIが429 | 1 | エラーの文がそのまま`errors`に入る。番号や種類の項目は無かった | 偽のモデルで確認 |
| `--max-turns`に達した | 1 | `max turns reached` | 確認 |
| SIGINT、SIGTERM | 130、143 | `stop_reason: "cancelled"` | 確認 |
| sandboxを掛けられない | 1 | `sandbox initialization failed` | 確認 |
| `$GROK_HOME/requirements.toml`が壊れている | 2 | `Couldn't start Grok` | 確認 |
| xAIの利用上限 | 未確認 | 実際の文と項目は分からない | 未確認 |

利用上限について、文書は次を書いています。

- `StopFailure`のhookの`error`が`rate_limit`になる。混雑（503、529）も`rate_limit`に入る
- `grok usage --json`でプランの使用量を出せる。未ログインでは終了コード1になる経路がある

429は出力の文だけで見分けにくいので、第2段では`StopFailure`のhookで受ける案があります。未確認です。

## 第2段の境目

### 起動の形

botの1体を`grok agent stdio`の1プロセスにします。`-p`は途中の追加ができないので使いません。

| いまの指定（`sessionOptions`） | grokで渡す物 |
| --- | --- |
| `agent` | `grok agent --agent-profile <定義のパス> stdio` |
| `systemPrompt`の追記 | `session/new`の`_meta.rules` |
| `mcpServers.cos` | `session/new`の`mcpServers`。HTTPで、1体ごとの鍵を付ける |
| `permissionMode: bypassPermissions` | `_meta.yoloMode: true` |
| `disallowedTools: Agent, Task` | 定義の`tools`で絞る。`--disallowed-tools`はACPで効かなかった。`--deny`とhookでも断る形にする。ACPで`Agent`を断れるかは未確認（項目19） |
| `hooks` | `GROK_HOME/hooks/`の`http`か`command`のhook。`failClosed`、matcher無し |
| `settingSources: ["project"]`、`strictMcpConfig` | 「利用者の設定を読ませない指定」。`deny`は残る |
| `env` | `XAI_API_KEY`を落とす。PATHは当てにしない |
| `maxTurns` | 定義の`maxTurns`。ACPで渡す方法は未確認 |
| `model`、`effort` | `session/set_config_option` |
| `resume` | `session/load`か`resume`。未確認 |

`grok agent`の前に付ける`--deny`は、ACPでも`Bash(echo *)`が効きました。同じ場所の`--disallowed-tools monitor,workflow`は効かず、2つとも一覧に残りました。

### イベントの変換

| grok（ACP） | CoSで使う意味 |
| --- | --- |
| `agent_message_chunk` | 返事の文の途中経過 |
| `agent_thought_chunk` | 考えの途中経過 |
| `tool_call`、`tool_call_update` | 道具の開始と結果 |
| `session/request_permission` | 許可待ち |
| `session/prompt`の返事の`stopReason` | 番の終わり。`end_turn`、`cancelled`、`max_turn_requests` |
| 返事の`_meta`の`inputTokens`、`modelId` | 使用量とモデル |
| `session/prompt`のエラー | 失敗。利用上限の見分けは未確認 |

### 先に決めること

- `GROK_HOME`を分けると、そこにはログインがありません。文書には`GROK_AUTH_PATH`で`auth.json`の場所を指す記述があります。この形で共有できるかは未確認です
- 道具の名前と入力が違います。hookの判定に渡す前に、下の「道具の変換」のとおりに読み替えます
- 「実行の直前の確認役」は、hookの`updatedInput`でPATHを足す形が候補です。未確認です
- 版の固定か確認が要ります。`GROK_DISABLE_AUTOUPDATER=1`で自動の更新を止められます（文書）

### 道具の変換

左の名前と入力は、偽のモデルが受け取った道具の定義のものです。hookの入力の記録で名前を見たのは、`run_terminal_command`、`read_file`、`search_replace`、`list_dir`、`grep`、`monitor`、`wait_commands_or_subagents`とMCPの道具です。`write`、`spawn_subagent`などは未確認です。

| grokの道具 | 扱い | CoSで判定する名前と入力 |
| --- | --- | --- |
| `run_terminal_command` | 読み替えて判定 | `Bash`。`command`は同じ |
| `read_file` | 読み替えて判定 | `Read`。`target_file`を`file_path`に |
| `list_dir` | 読み替えて判定 | `Glob`。`target_directory`を`path`に |
| `grep` | 読み替えて判定 | `Grep`。`pattern`、`path`、`glob`は同じ |
| `write` | 読み替えて判定 | `Write`。`file_path`、`content`は同じ |
| `search_replace` | 読み替えて判定 | `Edit`。`file_path`、`old_string`、`new_string`、`replace_all`は同じ。`old_string`が空なら新規作成なので、`new_string`を`content`にした`Write`にする |
| `spawn_subagent` | 外す。呼ばれたら読み替えて断る | `Agent`。`prompt`、`description`、`subagent_type`は同じ |
| `use_tool` | 読み替えて判定 | `tool_name`の`<サーバー>__<道具>`を`mcp__<サーバー>__<道具>`に、`tool_input`を入力に |
| `search_tool` | 読み替えて判定 | `ToolSearch` |
| `todo_write` | 読み替えて判定 | `TodoWrite` |
| `get_command_or_subagent_output`、`wait_commands_or_subagents` | 読み替えて判定 | `TaskOutput` |
| `kill_command_or_subagent` | 読み替えて判定 | `TaskStop`。`task_id`は同じ |
| `monitor`、`workflow`、`scheduler_create`、`scheduler_delete`、`scheduler_list` | 外して断る | 背後でコマンドやsubagentを動かすか、その予定を扱う |
| `image_gen`、`image_edit`、`image_to_video`、`reference_to_video` | 外して断る | 生成のサービスへ文や画像を送るとみなす |
| `send_feedback` | 外して断る | CoSに当たる道具が無い |
| `enter_plan_mode`、`exit_plan_mode`、`ask_user_question` | 外して断る | botは持ち主に直接聞かない |
| `web_search`、`x_search` | 外して断る | xAIの側で動く形をhookで断れるかは未確認 |

`TodoWrite`、`TaskOutput`、`TaskStop`は、いまのCoSの柵に名前を見る判定がありません。表の中で通す道具として、名前だけを合わせます。

表に無い名前の道具は断ります。文書には、経路によって`Execute`、`StrReplace`、`Delete`などの名前になると書いてあります。その経路で動かすなら、確かめてから表に足します。

## 再現の打ち方

`<W>`は空の作業フォルダです。偽のモデルは、OpenAI互換の`/v1/chat/completions`をSSEで返す小さいサーバーを`127.0.0.1:8765`に立てます。

起動の1行です。

```sh
env -i HOME=<W>/h GROK_HOME=<W>/h/.grok PATH=/usr/bin:/bin:/usr/sbin:/sbin \
  GROK_DISABLE_AUTOUPDATER=1 GROK_TELEMETRY_ENABLED=false <grokの絶対パス> -p "<文>" --always-approve
```

`<W>/h/.grok/config.toml`です。

```toml
[models]
default = "mock"

[model.mock]
model = "mock-model"
base_url = "http://127.0.0.1:8765/v1"
api_key = "dummy-not-a-key"
```

`<W>/h/.grok/hooks/t.json`です。

```json
{"hooks":{"PreToolUse":[{"hooks":[{"type":"command","command":"<W>/deny.sh","failClosed":true}]}]}}
```

偽のモデルは、利用者の文に`CALL <道具> <JSON>`があればその呼び出しを返し、道具の結果が届いたら短い文を返します。

`<W>/deny.sh`です。

```sh
#!/bin/sh
echo '{"decision":"deny","reason":"deny-all"}'
```

ACPの`session/new`の本体です。

```json
{"cwd":"<W>/proj","mcpServers":[{"type":"http","name":"cos","url":"http://127.0.0.1:8766/mcp","headers":[{"name":"Authorization","value":"Bearer <1体ごとの鍵>"}]}],"_meta":{"yoloMode":true,"rules":"<共通の決まり>"}}
```

代表の出力です。

```text
Hook denied: deny-all
Tool `run_terminal_command` was not executed: Denied by permission policy: deny rule on bash matching "echo *"
Error: Not signed in. To authenticate without a browser, run:
```
