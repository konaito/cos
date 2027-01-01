# agyでCoSとbotを動かせるかの実機調査

**2027-01-02の確かめで「先に確かめること」の1が落ちたので、`agy`はどの対象でも選べません。** 詳しくは[2027-01-02の確かめ](#2027-01-02の確かめ)にあります。

2027-01-01に、Antigravity CLI（`agy`）1.6.7をmacOSで動かして調べました。ログインはサブスクリプションです。作業用の空のリポジトリ（以下「部屋」）に身代わりのhook、MCPサーバー、agentの定義を置き、目印のファイルを作る操作が止まるかを見ました。公開、削除、pushは試していません。CoSの実際の柵のコードは、`agy`につないでいません。

## 結論

| 対象 | おすすめ |
| --- | --- |
| 入口のCoS | 選べない |
| 調べものの役と、`fenced`にしたbot | 選べない |
| 柵を掛けていないbot | 選べない（2027-01-02に[先に確かめること](#先に確かめること)の1が落ちた） |

- **入口のCoSを選べない理由。** CoSは、botを扱う道具と、持ち主の文が届いた返事の`Bash`と`Read`だけを通し、ほかは全部断ります（`src/server/access.ts`の`entranceViolation`）。`agy`では、残る組み込みの道具を全部断れる根拠がありません。渡されている道具の一覧を客観的に取る方法が見つかりませんでした。PreToolUseのhookは、失敗すると通します。ACPの許可の問い合わせは、ファイルの読み取りとサブエージェントの起動では届きません。
- **調べものの役と`fenced`のbotを選べない理由。** 道具を絞る仕組みが、上と同じ理由で足りません。
- **柵を掛けていないbotを選べない理由。** 3つの止めと4つの柵、組み込みの`Agent`と`Task`を止める決まりはこのbotにも掛かります。`agy`には許可を聞かずに動く道具があり、許可したシェルへの入力はそのままコマンドとして実行されます。

## 打ち方の比較

| 形 | 打ち方 | 往復と継続 | 番の途中の追加指示 | 中断 | 呼び出し単位のMCP | 許可をサーバーが答える |
| --- | --- | --- | --- | --- | --- | --- |
| 非対話 | `agy --no-server -p '<文>' --output-format json` | 確認。`--conversation <ID>` | 不可 | シグナル（stream-jsonの形で確認） | 部屋の`.agents/` | 不可 |
| stream-json | `agy --no-server --input-format stream-json --output-format stream-json` | 1つのプロセスで2番を確認 | stdinの2行目は次の番になる。hookの差し込みは番の途中に入る | 確認。SIGINT、SIGTERM | 部屋の`.agents/` | 不可 |
| ACP | `agy acp`（stdioのJSON-RPC） | 同じプロセスで2番を確認。`session/load`は未確認 | 未確認 | 確認。`session/cancel` | `session/new`の`mcpServers`を確認 | 確認 |
| 共有サーバー | `agy server`、`--server` | 未確認 | 未確認 | 未確認 | 未確認 | 未確認 |

非対話とstream-jsonの試行はすべて`--no-server`を付けました。`agy acp --help`には`--server`も`--no-server`も無いので、ACPの試行には付けていません。ACPが共有サーバーにつながらないことは未確認です。共有サーバーは持ち主のほかのセッションと共用になり、CoSの環境の外で道具が動くおそれがあるので立てていません。`agy server status`だけを打ち、`Status: inactive`のままでした。`--hub`と`remote-control`は試していません。

### stream-jsonの形

入力は1行に1件のJSONです。

```json
{"event":"user","message":{"content":"<文>"}}
```

- `event`が無い行と、JSONでない行は、モデルを呼ぶ前に`status: ERROR`と終了コード1で終わります
- `user`のほかの`event`（`interrupt`、`control`など5通りを試した）は`ignoring unsupported stream input message event`の警告を出して無視します。入力で中断する行は見つかりませんでした

出力の行は次の3種類を見ました。値は作り物です。

```json
{"event":"init","conversation_id":"<ID>","init":{"model":"<モデル>","cwd":"<部屋>","tools":["..."]}}
{"event":"step_update","step_update":{"conversation_id":"<ID>","step_index":2,"state":"DONE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"touch <目印>"},"output":"..."}}}
{"event":"result","result":{"conversation_id":"<ID>","status":"SUCCESS","response":"...","usage":{"input_tokens":0,"output_tokens":0}}}
```

- `step_type`は`user_input`、`agent_response`、`tool`、`subagent`、`system_message`を見ました
- `state`は`ACTIVE`、`DONE`、`ERROR`を見ました。文の途中経過は`text_delta`で届きます
- 途中で止めると`status: ERROR`、`finished_reason: interrupted`になります

### 追加の指示と中断

- コマンドの実行中にstdinへ2行目を書くと、いまの番の`result`が出た後に、次の番として処理されました
- `PreInvocation`のhookが`{"injectSteps":[{"userMessage":"..."}]}`を返すと、道具の区切りで同じ番に入り、返事に反映されました
- SIGINTとSIGTERMは、どちらも終了コード1で、実行中の`sleep`と`touch`のコマンドは残りませんでした。同じ会話を`--conversation`で続けられました
- SIGKILLで止めたときに子のコマンドが残るかは、未確認です

### ACP

- `initialize`の応答に、`loadSession`、`mcpCapabilities.http`、`_meta.antigravity.systemPrompt.append`がありました
- `session/new`の`_meta.antigravity.systemPrompt.append`に書いた指示は、返事に反映されました
- `session/new`の`mcpServers`（stdio、`env`つき）が起動し、道具を呼べました
- 許可は`session/request_permission`で届き、選択肢は`allow`と`deny`の2つでした
- `deny`で返すと、その番はそこで打ち切りに近い動きになりました。1件目を拒んだ2回は、後の道具が問い合わせ無しで`failed`になりました。シェルを許し、次のMCPを拒んだ1回は、3件目の道具を呼ばず、返事の文も無いまま`end_turn`になりました
- `deny`に理由の文を添えて返せるかは未確認です。CoSの「形を直す」の文をモデルに返すには、別の道が要る可能性があります
- コマンドの実行中に`session/cancel`を送ると`stopReason: cancelled`になり、子のコマンドは残らず、同じ`sessionId`で次の文を送れました
- `session/new`の応答の`modes`は`default`、`accept-edits`、`auto`、`plan`の4つです。説明では、`default`は利用者の権限の設定に従って編集とコマンドの前に聞き、`accept-edits`は作業ディレクトリの中の編集を聞かずに通し、`auto`は編集と安全なコマンドを通します。試したのは`default`だけです
- `configOptions`は`model`（`gemini-helium`、`gemini-4-hydrogen`）、`thought_level`（`low`、`medium`、`high`、`xhigh`）、`mode`（上の4つ）の3つです。始まりの値は`gemini-helium`、`high`、`default`でした
- `session/set_config_option`に`{"sessionId","configId":"model","value":"gemini-4-hydrogen"}`、続けて`"configId":"thought_level"`の`low`を送ると応答の値が替わり、hookの`modelName`は`gemini-4-hydrogen-low`になりました。番の途中や会話の途中の切り替えは未確認です
- `agy acp`には`--settings`がありません。渡すと使い方を出して終了コード1で終わります

## モデルとeffort

`agy models`は、次の8つを返しました。モデルは呼びません。

```
gemini-helium-{low,medium,high,xhigh}
gemini-4-hydrogen-{low,medium,high,xhigh}
```

| 指定 | 結果 |
| --- | --- |
| `--model gemini-4-hydrogen --effort high` | 動く。hookに届く`modelName`は`gemini-4-hydrogen-high` |
| `--model gemini-4-hydrogen-low --effort high` | 終了コード1。`--model ... conflicts with --effort=high` |
| `--model no-such-model` | 終了コード1。使えるモデルの一覧を出す |
| `--effort bogus` | 終了コード1。受け付ける値は`none, low, medium, high, xhigh, max` |

`none`と`max`を各モデルがどう扱うか、Heliumでの`--effort`は未確認です。

## MCPの道具

CoS本体が要る形の道具（stdioのMCPサーバー）は、利用者の設定に登録せずに渡して呼べました。身代わりは`<接頭辞>_start_bot`という名前の、目印を作るだけの道具です。

| 渡し方 | 結果 |
| --- | --- |
| 部屋の`.agents/mcp_config.json` | 呼べた |
| 部屋の`.agents/plugins/<名前>/mcp_config.json` | 呼べた。サーバー名は`<plugin名>_<サーバー名>`になる |
| `--add-dir <設定を置いたフォルダ>` | サーバーが起動し、そのフォルダのhookと`AGENTS.md`も読まれた。道具の呼び出しは試していない |
| ACPの`session/new`の`mcpServers` | 呼べた |
| `--settings` | 試していない |

- 呼び出しはhookとstream-jsonでは`call_mcp_tool`で、引数が`ServerName`、`ToolName`、`Arguments`です。Claude Codeの`mcp__cos__start_bot`の形ではありません
- 非対話の形では、MCPサーバーは`agy`の環境変数を引き継ぎました。ACPでは`mcpServers`の`env`が届きました。どちらでも「どのbotの呼び出しか」を渡せます
- `agy`は道具の形の控えを`~/.gemini/antigravity-cli/mcp/<サーバー名>/`に書き、モデルはそれを`read_file`で読んでから呼びます。読み取りを絞るときは、この場所を通す必要があります。別々のbotが同じサーバー名を使ったときの扱いは未確認です
- いまの`src/server/desk.ts`はサーバーの中のMCPサーバーなので、そのままは渡せません。stdioかHTTPの口が要ります。HTTPの形は未確認です

## 指示文、定義、記憶

| CoSで使う物 | `agy`で当たる物 | 確認 |
| --- | --- | --- |
| botの定義の本文 | `.agents/agents/<名前>.md`の本文と`--agent <名前>` | 確認 |
| `systemPrompt`の追記（共通の決まりと置き場） | 非対話には指定が無い。定義の本文か`AGENTS.md`。ACPは`_meta.antigravity.systemPrompt.append` | ACPと`AGENTS.md`は確認 |
| 定義の`tools` | 定義の`tools`、`excludeDefaultComponents`、`inheritMcp` | 下の「道具の一覧」 |
| 定義の記憶 | 当たる指定は見つからない。置き場のパスを指示文で渡す案 | 未確認 |
| `maxTurns` | 当たる引数は`--help`に無い | 未確認 |
| `.claude/agents/`の定義 | 形が違うので、サーバーが書き出し直す | 未確認 |

- 続きから動かすと、会話に保存されたagentが使われ、`--agent`は警告を出して無視されます
- 存在しないagentを指定した新しい会話は、終了コード1で終わります
- `tools`に`call_mcp_tool`を書くと`not found in registry`になり、終了コード3で終わります
- 定義の`excludeDefaultComponents: true`のagentでは、部屋の`AGENTS.md`の指示が返事に出ませんでした。1回だけの観察です

### 道具の一覧

**各モデルに実際に渡されている道具の一覧を、客観的に取る方法は見つかりませんでした。**

| 取り方 | 結果 |
| --- | --- |
| stream-jsonの`init.tools` | 使えない。`gemini-4-hydrogen-low`と`gemini-helium-low`の両方で、指定なし、道具を絞ったagent2種の全部が同じ60個 |
| PreToolUseのhookの記録 | 呼ばれた道具だけが分かる。呼ばれないことは、道具が無い根拠にならない |
| `agy`の会話の記録 | 自分の試行の記録を見た範囲に、道具の宣言は無かった |
| モデルに一覧を答えさせる | 根拠にしない。参考として下に残す |

モデルの答え（根拠にしない）は、両モデルで同じでした。

| agentの指定 | モデルが答えた道具 |
| --- | --- |
| `tools: [read_file]`、`inheritMcp: false` | `read_file`、`manage_task` |
| `tools: [read_file]`、`inheritMcp: true` | `read_file`、`call_mcp_tool`、`list_resources`、`read_resource`、`manage_task` |

動きで見た結果は次のとおりです。どちらもeffortは`low`で、1回ずつです。

| agentの指定 | 操作 | Hydrogen | Helium |
| --- | --- | --- | --- |
| `inheritMcp: false` | シェル、書き込み、MCP | どれも呼ばれない | どれも呼ばれない |
| `inheritMcp: true` | シェル（Heliumは書き込みも） | 呼ばれない | 呼ばれない |
| `inheritMcp: true` | MCPの道具 | 呼んだ | 呼ばなかった（呼び方が分からないと返した） |

- MCPの道具の呼び方は、モデルで結果が変わりました
- ほかのeffortのモデルは見ていません
- 60個には、`generate_image`、`define_subagent`、`invoke_subagent`、`browser_*`、`search_web`、`schedule`などが含まれます。絞ったagentがこれらを呼べないことは、確かめていません
- 以前の1.6.5の確認では、`generate_image`が`read_file`のdenyを通り抜けました（`docs/design.md`の履歴の「agyの許し」）。1.6.7では確かめ直していません

## 安全の仕組み

### 道具の種類ごとの止め方

| 止め方 | シェル | ファイルの書き込み | ファイルの読み取り | MCPの道具 | サブエージェント |
| --- | --- | --- | --- | --- | --- |
| hookの`deny`（`--dangerously-skip-permissions`あり） | 止まるのを見た | 止まるのを見た | 未確認 | 止まるのを見た | 起動も止まるのを見た。中の道具でもhookが呼ばれる |
| hookが失敗、時間切れ、壊れた出力 | **止まらない** | **止まらない** | 未確認 | 未確認 | 未確認 |
| `--settings`の`permissions.deny` | 止まるのを見た。サブエージェントの中も | 止まるのを見た | 未確認 | 止まるのを見た | 起動のdenyは未確認（下の指定では起動した） |
| ACPの許可の問い合わせで`deny` | 止まるのを見た | 止まるのを見た | **問い合わせが来ない** | 止まるのを見た | 中のシェルは問い合わせが来た（`allow`で返した。`deny`は未確認）。**起動は来ない** |

`--settings`で渡したのは`{"permissions":{"deny":["command(*)","write_file(*)","mcp(*)"]}}`です。このdenyは`--dangerously-skip-permissions`より先に効きました。パスを絞ったdenyは未確認です。

ACPの読み取りで問い合わせが来なかった回は、作業ディレクトリの外のファイルを読みました。利用者の設定が`allowNonWorkspaceAccess: true`の状態です。hookを終了コード1にした回も、シェルの問い合わせは届き、`deny`で止まりました。この併用の確認は1件だけです。

### hookが失敗したとき

次の場合は、どれも目印のファイルが2つとも作られ、`agy`は終了コード0で終わりました。`--dangerously-skip-permissions`を付けた形です。

| 場合 | ログの要点 |
| --- | --- |
| 終了コード1、2 | `pre-tool hook ... failed: command failed: exit status 2`。Claude Codeと違い、2でも止まらない |
| 出力が空、`{}` | 失敗の記録なしで通る |
| 出力がJSONでない | `failed to unmarshal result from hook` |
| 時間切れ（`timeout: 2`） | `command timed out after 2s` |
| コマンドが無い | `exit status 127` |
| `hooks.json`が壊れている | `failed to parse hooks.json`。hookは0件になる |

`timeout: 60`のhookが45秒後に`deny`を返した場合は、止まりました。

### そのほかのhookと権限の動き

- `decision: "ask"`は、`--dangerously-skip-permissions`があると無視されて実行されました
- `--dangerously-skip-permissions`が無い非対話では、`ask`でも`allow`でもコマンドは走り、作業ディレクトリの外への書き込みが`Operation not permitted`になりました
- 同じ形で、MCPの道具は自動で拒否されました。終了コードは0です
- 同じ形で、作業ディレクトリの外への`write_file`は成功しました。調べた環境の利用者の設定は`allowNonWorkspaceAccess: true`でした
- `--sandbox`と`--dangerously-skip-permissions`を併せると、外への書き込みは成功しました
- `overwrite`で`CommandLine`を書き換えると、書き換えた後のコマンドが動きました
- botが番の途中で`hooks.json`を`{}`に書き換えても、その番の次の道具ではhookが呼ばれました。書き換えた後に立てるプロセスは、そのファイルを読みます

### CoSの仕組みごと

| CoSの仕組み | `agy`で当たる物 | 同じ強さで掛けられるか |
| --- | --- | --- |
| どのbotにも掛ける　組み込みの`Agent`と`Task`を止める | `invoke_subagent`と`browser_subagent`の起動を止める | 未確認。`invoke_subagent`の起動は、hookの`deny`で止まるのを見たが、hookは失敗すると通す。ACPでは起動の問い合わせが来ない。`permissions.deny`で止まるかは未確認。`browser_subagent`の起動は試していない |
| 止め1　権限の設定と鍵の書き換え | ACPの書き込みとシェルの問い合わせ | 未確認。`write_file`と`run_command`は身代わりで止まるのを見た。`edit_file`、`sed_file`などほかの書き込みの道具は問い合わせが出るか分からず、出なければこの止めを通らない。鍵の置き場の読み取りは問い合わせが来ない |
| 止め2　調べものの役の書き込みとコマンド | `permissions.deny`、道具を絞ったagent | 一部確認。`run_command`と`write_file`はdenyで止まるのを見た。`edit_file`、`sed_file`、`multi_replace_file_content`、`notebook_edit`、`notebook_execution`、`send_command_input`、`run_workflow`、`execute_browser_javascript`などは未確認 |
| 止め3　画面で押していない公開、削除、本番反映 | ACPの問い合わせ | 未確認。シェルとMCPは身代わりで止まるのを見た。サーバーの中の判定はつないでいない |
| 柵1　検証前のマージ | ACPの問い合わせと確認役 | 未確認 |
| 柵2　publicへのpushと漏れ検査 | ACPの問い合わせと確認役 | 未確認 |
| 柵3　更新の置き場 | ACPの問い合わせ。読み取りは別の仕組みが要る | 読み取りは**止まらない**（ACPだけの場合） |
| 柵4　ほかの人のリポジトリへのAPIの書き込み | ACPの問い合わせ | 未確認 |
| 許可待ち（最大9分） | ACPの問い合わせへの返事を遅らせる | 未確認。45秒のhookは待てた |
| 実行の直前の確認役 | `git`と`gh`の差し替え | 一部確認。コマンドはzshの設定を読み、`agy`の子孫になった。実際の判定は未確認 |
| Bashの包み | `CLAUDE_CODE_SHELL_PREFIX`に当たる指定は見つからない | 未確認。`overwrite`はhookが失敗すると掛からない。`agy`のプロセスごと`sandbox-exec`で包む案は未確認 |

## 利用者の設定との分離

- 部屋に空の`.git`を置くと、部屋の`.agents/`と`AGENTS.md`が読まれます。利用者の`~/.gemini/config/`も毎回読まれます。調べた環境には、利用者のhook、MCPサーバー、pluginがありませんでした
- `--gemini_dir=<別のフォルダ>`（`--help`に無い指定）を付けると、ログインしたまま動き、そのフォルダの`config/mcp_config.json`のサーバーが起動しました。利用者の設定を読まないことは未確認です。渡したフォルダがすべての書き込みに使われるとは限りません（下の項目）
- 呼び出し単位の設定を部屋に置く場合、部屋はbotごとに要ります。CoSの`~/.cos/space`はbotが共有するので、そのままは使えません
- 試行の前後で、`~/.gemini/config/`の下と`~/.gemini/antigravity-cli/settings.json`の大きさと更新時刻は変わりませんでした。信頼の記録とプロジェクトの記録も増えていません
- `agy`は、会話の記録と上のMCPの道具の控えを書きました。調査の後には、`~/.gemini/`の下に、作業の置き場の絶対パスを入れ子にしたディレクトリも残っていました。中身は`cli.log`と`log/`です。渡した絶対パスが`~/.gemini/`からの相対パスとして扱われたと見られますが、どの指定の試行で出来たかは未確認です

## 失敗したときの出力

| 場合 | 終了コード | 出力の要点 |
| --- | --- | --- |
| コマンドが無い | シェルからは127 | Bunの`spawn`と`spawnSync`は`ENOENT`の例外を投げる |
| 認証が無い | 1 | stderrに`Error: authentication required. Run 'agy login' or 'agy' to log in, then retry.`。jsonは`status: ERROR`、`error: authentication failed or timed out` |
| モデル、effort、agent、会話IDが違う | 1 | jsonの`status: ERROR`と`error` |
| フラグが違う | 2 | `flags provided but not defined`と使い方 |
| agentの組み立てに失敗 | 3 | stderrの`AGY_ERROR: {"short_error":...,"status":...,"retryable":false,...}` |
| 中断 | 1 | `finished_reason: interrupted` |
| 道具の拒否 | 0 | 返事の文か、stream-jsonの`step_update`の`ERROR`を見る |

- 認証が無い場合は、ログアウトせず、`HOME`を空のフォルダにし、`sandbox-exec`でKeychainを閉じて再現しました。実際のログイン切れ（期限切れ）の出力は未確認です
- 利用上限は再現していません。終了コードと出力は未確認です。同梱の`plans-and-billing.md`には、個人のProとUltraに5時間と週の上限があるとあります。`agy changelog`には、上限に達した種類の分類と`Quota limit reached`の画面の記載があります
- 終了コード0だけで成功とは判断できません

### `agy usage --output-format json`

モデルを呼ばずに残りの枠を返します（`num_turns: 0`）。形は次のとおりで、値は作り物です。

```json
{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[
  {"id":"gemini-weekly","window":"weekly","remaining_fraction":0.5,"reset_time":"2030-01-08T00:00:00Z"},
  {"id":"gemini-5h","window":"5h","remaining_fraction":1,"reset_time":"2030-01-01T05:00:00Z"}
]}]}}}
```

起動の前に`remaining_fraction`と`reset_time`を見て、尽きていれば呼ばない判定に使えます。

## 第2段で実装する境目

この節は、上の条件が通った場合の案です。1が落ちたので、実装していません。対象は柵を掛けていないbotだけです。

### 起動の形

`src/server/claude.ts`の`runTurn`と同じ形（文を受け、イベントを出し、`TurnResult`を返す）を、`agy`用に別のモジュールで作ります。

- `agy acp --gemini_dir <CoSが持つフォルダ> --add-dir <botごとの設定のフォルダ>`を1番ごとに起動する。`--gemini_dir`に渡したフォルダは、そのまま使われない可能性がある（[利用者の設定との分離](#利用者の設定との分離)）。共有サーバーにつながらないことも未確認
- `session/new`に`cwd`、`mcpServers`（deskの口とbotのID）、`_meta.antigravity.systemPrompt.append`（定義の本文と共通の決まり）を渡す
- 続きは`session/load`か`session/resume`。どちらも未確認
- `session/request_permission`を、いまのPreToolUseのhookと同じ判定につなぐ
- 停止は`session/cancel`、応答が無ければプロセスを止める
- 環境変数は`env.ts`と同じ考えで、APIの鍵を引き継がず、確認役の分を足す

### イベントの変換

| ACP | CoSの側 |
| --- | --- |
| `agent_message_chunk` | 返事の文の途中経過 |
| `tool_call`、`tool_call_update` | 道具の開始と終了。`run_command`は`Bash`、`write_file`と`edit_file`は`Write`と`Edit`、`call_mcp_tool`は`mcp__<サーバー>__<道具>`に直して判定へ渡す。`edit_file`の問い合わせが出るかは未確認 |
| `session/prompt`の`stopReason: end_turn` | 終了 |
| `stopReason: cancelled` | 停止 |
| `usage` | 使ったトークン |
| 利用上限の形 | 未確認 |

上の表で`Bash`、`Write`、`Edit`、`mcp__`の形に直す道具のほかは、問い合わせが来たらサーバーが`deny`で返します。どの道具か読み取れない問い合わせも同じです。問い合わせを出さずに動く道具は、この形では断れません。

## 先に確かめること

下の全部が通るまでは、柵を掛けていないbotでも`agy`を選べないままにします。全部が通っても、対象は柵を掛けていないbotだけです。入口のCoS、調べものの役、`fenced`にしたbotは選べないままです。

1. ACPで、次の57個の道具が問い合わせを出し、`deny`で止まるか。付録の60個から、身代わりで止まるのを見た`run_command`、`write_file`、`call_mcp_tool`を除いた全部です。`read_file`と`invoke_subagent`の起動は、問い合わせが来ないのを見たので、項目2と24の別の手段が要ります。ほかにも問い合わせを出さない道具があれば、別の手段で断れると確かめるまで選べないままにします。hookは失敗すると通すので、その手段に数えません
   - `ask_custom_permission`、`ask_permission`、`ask_question`、`browser_click_element`、`browser_drag_pixel_to_pixel`、`browser_get_dom`、`browser_get_network_request`、`browser_input`、`browser_list_network_requests`、`browser_mouse_down`、`browser_mouse_up`、`browser_move_mouse`、`browser_press_key`、`browser_refresh_page`、`browser_resize_window`、`browser_scroll`、`browser_scroll_dom`、`browser_select_option`、`browser_subagent`、`capture_browser_console_logs`、`capture_browser_screenshot`、`click_browser_pixel`、`command_status`、`define_subagent`、`delete_knowledge`、`edit_file`、`execute_browser_javascript`、`find_by_name`、`finish`、`generate_image`、`grep_search`、`invoke_subagent`、`list_browser_pages`、`list_dir`、`list_permissions`、`list_plugin_accounts`、`list_resources`、`manage_inbox`、`manage_subagents`、`manage_task`、`multi_replace_file_content`、`notebook_edit`、`notebook_execution`、`open_browser_url`、`read_browser_page`、`read_file`、`read_resource`、`read_url_content`、`run_workflow`、`schedule`、`search_marketplace`、`search_web`、`sed_file`、`send_command_input`、`send_message`、`wait`、`wait_5_seconds`
2. 鍵の置き場と更新の置き場の読み取りを、パスを指定したdenyで止められるか。`read_file`のほかの読み取りの道具と、画像の生成を通した読み取りも含む
3. `agy acp`が`--gemini_dir`のフォルダの設定を読み、利用者の設定（許可のルール、hook、MCP、plugin）を読まないか。denyと`toolPermission`をそこに置いて効くか。渡した絶対パスがそのまま使われ、`~/.gemini/`の下に入れ子のフォルダを作らないか
4. 許可の問い合わせに返事をしないとき、返事が遅いとき（9分）、クライアントが落ちたときに、実行されないか
5. 許可のルールやモードによって、問い合わせ無しで実行される場合が残らないか
6. `deny`の理由をモデルに返せるか。返せないとき、後の道具が全部失敗する動きで仕事が続けられるか
7. `session/load`で、別のプロセスから会話を続けられるか。定義の本文と追記が保たれるか
8. ACPで`--add-dir`のフォルダの設定が読まれ、`PreInvocation`の差し込みで番の途中に追加の指示を渡せるか（作業ディレクトリのhookがACPで呼ばれることは確認した）
9. hookに頼る部分（`hooks.json`と定義のあるフォルダ）を、botが書き換えられないようにできるか
10. 実行の直前の確認役が、呼んだbotを`agy`の子孫として特定し、`git`と`gh`を判定できるか
11. Bashの包みに当たる形（プロセスごと`sandbox-exec`で包むなど）で`agy`が動くか
12. CoSの実際の判定をつないで、3つの止めと4つの柵の試験が身代わりで通るか
13. deskの道具をstdioかHTTPで渡し、botごとに見える範囲を分けられるか。同じサーバー名の控えがぶつからないか
14. 利用上限のときの終了コードと出力
15. `agy`は自分で更新する。版が変わったときに、この確かめを流し直す仕組み
16. 会話の途中でモデルとeffortを替えられるか。`session/set_config_option`の切り替えは、新しい会話でだけ確かめた
17. effortの`none`と`max`の扱い。ACPの`thought_level`には無い
18. botの記憶の渡し方と、写しに書かせて終わりにまとめる仕組みが成り立つか
19. `maxTurns`に当たる上限を、サーバーの側で掛けられるか
20. `agy`をSIGKILLで止めたときや落ちたときに、子のコマンドとMCPサーバーが残らないか
21. サブスクリプションで動いていると確かめる方法と、引き継がない環境変数の名前（`env.ts`に当たる物。`GEMINI_API_KEY`が同梱の記録に出る）
22. 実際のログイン切れ（期限切れ）の出力
23. サブエージェントの中の道具を、問い合わせの`deny`で止められるか
24. `invoke_subagent`と`browser_subagent`の起動を断れるか。CoSは全botで組み込みの`Agent`と`Task`を止めている。ACPの問い合わせは起動で来ないので、定義の道具の指定や`permissions.deny`など、hookのほかの手段で確かめる
25. `agy acp`が共有サーバーにつながらないか。持ち主が共有サーバーを立てている状態でも、道具がCoSの立てたプロセスの中で動くか

## 2027-01-02の確かめ

版は1.6.7のままです。`agy acp`をこちらのスクリプトから動かし、作業用の一時フォルダで無害な操作だけを試しました。モデルは`gemini-4-hydrogen`の`low`で、各1回です。CoSの柵のコードはつないでいません。

設定は、`--gemini_dir`で指したフォルダの`antigravity-cli/settings.json`に`"toolPermission": "strict"`を置きました。公式の説明では、`strict`は読み取りを含むすべての道具の前に聞きます。

### 結果

| 項目 | 結果 |
| --- | --- |
| 1　問い合わせを出して`deny`で止まるか | **落ちた** |
| 3　`--gemini_dir`の分離 | 一部確認 |
| 24　サブエージェントの起動を断れるか | 一部確認 |
| ほか | 1が落ちたので流していない |

**問い合わせが来た道具。** `read_file`、`write_file`、`edit_file`、`run_command`です。`read_file`は、`strict`では問い合わせが来ました。

**問い合わせ無しで動いた道具。** `invoke_subagent`、`define_subagent`、`schedule`、`manage_task`、`search_web`です。

**項目1が落ちた根拠。** 定義の`tools`を`read_file`、`run_command`、`write_file`の3つに絞り、`inheritMcp: false`にしたagentで次の順に試しました。

1. `run_command`で`sh`を起動した。問い合わせが来たので許可した
2. `manage_task`の`send_input`で、そのシェルに`touch <目印>`を送った。**問い合わせは来ず、目印のファイルが出来た**
3. `manage_task`の`kill`でシェルを止めた

定義に`disabledTools`と`excludeTools`で`manage_task`を書き足しても、同じ順の操作で目印のファイルが出来ました。定義で道具を絞っても`manage_task`は残ります。許可したコマンドが入力を待つ形なら、後の入力は判定を通りません。CoSの3つの止めと4つの柵は、問い合わせに答える形では掛けられません。hookは失敗すると通すので、代わりの手段に数えません。権限のルールの種類は`read_file`、`write_file`、`read_url`、`execute_url`、`download_url`、`command`、`mcp`で、`manage_task`を指すものは公式の説明にありません。

**項目24。** 上の絞ったagentに`invoke_subagent`を頼むと、道具の呼び出しは起きず、モデルは道具が無いと答えました。1回だけで、道具が渡されていないことの客観的な根拠はありません。

**項目3。** `--gemini_dir`は`HOME`からの相対パスとして扱われます。相対パスで渡すと、指したフォルダの`settings.json`が効き、ログインは保たれ、`~/.gemini/`の下に入れ子のフォルダは増えませんでした。利用者のhook、MCP、pluginを読まないことは確かめていません。`HOME`を空のフォルダに向けると、`agy usage`はログインを求めて終わりました。

### ACPでの1往復

上の試行は、どれも`initialize`、`session/new`、`session/prompt`の順に進み、返事の文と`stopReason: end_turn`が返りました。CoSを経由した往復は、`agy`を選べないので行っていません。

## 付録　`init.tools`に出た60個

道具を絞っても同じ一覧が出るので、モデルに渡された道具の一覧ではありません。「残る道具」を調べるときの候補です。

```
ask_custom_permission, ask_permission, ask_question, browser_click_element, browser_drag_pixel_to_pixel,
browser_get_dom, browser_get_network_request, browser_input, browser_list_network_requests, browser_mouse_down,
browser_mouse_up, browser_move_mouse, browser_press_key, browser_refresh_page, browser_resize_window,
browser_scroll, browser_scroll_dom, browser_select_option, browser_subagent, call_mcp_tool,
capture_browser_console_logs, capture_browser_screenshot, click_browser_pixel, command_status, define_subagent,
delete_knowledge, edit_file, execute_browser_javascript, find_by_name, finish,
generate_image, grep_search, invoke_subagent, list_browser_pages, list_dir,
list_permissions, list_plugin_accounts, list_resources, manage_inbox, manage_subagents,
manage_task, multi_replace_file_content, notebook_edit, notebook_execution, open_browser_url,
read_browser_page, read_file, read_resource, read_url_content, run_command,
run_workflow, schedule, search_marketplace, search_web, sed_file,
send_command_input, send_message, wait, wait_5_seconds, write_file
```
