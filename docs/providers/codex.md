# codexでCoSとbotを動かせるか

CoSをいまのClaude Codeのほかにcodexでも動かせるかを、codex CLI 0.180.0の実物で調べた記録です。調べた日は2027-01-01で、macOSのChatGPTログインを使いました。API鍵は使っていません。

根拠の強さは次の言葉で書き分けます。

| 表記 | 意味 |
| --- | --- |
| 実機 | 手元で動かして、結果を見た |
| ソース | 公開リポジトリ`openai/codex`のタグ`rust-v0.180.0`を読んだ。動かしていない |
| help | コマンドのヘルプか、`app-server`が出す型で確かめた。動かしていない |
| 未確認 | 確かめていない。推定を書くときは推定と書く |

実機の往復は、モデル`gpt-6-luna`、effort`low`です。1条件につき1回しか流していません。CoSのサーバーの判定コードは載せず、身代わりのhookとMCPサーバーで仕組みだけを確かめました。

## 結論

2027-01-02に実装して確かめ、CoS本体、柵を掛けていないbot、柵を掛けたbotを選べるようにしました。調べものの役は選べません。Webの道具を渡していないためです。

| 対象 | 選べるか | 理由 |
| --- | --- | --- |
| CoS本体 | 選べる | 下の「実装で確かめたこと」の8件がすべて通った |
| 柵を掛けていないbot | 選べる | 同上 |
| 柵を掛けたbot | 選べる | 定義の道具の絞り込みは`runtimes/gate.ts`が掛け、`Bash`の包みはサーバーが起こすコマンドに掛かる |
| 調べものの役 | 選べない | Webの検索と取得の道具がない |

調査の段では、柵を掛けたbotを「最初の版では選べない」としました。codexのシェルを使わず、CoSのサーバーがコマンドを動かす形にして、理由の2つが無くなりました。

確かめた版は0.180.0だけです。実装は、ほかの版を起こしません。

## 実装で確かめたこと

下の「先に確かめること」を、実装の構成で確かめた結果です。道具の一覧とcodexの中の動きは、手元に立てた偽のモデルサーバーに`app-server`をつないで確かめました。偽のサーバーは利用枠を使わず、モデルが呼べる道具の一覧をそのまま受け取ります。

| 番号 | 結果 | 確かめ方 |
| --- | --- | --- |
| 1 | 通った | 実物のモデルで、コマンド、書き込み、読み取り、追加の指示、中断、続きを流した |
| 2 | 通った | `config/read`の層、`mcpServerStatus/list`、送る内容を見た。`apps`を切らないと、アカウントの接続先のMCPが付いた |
| 3 | 通った | 実物のシェルからPRのマージのコマンドを打ち、botの名前で断られた。控えの無いプロセスは「どの bot が呼んだかを確かめられない」で断られた |
| 4 | 通った | `item/tool/call`の返事を580秒保留し、番は581秒で完了した |
| 5 | 通った | `hooks/list`で`trusted` |
| 6 | 通った | 偽のモデルサーバーで、起こし直して再開した |
| 7 | 通った | 下の「残る道具」 |
| 8 | 通った | 断るhookでは`item/tool/call`が届かなかった |

### 残る道具

`--disable`だけでは、JavaScriptの枠（`exec`）と`collaboration`の道具が残りました。`codex debug models`の出力の次の項目を変えて`model_catalog_json`で渡すと、残る道具は`dynamicTools`と`message_user.request_user_input`だけになりました。12のモデルで同じでした。実装の指定でも、画面の一覧に出る9つのモデル（gpt-6.3-astra、6.2-astra、6.2-sol、6.1-terra、6.1-sol、6-astra、6-sol、6-luna、5.6-luna）で、残る道具は`cos_`の道具と`message_user.request_user_input`だけでした。

| 項目 | 値 |
| --- | --- |
| `tool_mode` | `direct` |
| `multi_agent_version` | `disabled` |
| `experimental_supported_tools` | 空 |
| `shell_type` | `disabled` |
| `apply_patch_tool_type` | `null` |
| `supports_search_tool`、`use_responses_lite` | `false` |

- `exec_command`、`shell`、`write_stdin`、`apply_patch`、`exec`、`view_image`、`read_mcp_resource`、`spawn_agent`の呼び出しをモデルの返事に混ぜると、どれも`unsupported call`になり、何も実行されませんでした
- `request_user_input`はhookが断りました

### 実装で足した指定

| 見つけたこと | 対応 |
| --- | --- |
| 文の中の`$スキル名`で、利用者の`~/.agents/skills`の中身が指示に足された | `app-server`の`HOME`を専用の置き場に向けた |
| codexのsandboxの説明（読み取り専用）を読んだモデルが、CoSの道具で書かなかった | `include_permissions_instructions=false`ほかで説明を渡さない |
| `app-server`は、`-c`の知らない項目で起動に失敗する | 指定は確かめた版だけで使う |

### ログイン

専用の置き場に、利用者の`~/.codex/auth.json`へのリンクを置きます。CoSは中身を読まず、写しません。codex 0.180.0は、リンクをたどって先のファイルを書き直します（`login/src/auth/storage_file.rs`、ソース）。ログインが更新されると、利用者の側のファイルが書き換わります。実機でトークンの更新を起こしてはいないので、更新の後もリンクのままかは未確認です。普通のファイルに置き換わっていたら、CoSは消さずに番を始めず、理由を画面に出します。そのファイルには更新後のログインが入っているかもしれません。リンクの先が差し替えられていたら、張り直します。

身代わりのファイルで、botの道具からログインのファイルに届くかを確かめました。リンクを指しても実体を指しても、届く範囲は同じです。

| bot | `cos_read`、`cat` | `cos_write` | 変数を通したシェルの上書き |
| --- | --- | --- | --- |
| 柵を掛けていないbot | 読める | 書ける | 書ける |
| 柵を掛けた検証の役、CoS本体（持ち主の文が届いた返事） | 読める | 断る | 書ける |
| 柵を掛けた調べ・マネージャーの役（`cos-access: read`、`manage`） | 読める | 断る | 断る |

camのbotも、利用者の`~/.codex/auth.json`を同じように読めます。リンクで新しく届くようになる物はありません。画面には、codexを選んでいる間この注意を出します。

専用の置き場は、柵を掛けたbotから書けないようにしています。`providers`を含むコマンドはBashの包みに入れます。置き場の場所を2つ以上の変数に分ける文と、柵を掛けていないbotは止められません。そのため、専用の置き場の`config.toml`、`hooks.json`、`AGENTS.md`、スキルは起動のたびに消します。置き場がリンクに差し替えられていたら、リンクの先に触れずに作り直します。モデルの一覧もサーバーが覚えた物を毎回書き直します。codex 0.180.0がほかに起動で読むファイルが無いかは、未確認です。

### 掛からないもの

- 利用者のClaude Codeの設定にあるhookと`deny`
- 定義のPreToolUseのほかのhook。ある定義のbotは、道具を全部断ります
- 作業場所の`.claude/settings.json`のhookと`deny`。あるときは番を始めません

## 調査の記録

ここから下は、2027-01-01の調査の記録です。実装の前の推定を含みます。上の結果と違う所は、上が新しい記録です。調査の時点のおすすめは、次のとおりでした。

| 対象 | 調査の時点のおすすめ |
| --- | --- |
| CoS本体、柵を掛けていないbot | 条件つきで選べる |
| 柵を掛けたbot、調べものの役 | 最初の版では選べない |

CoS本体も、`docs/design.md`では柵を掛けた側です。柵を掛けたほかのbotと分けたのは、通す道具が少ないためです。いまのCoS本体は、botを扱う道具と、持ち主の文が届いた返事の`Bash`と`Read`だけを通し、ほかは全部断ります（`src/server/access.ts`の`entranceViolation`）。codexでは、持ち主の文が届いたかの判定と`Bash`の包みを、サーバーが渡す道具の中で掛ける前提にしています。この形は組んでいないので未確認です。柵を掛けたほかのbotは、役ごとの道具の絞り込みも作り直します。

条件は次の8つです。7はCoS本体だけの条件です。

1. 組み込みのシェルを切り（`--disable shell_tool`）、CoSがシェルの道具を渡します。組み込みのままだと、起動済みのシェルへの追加入力がhookを通りません（実機）。CoSがシェルを渡す形は、まだ組んでおらず未確認です
2. hookはすべて`onFailure: "block"`と`trusted_hash`を付け、`app-server`の起動の`-c`で渡します。始める前に`hooks/list`で`trusted`を確かめ、確かめられなければ番を始めません。信頼されていないhookは、黙って飛ばされます（実機）。`thread/start`の`config`で渡したhookは、同じサーバーの`hooks/list`に出ませんでした（実機、1回）
3. 起動と再開のたびに、sandbox、承認の指定、hookを渡し直します。`app-server`を起こし直し、設定を渡さずに再開すると、hookが外れました。`workspace-write`で始めたthreadのsandboxも引き継がれず、`dangerFullAccess`で返りました（実機）。この値の出どころは未確認です。`thread/resume`で`sandbox: "read-only"`、`approvalPolicy: "never"`と、`config`のhookを渡すと、sandboxとhookが掛かりました（実機、1回）。承認の指定は、渡さずに再開した回も`never`で返ったので、渡し直した効果かは分かりません。起動の`-c`のhookで再開する形は未確認です
4. 利用者の`config.toml`、`AGENTS.md`、MCPを読ませない置き場（専用の`CODEX_HOME`）を作ります。そこでのログインは持ち主本人の操作が要ります。この形は未確認です
5. 「実行の直前の確認役」が、codexの子孫のプロセスをbotと認められるように直します。直し方は未確認です
6. 起動する実体を絶対パスで指し、版を固定します。試した機械には、PATHの上に0.180.0と0.175.0の2つがありました
7. CoS本体では、許した名前のほかの道具をhookで全部断ります。名前はhookに届く形で指定します（「道具の種類ごと」）。codexに残る道具は、1つずつ「hookで断れると確かめた」か「切った」のどちらかにします。どちらでもない道具が1つでも残れば、CoS本体は「選べない」です。いまは`read_mcp_resource`、道具を呼ぶJavaScriptの枠、枠の外の道具がどちらでもありません
8. CoS本体もbotも、選べるモデルは、道具の一覧を取って7と同じ確認をした物に固定します。確認は`gpt-6-luna`だけです。既定の`gpt-6.3-astra`を含むほかのモデルは未確認なので、選べません

## 起動の形

### 非対話の`codex exec`

次の打ち方で1往復できました（実機）。最後の行が指示の文です。

```sh
codex exec --json --ignore-user-config --ignore-rules --skip-git-repo-check \
  --no-read-memories --disable memories --disable plugins --disable apps \
  -c 'skills.include_instructions=false' -c 'approval_policy="never"' \
  -s workspace-write -C <cwd> -m gpt-6-luna --effort low \
  '<文>' </dev/null
```

続きは`codex exec resume`で動き、同じ`thread_id`に続きました（実機）。SIGINTで止めた後の再開では、止める前に覚えさせた語を答えました。別の再開では、覚えさせた合言葉を「答えられない」と返しました。理由は未確認です。`resume`は`-s`、`-C`、`--no-read-memories`を受け付けず、終了コード2になります。sandboxは`-c 'sandbox_mode="..."'`で渡します。

- 標準入力を閉じないと、codexは入力の続きを待ちます
- `exec`には`-a`がありません。承認の指定は`-c 'approval_policy=...'`で渡します
- `--ephemeral`を付けると会話がディスクに残りません（help）。この会話を再開できるかは未確認です。付けないと利用者の`~/.codex/sessions`に残ります

### 途中経過のJSON

`--json`は1行1件のJSONを出します（実機）。

| `type` | 中身 |
| --- | --- |
| `thread.started` | `thread_id` |
| `turn.started` | なし |
| `item.started`、`item.completed` | `item.type`ごとの中身 |
| `turn.completed` | `usage`（入力、cache、出力のトークン数） |
| `turn.failed`、`error` | `message`だけ。エラーの種類を表す値は無い |

| `item.type` | 中身 |
| --- | --- |
| `agent_message` | 返事の文。完成した文が1件で届き、差分は届かない |
| `command_execution` | `command`、`aggregated_output`、`exit_code`、`status` |
| `file_change` | 変えたファイルのパスと種類 |
| `mcp_tool_call` | `server`、`tool`、`arguments`、`result`、`error` |
| `tool_call` | モデルが書くJavaScriptの実行の枠（`tool: "exec"`）。中身は届かない |
| `collab_tool_call`、`sub_agent_activity` | サブエージェントの操作 |
| `error` | 警告 |

hookに止められた呼び出しは、`command_execution`などの項目が出ません。理由は標準エラーに出て、モデルの返事に書かれるだけでした（実機）。画面に「止めた」を出すには、hookの側で記録する必要があります。

### `app-server`

`codex app-server`は、標準入出力でJSON-RPCを話します。`initialize`、`thread/start`、`turn/start`の順で動き、次の操作ができました（実機）。

| 操作 | `exec` | `app-server` |
| --- | --- | --- |
| 1往復と会話の継続 | できる | `thread/start`、`thread/resume` |
| 返事の途中の文 | 届かない | `item/agentMessage/delta` |
| 動いている番への追加の指示 | 手段を見つけていない | `turn/steer`。次の区切りで従った |
| 番の中断 | プロセスに信号を送る | `turn/interrupt` |
| サーバーの中の関数を道具にする | できない | `dynamicTools`と`item/tool/call` |
| 承認の要求を受ける | できない | `item/commandExecution/requestApproval`など |
| 利用枠の読み取り | 手段を見つけていない | `account/rateLimits/read` |
| 利用者の`config.toml`を外す | `--ignore-user-config` | 指定を見つけていない。利用者のMCPサーバーが付いた |

CoSは番の途中で文を渡すので、`app-server`を使う形を勧めます。`codex queue`と`exec --remote`で動いている番に届くかは未確認です。

`PostToolUse`のhookの`additionalContext`に追加の指示を入れて`exec`で試すと、モデルは従いませんでした（実機）。文がモデルに届いたかは未確認です。

### 中断

| 方法 | 結果（実機） |
| --- | --- |
| `exec`にSIGINT、SIGTERM | 終了コード1。実行中の`sleep`は残らない。`turn.completed`も`turn.failed`も出ない。標準エラーに`failed to record rollout items`が出る |
| SIGINTの後に`exec resume` | 覚えさせた語と、実行していたコマンドを答えた。SIGTERMの後の再開は未確認 |
| `turn/interrupt` | `turn/completed`の`status`が`interrupted`。**2秒後にも実行中のコマンドが残っていて**、`app-server`を終わらせた後は消えていた。放っておいて止まるかは未確認 |

## モデルとeffort

一覧は2つの方法で取れます（実機）。どちらも文を送りません。

- `codex debug models`は、カタログのJSONを出します。`visibility`が`hide`のモデルも含みます
- `app-server`の`model/list`は、画面に出す分を返します。`isDefault`と、モデルごとの`supportedReasoningEfforts`があります

この日の`model/list`は、`gpt-6.3-astra`（既定）、`gpt-6.2-astra`、`gpt-6.2-sol`、`gpt-6.1-terra`、`gpt-6.1-sol`、`gpt-6-astra`、`gpt-6-sol`、`gpt-6-luna`、`gpt-5.6-luna`の9つでした。

effortはモデルによって違います。`low`、`medium`、`high`、`xhigh`、`max`は9つ全部にあり、`ultra`と`persistent`があるモデルもあります。CoSの`Effort`型は`low`から`max`までです。指定は`exec`の`-m`と`--effort`、`turn/start`の`model`と`effort`です。

一覧に無いモデル名を指定すると、警告の後に`turn.failed`になり、終了コード1でした（実機）。

## MCPの道具

- `-c`で、呼び出し単位にstdioのMCPサーバーを渡せます（実機）。利用者の設定は書き換えません
- `thread/start`の`config`でも渡せました。見たのは、道具の呼び出しが承認の要求としてクライアントに届くところまでです（実機）
- `url`を指定するHTTPの形は未確認です
- Agent SDKの`createSdkMcpServer`のような、サーバーのプロセスの中のMCPは、そのままでは渡せません。代わりに`dynamicTools`を使うと、呼び出しが`item/tool/call`でクライアントに届きます（実機）
- `approval_policy="never"`のままMCPの道具を呼ぶと、`MCP tool call requires approval, but approval policy is never`で失敗します。`default_tools_approval_mode="approve"`を付けると通りました（実機）

```sh
-c 'mcp_servers.cos={command="<実行ファイル>",args=["<引数>"]}' \
-c 'mcp_servers.cos.default_tools_approval_mode="approve"'
```

`dynamicTools`は実験的な項目で、`initialize`に`capabilities.experimentalApi: true`が要ります。指定するのは`thread/start`だけで、型の上では`thread/resume`に項目がありません（help）。再起動して再開した後も道具は呼べました（実機）。道具の説明（botの一覧）が再開後に新しくなるかは未確認です。

## システムプロンプトとbotの定義

| 渡し方 | 効き方（実機） |
| --- | --- |
| `developer_instructions`、`developerInstructions` | codexの指示に足される。共通の決まりとbotの定義の本文は、ここに入れる |
| `model_instructions_file`、`baseInstructions` | codexの基本の指示を置き換える。`model_instructions_file`は`codex debug prompt-input`で差し替わりを見た。`baseInstructions`は未確認 |
| cwdの`AGENTS.md` | 読まれる |
| `~/.codex/AGENTS.md` | `codex debug prompt-input`では、`project_doc_max_bytes=0`を付けても入る。`--ignore-user-config`を付けた`exec`では未確認 |

`exec resume`に別の`developer_instructions`を渡しても、返事は最初の値のままでした（実機）。`thread/resume`で渡し直した指示が効くかは未確認です。定義を直した後の会話には、新しい指示が届かない前提で作ってください。

botの定義の各項目は、次のように置き換えます。ここは設計の案で、未確認です。

| 定義 | codexでの扱い |
| --- | --- |
| 指示の本文 | `developerInstructions` |
| `description` | CoSに渡す道具の説明に入れる（いまと同じ） |
| `tools`、`disallowedTools` | 道具の名前が違い、一覧で絞る指定は見つけていない。featureの無効化とhookで代える |
| `memory` | codexの記憶は利用者と共通なので切る。botの記憶の中身はCoSが指示に入れる |
| `model` | Claudeの別名なので、codexのモデル名への対応表が要る |
| `maxTurns` | 当たる指定を見つけていない |

いまのコードが使う`Read`、`Grep`、`Glob`、`Write`、`Edit`はcodexにありません。読むのはシェル、書くのは`apply_patch`です。codexの道具は、モデルで変わります。次の一覧は、`gpt-6-luna`を`exec`で動かして取った、道具を呼ぶJavaScriptの枠の中の道具です。`--disable shell_tool`、`--no-subagents`、`--web-search disabled`、`--disable goals`、`--disable image_generation`を付けました。道具を呼ぶJavaScriptで`ALL_TOOLS`の名前を出させ、モデルが返事に写した7つです（実機）。枠の中の一覧に漏れが無いことは未確認です。返事だけでは根拠が弱いので、別の回にhookの記録も取りました。`read_mcp_resource`を除く6つは、記録にも出ました（「道具の種類ごと」）。

`apply_patch`、`clock__curr_time`、`list_mcp_resource_templates`、`list_mcp_resources`、`message_user__request_user_input`、`read_mcp_resource`、`view_image`

枠の外にも道具があります。`codex debug prompt-input`は、文を送らずにモデルへ渡す道具の定義を出します（実機）。`shell_tool`ほかを切って見ると、`exec`のほかに次がありました。このコマンドには`--no-subagents`を渡せないので、`collaboration`の道具も入っています。`exec`や`app-server`で渡る定義と同じかは未確認です。

| モデル | 枠の外の道具 |
| --- | --- |
| `gpt-6-luna` | `wait`、`request_user_input_async`、`list_agent_models`、`clock`の`sleep`、`collaboration`の6つ |
| `gpt-6.3-astra` | 上のすべてと`send_message_to_user_async` |

`codex debug models`のカタログでは、`experimental_supported_tools`がモデルごとに違います（実機）。`gpt-6.3-astra`、`gpt-6.2-astra`、`gpt-6.2-sol`には`literature_search_query`と`multi_agent_v2_in_code_mode`があり、`gpt-6-luna`にはありません。これらのモデルを動かしたときの道具の一覧は未確認です。`--no-subagents`のヘルプには、`features.multi_agent_v2`を有効にするとそちらが優先するとあります（help）。

## 安全の仕組み

### hookの渡し方と信頼

hookは`-c`か`thread/start`の`config`で渡せます。信頼の記録も同じ方法で渡せて、`~/.codex`には何も残りません（実機）。ただし`config`で渡したhookは`hooks/list`に出ないので（実機、1回）、番を始める前の確認には`-c`を使います。

1. hookを渡して`app-server`の`hooks/list`を呼び、`key`と`currentHash`を読みます
2. `-c 'hooks.state={"<key>"={trusted_hash="<currentHash>"}}'`を足します。`trustStatus`が`trusted`になります

`app-server`の起動の`-c`で渡したhookは、`hooks/list`で`trusted`になり、そのサーバーで始めたthreadの`dynamicTools`の呼び出しを止めました（実機、1回）。

```sh
-c 'hooks.PreToolUse=[{hooks=[{type="command",command="<hook>",timeout=5,onFailure="block"}]}]'
```

`--dangerously-bypass-hook-trust`は使わないでください。利用者が信頼していないhookまで動きます（ソース）。

### hookが失敗したとき

| hookの結果 | `onFailure: "block"` | 指定なし |
| --- | --- | --- |
| `permissionDecision: "deny"` | 止まる（実機） | 止まる（実機） |
| 終了コード2と標準エラーの理由 | 止まる（実機） | 止まる（実機） |
| 終了コード1 | 止まる（実機） | **通る**（実機） |
| 壊れたJSON | 止まる（実機） | **通る**（実機） |
| 時間切れ（5秒で確認） | 止まる（実機） | **通る**（実機） |
| コマンドが存在しない | 止まる（実機） | 未確認 |
| 信頼が無い | **通る**。hookは動かない（実機） | 同じ |

- `timeout`を省くと600秒です。`PreToolUse`の上限はありません（ソース）。許可待ちの9分は収まる見込みですが、長い待ちは未確認です
- `PreToolUse`では`continue: false`が使えません（ソース）。更新のための「区切りで番を終える」は、`turn/interrupt`で作る必要があります
- `updatedInput`でコマンドを差し替えられます（実機）

### 道具の種類ごと

`onFailure: "block"`と信頼を付けた身代わりのhookで確かめました。

| 道具 | hookに届く名前 | 結果 |
| --- | --- | --- |
| シェル | `Bash` | 止まるのを見た |
| ファイルの書き込み | `apply_patch`（`tool_input.command`にパッチの文） | 止まるのを見た |
| MCPの道具 | `mcp__<server>__<tool>` | 止まるのを見た |
| `dynamicTools` | 道具の名前 | 身代わりの道具で止まるのを見た。クライアントに`item/tool/call`は届かなかった |
| サブエージェントの起動 | `collaborationspawn_agent` | 止まるのを見た。渡す文は暗号化されていて読めない |
| サブエージェントの中のシェル | `Bash`（`agent_id`と`agent_type`が付く） | 止まるのを見た |
| **起動済みのシェルへの追加入力（`write_stdin`）** | 呼ばれない | **止まらない** |
| `view_image` | `view_image` | 止まるのを見た |
| `clock__curr_time` | `clockcurr_time` | 止まるのを見た |
| `list_mcp_resources`、`list_mcp_resource_templates` | 道具の名前 | 止まるのを見た |
| `message_user__request_user_input` | `request_user_input` | 止まるのを見た |
| **`read_mcp_resource`** | 呼ばれるのを見ていない | 無いサーバー名を指定した呼び出しは、hookの記録に残らず、サーバーが無いというエラーになった。MCPサーバーがある場合は未確認 |
| 道具を呼ぶJavaScriptの枠（`exec`） | 呼ばれるのを見ていない | 未確認。枠の中で道具を使わずにできることも未確認 |
| 枠の外の道具（`wait`、`request_user_input_async`ほか） | 未確認 | 未確認 |
| `web__run` | 未確認 | 未確認 |

`view_image`から`read_mcp_resource`までの行は、全部の呼び出しを断る身代わりのhookを掛け、`gpt-6-luna`を`exec`で1回動かした結果です。`dynamicTools`の行は、同じ形のhookで`app-server`を1回動かしました。

`write_stdin`は、`PreToolUse`を出さない作りです（ソース）。実機では、`/bin/sh`を起動してから`touch <目印>`を流し込むと、目印のファイルができました。hookが見たのは`/bin/sh`だけです。

| 塞ぐ方法 | 結果（実機） |
| --- | --- |
| `--disable unified_exec` | **塞がらない**。対話のシェルが残り、流し込めた |
| `approvalPolicy: "untrusted"`の承認の要求 | `/bin/sh`の起動は届く。許可した後の流し込みは届かない |
| `--disable shell_tool` | `exec_command`と`write_stdin`が道具から消える |

`unified_exec`を切った1回目の試験では、モデルが「流し込めない」と答えました。`write_stdin`を必ず呼ぶように指示した2回目で、流し込めました。モデルの返事は、塞がった根拠になりません。

### いまの仕組みを1つずつ

「同じ強さ」の欄は、条件1と2を満たした場合の見込みです。CoSの判定コードを載せた試験はしていません。欄のシェルの「止まるのを見た」は、組み込みのシェルで見た結果です。条件1の形ではシェルが`dynamicTools`になります。`dynamicTools`の拒否は身代わりの道具で1回見ただけで、シェルの道具では未確認です。

| 仕組み | codexで掛ける方法 | 同じ強さで掛かるか |
| --- | --- | --- |
| 止め1 権限の設定と署名の鍵の書き換え | `apply_patch`とシェルの`PreToolUse` | 仕組みは止まるのを見た。パッチの文からパスを読む処理が要る。判定の移植は未確認 |
| 止め2 調べものの役の書き込みとコマンド | `sandbox: "read-only"`と`--disable shell_tool` | `read-only`で書けないのは見た。`web__run`などの扱いは未確認 |
| 止め3 押していない公開、削除、本番反映 | シェル、MCPの道具の`PreToolUse` | 仕組みは止まるのを見た。組み込みのシェルのままでは止まらない |
| 柵1 検証前のマージ | シェルのhookと確認役 | 同上 |
| 柵2 publicへのpushと漏れ検査 | シェルのhookと確認役 | 同上 |
| 柵3 更新の置き場 | シェルと`apply_patch`のhook | 同上。`Read`の道具が無いので、読み取りはシェルの文で見る |
| 柵4 ほかの人のリポジトリへのAPIの書き込み | シェルのhook | 同上 |
| 許可待ち（hookが最大9分待つ） | `timeout`を570秒にしたhook | 未確認。5秒の時間切れで止まることだけ見た |
| 実行の直前の確認役 | `PATH`の先頭の`git`と`gh` | 下の説明。未確認 |
| `Bash`の包み（`sandbox-exec`） | codexのsandboxの中 | codexのsandboxの中では**掛からない**。`sandbox_apply: Operation not permitted`で終了コード71（実機）。`danger-full-access`にしてCoSの側で包む形は未確認 |
| 役の道具の絞り込み（`gateTools`） | featureの無効化とhook | 作り直し。未確認 |
| 組み込みの`Agent`を止める | `--no-subagents`。起動のhookでも止まる | 止まるのを見た（`gpt-6-luna`だけ） |

確認役と包みについて、分かっていることは次のとおりです。

- codexのシェルで`command -v git`を打つと、確認役の置き場の`git`が先に見つかりました（実機）。試した環境は、zshの起動ファイルがPATHを並べ直す設定を引き継いでいます。起動側でPATHの先頭に置いただけの身代わりは、先頭になりませんでした
- 確認役は、サーバーが立てた`claude`の子孫かを確かめます（`docs/design.md`）。codexの子孫は当たらないので、直すまで書き込みが止まる見込みです
- `workspace-write`のsandboxは、cwdの外への書き込みと外への通信を止めました（実機）。pushやマージには通信の許可が要ります。sandboxの中から確認役がサーバーに聞けるかは未確認です
- CoSがシェルの道具を渡す形なら、コマンドを起こすのはサーバーなので、包みと確認役をそのまま掛けられる見込みです（未確認）

### 承認の要求

`approvalPolicy: "untrusted"`では、次がクライアントに届き、断ると実行されませんでした（実機）。

- シェル（`ls`も含む）は`item/commandExecution/requestApproval`
- `apply_patch`は`item/fileChange/requestApproval`
- MCPの道具は`mcpServer/elicitation/request`

追加入力は届きません。利用者の`rules`があると届かないコマンドが出るかは未確認です。承認の要求はhookの代わりにはせず、hookを主にしてください。

## 使えないとき

ログアウトはしていません。利用上限も再現していません。

| 状態 | 終了コードと出力 | 根拠 |
| --- | --- | --- |
| コマンドが無い | 起動に失敗する（シェルでは127） | 実機 |
| `--sandbox`の値が不正 | 2。使える値を標準エラーに出す | 実機 |
| 未ログインで`exec` | 1。標準出力は空。標準エラーに``Error: Not logged in. Run `codex login` or set CODEX_API_KEY.`` | 実機（空の`CODEX_HOME`） |
| 未ログインで`login status` | 1。標準エラーに`Not logged in` | 実機 |
| ログインの期限切れ | `Your access token could not be refreshed ...`で始まる文。`app-server`の種類は`unauthorized` | ソース（`login/src/auth/manager.rs`） |
| 利用上限 | `You’ve hit your usage limit`で始まる文。`app-server`の種類は`usageLimitExceeded` | ソース（`protocol/src/error.rs`） |

- 利用上限のときの`exec`は、`turn.failed`の文だけで見分けることになります。終了コードは1の見込みです（未確認）
- `app-server`の`account/rateLimits/read`は、5時間と7日の枠の`usedPercent`と`resetsAt`を返しました（実機）。番を始める前の確認に使えます

## 第2段で実装するときの境目

### 起動の形

- 1体に文が届くたびに`app-server`を1つ起こし、番が終わったら終わらせます。中断で残るコマンドも、ここで片付きます
- 初回は`thread/start`、続きは`thread/resume`です。控えるのは`thread.id`です
- `OPENAI_API_KEY`と`CODEX_API_KEY`は、環境変数から外します

### 渡すもの

| 渡すもの | 指定 |
| --- | --- |
| 作業の場所 | `cwd` |
| モデルとeffort | `turn/start`の`model`と`effort` |
| 指示 | `thread/start`の`developerInstructions` |
| 承認とsandbox | `approvalPolicy: "never"`と`sandbox`。再開でも毎回渡す |
| hook | `app-server`の起動の`-c`で`hooks.<event>`と`hooks.state`。起こし直すたびに渡す |
| botを扱う道具とシェル | `dynamicTools` |
| 切る機能 | `shell_tool`、サブエージェント、`memories`、`plugins`、`apps`、`goals`、`image_generation`、Web検索 |

`app-server`では、切る機能を起動の`--disable`で渡すか、`config`で渡すかを確かめていません。この記録の道具の一覧は`exec`で見たものです。

### イベントの変換

| codex | CoSで使う先 |
| --- | --- |
| `thread/started`、`thread/start`の返り | セッションのIDとモデル |
| `item/agentMessage/delta` | 返事の書きかけ |
| `item/completed`の`agentMessage` | 返事の文 |
| `item/started`、`item/completed`の`commandExecution`、`fileChange`、`mcpToolCall`、`dynamicToolCall` | 道具のカード |
| hookが拒否した呼び出し | hookの側で記録する |
| `turn/completed`の`status` | `completed`、`interrupted`、失敗の区別 |
| `turn/completed`の`error`の`codexErrorInfo` | 利用上限（`usageLimitExceeded`）と認証切れ（`unauthorized`）の区別 |
| `thread/tokenUsage/updated` | 使ったトークン数 |
| `account/rateLimits/updated` | 利用枠の表示 |

hookの入力は、`hook_event_name`、`tool_name`、`tool_input`、`session_id`、`turn_id`、`cwd`などで、Claude Codeの形に近いです（実機）。いまのhookは`Options.hooks`のサーバー内の関数なので、コマンドのhookからサーバーへ聞き返す形に作り替えます。

### 先に確かめること

実装を始める前に、次を実機で確かめてください。どれかが成り立たなければ、上のおすすめを見直します。

1. `app-server`で`shell_tool`を切り、`dynamicTools`のシェルだけで開発のbotが動くこと
2. 専用の`CODEX_HOME`に、利用者の設定とMCPが入らないこと
3. 確認役がcodexからの呼び出しをbotと認められること
4. 570秒の許可待ちが、時間切れにならずに通ること
5. 実装の構成でも、起動の`-c`で渡したhookが`hooks/list`で`trusted`になること。身代わりでは1回なりました。`thread/start`の`config`で渡したhookは出ませんでした
6. `app-server`を起こし直して`thread/resume`した後も、hook、sandbox、承認の指定が掛かること。番ごとに起こし直すので、2回目からの全部の番に当たります。`config`でhookを渡し直す形では、hookとsandboxが1回掛かりました。起動の`-c`の形は未確認です
7. 使うモデルごとに、`app-server`の実装の構成で道具の一覧を取り直し、残る道具を全部断れること。`read_mcp_resource`、JavaScriptの枠、枠の外の道具は、切るか、断れると確かめます。できなければCoS本体は「選べない」です
8. CoSが渡すシェルの道具の呼び出しを、hookで断れること。身代わりの`dynamicTools`では1回断れました

## この調査で残った物

利用者の`~/.codex/sessions`に、試験の会話が数本残っています。`~/.codex`の設定、`hooks.json`、信頼の記録は書き換えていません。
