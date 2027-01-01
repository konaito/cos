# grokでCoSとbotを動かせるかの調査

2027-01-01に、grok 1.0.116（d45bc0d81417、Grok Build）で調べました。第2段で実行先にgrokを足すときの材料です。

## 結論

| 対象 | おすすめ | 条件 |
| --- | --- | --- |
| 入口のCoS | 条件つきで選べる | 下の条件を全部満たし、ログイン後の再調査が通ること |
| bot | 条件つきで選べる | 同じ。柵を掛けるbotと`implement`、`verify`の役は、条件を満たすまで選べないようにする |

条件は次の5つです。

1. 持ち主がgrokにログインしている。調査の時点では未ログインです
2. CoSの柵を掛けるhookを`failClosed`で付け、matcherを書かずに全部の道具に掛ける
3. 背後で動く道具（`monitor`、`scheduler_*`、`workflow`、`spawn_subagent`）を外す
4. 利用者の`~/.grok`と分けた`GROK_HOME`で動かし、botがそこを書き換えられないようにする。ログインの渡し方は未確認です
5. `git`と`gh`の「実行の直前の確認役」を、PATHの差し込み以外の方法で掛け直す

「選べる」にしないのは、実際のモデルで1回も動かしていないためです。

## 調べ方と、確かめた範囲

手元のgrokは未ログインでした。実際のモデルは呼ばず、利用枠も使っていません。

代わりに次の形で、実物のバイナリに道具を呼ばせました。

- `HOME`と`GROK_HOME`を作業用の空のフォルダにし、環境変数は`env -i`で必要な分だけを渡した
- 手元の`127.0.0.1`に、OpenAI互換の偽のモデルを立てた。偽のモデルは、指示されたとおりの道具の呼び出しを返す
- 偽のモデルは`config.toml`の`[model.<名前>]`で足した。`api_key`はダミーの文字列で、xAIの鍵は使っていない。この形は未ログインでも動く
- `sandbox-exec`で、外への通信、`open`の起動、利用者の`~/.grok`と`~/.claude`への書き込みを止めた。grokの`--sandbox`を調べるときと、シェルの親子関係を調べるときは、この包みを外した
- 調査の後、利用者の`~/.grok`の`config.toml`、`trusted_folders.toml`、`auth.json`の更新時刻が変わっていないことを確かめた

この文書の表の印は次の意味です。

| 印 | 意味 |
| --- | --- |
| 確認 | 上の形で、実物が動くところか止まるところを見た |
| 文書 | 同梱の文書（`~/.grok/docs/user-guide/`）の記述。実機では見ていない |
| 未確認 | どちらでも確かめていない |

確認の範囲は、`grok -p`と`grok agent stdio`です。ログイン後の経路は見ていません。同梱の文書は経路によって振る舞いが違うと書いています（hosted route、daemon route）。文書の既定モデルは`grok-4.5`で、実機の表示は`grok-4.6`でした。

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
| 定義の`tools` | `.claude/agents/*.md`をそのまま`--agent`に渡す | `Bash`、`Read`などの名前が読み替わる | 確認 |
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

無いagentの名前でも動くので、第2段ではファイルのパスで渡し、ファイルがあることを先に確かめます。

## 安全の仕組み

### CoSの仕組みごとの判定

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
| 実行の直前の確認役 | PATHの差し込み | 止まらない | grokのシェルがPATHを並べ直し、差し込んだフォルダが末尾になる |
| Bashの包み | hookの`updatedInput`でコマンドを書き換える | 書き換わるのは見た。`sandbox-exec`の包みは未確認 | `monitor`の`command`にも掛ける |
| 柵を掛けないbotの利用者の設定とhook | `~/.claude`を自動で読む | 読むのを見た | 柵を掛けるbotでは読ませない指定が要る |
| 組み込みの`Agent`を止める | `--disallowed-tools spawn_subagent`、`--no-subagents`、`--deny Agent` | 止まるのを見た | `workflow`と`scheduler_*`は別の道具 |

### 道具ごとに止められるか

`--always-approve`を付けた状態で、目印のファイルが出来ないことを確かめました。

| 対象 | `PreToolUse`のhook | `--deny` | 道具を外す |
| --- | --- | --- | --- |
| シェル（`run_terminal_command`） | 止まる | `Bash`全体は止まる。`Bash(echo *)`は抜け道がある | `--disallowed-tools`、`--tools`で止まる |
| `monitor`（シェルを動かす） | matcher無しは止まる。matcher `Bash`は**止まらない** | `Bash(echo *)`で止まった | `--disallowed-tools monitor`で一覧から消える |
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
- 同じ番の中でhookのファイルを消しても、その番は止まり続けた。次の番からは止まらない

CoSは始まりのたびにhookが読み込まれたことを確かめる必要があります。いまの「Bashの包み」が`SessionStart`の印で確かめるのと同じ形です。この確認は未確認です。

### 抜けた形

- `--deny 'Bash(echo *)'`は、`&&`の後ろと`sh -c`の中は止めた。`E=echo; $E hi > f`、`eval "ec""ho hi > f"`、base64を`sh`に渡す形は通った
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

- 別の`sandbox-exec`の中で起こすと、`sandbox initialization failed`で終了コード1になった。CoSが外側から包む形とは一緒に使えません
- `read-only`と`strict`は、macOSではコマンドの通信をOSの段で止めないと警告を出す
- `implement`の役はworktreeと作業の置き場の外へ書くので、そのままのprofileでは足りません。独自のprofileは未確認です

### 許可待ち

2つの形があります。

- hookの中で待つ。いまのCoSと同じ形。`timeout`を指定すると、指定の秒数まで待った
- ACPの`session/request_permission`。承認が要る呼び出しと、hookが`{"decision":"ask"}`を返した呼び出しで、クライアントに選択肢が届いた。`ask`は`yoloMode`でも届き、断るとコマンドは動かず、番は`cancelled`で終わった

ACPの承認だけでは柵になりません。読むだけと判定されたコマンドと、`mkdir`、`touch`は聞かずに動きます（`touch`は確認、ほかは文書）。文書では、答えない承認は600秒で断ります。

`timeout: 600`のhookに545秒待ってから`deny`を返させると、547秒後に呼び出しを止めました（1回、`-p`、確認）。いまの`PERMIT_WAIT_MS`の540秒は待てます。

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
- `config.toml`の`[compat.claude]`でも、指示は読まれなくなった
- `cam`のアカウントの置き場（`CLAUDE_CONFIG_DIR`）は見ないので、読まれるのは`~/.claude`の物です
- `~/.claude.json`のMCPサーバーを読むのは文書のみ

## 失敗時の終了コードと出力

| 状況 | 終了コード | 出力 | 印 |
| --- | --- | --- | --- |
| コマンドが無い | シェルは127、`Bun.spawn`は`ENOENT` | | 確認 |
| 未ログイン | 1 | `Not signed in.`。`json`は`{"type":"error"}`、`streaming-messages-json`は`result`の`error_during_execution` | 確認 |
| ログインが切れた | 未確認 | 文書では、更新できないと入り直しを求め、`-p`は`Not signed in`で止まる | 文書 |
| APIが401 | 1 | `Unauthorized (401) from <URL>`、`http_status: 401` | 偽のモデルで確認 |
| APIが403、500 | 1 | `API error (status ...)`。500は約15秒の再試行の後 | 偽のモデルで確認 |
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
| `agent` | `agentProfile`か起動の`--agent-profile`。ファイルのパスで渡す形は未確認 |
| `systemPrompt`の追記 | `session/new`の`_meta.rules` |
| `mcpServers.cos` | `session/new`の`mcpServers`。HTTPで、1体ごとの鍵を付ける |
| `permissionMode: bypassPermissions` | `_meta.yoloMode: true` |
| `disallowedTools: Agent, Task` | `spawn_subagent`、`workflow`、`scheduler_*`、`monitor`を外す |
| `hooks` | `GROK_HOME/hooks/`の`http`か`command`のhook。`failClosed`、matcher無し |
| `settingSources: ["project"]` | `GROK_CLAUDE_*_ENABLED=false`。`deny`は残る |
| `env` | `XAI_API_KEY`を落とす。PATHは当てにしない |
| `maxTurns` | 定義の`maxTurns`。ACPで渡す方法は未確認 |
| `model`、`effort` | `session/set_config_option` |
| `resume` | `session/load`か`resume`。未確認 |

`grok agent`の前に付ける`--deny`はACPでも効きました。`--disallowed-tools`がACPで効くかは未確認です。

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
- 道具の名前と入力が違います。hookの判定に渡す前に、`run_terminal_command`、`monitor`を`Bash`に、`read_file`の`target_file`を`file_path`に、`use_tool`の入れ子を`mcp__cos__*`に読み替えます
- 「実行の直前の確認役」は、hookの`updatedInput`でPATHを足す形が候補です。未確認です
- 版の固定か確認が要ります。`GROK_DISABLE_AUTOUPDATER=1`で自動の更新を止められます（文書）

## ログインの後に確かめること

利用枠を使うので、持ち主がログインした後に1回ずつ流します。

1. `grok models`の一覧と、各モデルのeffortの段
2. `grok -p "1と答えて" --output-format streaming-messages-json --max-turns 1`で、実モデルの出力の形
3. `agent stdio`で1往復し、`_x.ai/interject`と`session/load`
4. 分けた`GROK_HOME`に`GROK_AUTH_PATH`でログインを渡せるか
5. `web_search`と`web_fetch`が道具の一覧に出るか
6. `failClosed`のhookが、ログイン後の経路でも止めるか
7. 利用上限の出力。自分から当てにいかず、当たったときに記録する
