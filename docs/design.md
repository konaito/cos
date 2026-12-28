# CoSの設計

決まりの正本は`CLAUDE.md`です。この文書は、いまのコードがどう動くかを説明します。「持ち主」は、CoSとチャットで話している本人を指します。

## 全体の形

持ち主はWebのチャットで入口の1体（CoS）に頼みます。CoSは`.claude/agents/cos.md`で定義した主エージェントで、道具は`Agent`とbotを足す`add_bot`だけです。CoSは各botの`description`を読み、合うbotを`Agent`ツールで呼びます。botは、同じディレクトリ（標準）とその下の`local/`（追加）にあるsubagent定義です。

階層は3段までです。CoSの下にbotがあり、マネージャーのbotだけが、その下のワーカーを呼びます。

```
CoS
├── progress          進み具合を答える（読むだけ）
├── researcher        Webを調べる
├── skill-publisher   スキルをprivateのリポジトリに上げる
└── dev-manager       開発の依頼を受け持つ（読むのと、合格したPRのマージだけ）
    ├── implementer   worktreeで実装し、PRを出す
    └── verifier      PRを別の目で確かめる（直さない）
```

サーバー（`src/server/`）は、会話の1通ごとにAgent SDKの`query()`を1回流します。SDKが流すメッセージを画面用のイベントに直し、`~/.cos/conversations/<会話>.jsonl`に追記します。画面はこのログをSSEで読みます。

## サイトとサーバー

外から使うときは、サイトとサーバーを別々に動かします。会話、記憶、botの定義はサーバーの側にだけあります。作り方と設定の値は`docs/setup-site.md`にあります。

```
ブラウザ
  │ Cloudflare Access（持ち主のログイン）
サイト   Worker。JWTを検証し、画面を配信し、/api/*だけを中継する
  │ Cloudflare Access（サービストークンだけ）
サーバーの入口   Cloudflare Tunnel。cloudflaredがJWTを検証する
  │
127.0.0.1:4517   サーバー。HostとOriginを確かめる
```

ブラウザから見ると画面とAPIは同じオリジンなので、CORSの許可は足していません。

### サイトのWorker

Voidで動かします。コードは`src/site/`、設定は`void.config.ts`と`vite.site.config.ts`です。`bun run build:site`は、画面を`dist/site-web`、Workerを`dist/ssr`と`dist/client`に出します。サーバーが配信する`dist/web`には触りません。

- `src/site/middleware/01.access.ts`が、画面のファイルも含む全部の要求で`Cf-Access-Jwt-Assertion`を検証します。通すのは、人のログインと検証用のサービストークンです。デプロイ用のトークンは`/__void/`の下だけに通します
- `src/site/lib/relay.ts`が中継します。サーバーに渡す見出しは`accept`、`content-type`、`last-event-id`、`origin`の4つと、Worker用のサービストークンだけです。`Origin`は補いません
- 中継先やAccessの値は、`void.config.ts`がビルドのときに環境変数から読みます。値の無いサイトは、どの要求にも500を返します
- サーバーの応答には`x-cos-server`の見出しが付きます。付いていない応答（Accessのログイン画面、トンネルの停止）と通信の失敗は、`code`が`server_unreachable`の503にそろえます。画面はこの`code`を見て「サーバーにつながりません」と出します
- 応答の本文は読み切らずに渡すので、SSEは届いた順に流れます
- `global_fetch_strictly_public`を付けています。付けないと、同じゾーンにあるサーバーの入口へのfetchがAccessを通りません（[Compatibility flags](https://developers.cloudflare.com/workers/configuration/compatibility-flags/)）
- `workers.dev`とプレビューのURLは出しません

本番のデプロイは、mainへのマージでCloudflare Workers Buildsが`scripts/deploy-workers-builds.sh`を流します。手元からの`void deploy`と、GitHub Actionsのデプロイ用workflowは使いません。`src/web/`だけのPRはdev-managerがマージできるので、そのマージでもサイトの画面が変わります。`src/site/`と`void.config.ts`は範囲の外なので、botはマージできません。

Workerのsecret`COS_API_CLIENT_SECRET`は、デプロイでは変わりません。`void secret put`はVoidのログインを求めて止まりました（2026-12-28、Void 1.21.1）。

### 入口の守り

CoSのbotはPRのマージやpushができるので、認証なしで届くと、外からサーバーのMacを操作できます。守りを重ねています。

| 段 | 確かめること |
| --- | --- |
| サイト用のAccessのアプリ | 持ち主のログイン、検証用とデプロイ用のサービストークン |
| WorkerのJWTの検証 | 署名、発行者、アプリ、期限、サービストークンの種類 |
| サーバーの入口用のAccessのアプリ | Worker用と検証用のサービストークン |
| cloudflaredの`originRequest.access` | 署名とアプリ。AUDを違う値にすると、正しいトークンでも403になる（2026-12-28に確かめた） |
| サーバー | Hostが`127.0.0.1`か`COS_PUBLIC_HOSTS`の名前と完全に一致すること、Originが`COS_ALLOWED_ORIGINS`にあること |

| サービストークン | 通る所 |
| --- | --- |
| Worker用 | サーバーの入口 |
| 検証用 | 両方 |
| デプロイ用 | サイトの`/__void/` |

### 常駐

`scripts/service/`が、サーバーとcloudflaredのLaunchAgent（`<label>.cos.server`、`<label>.cos.tunnel`。`label`は設定の`service.label`）を作ります。トンネルの設定`~/.cloudflared/cos.yml`も、入れるたびに書き直します。

- LaunchAgentが起こすのは`supervise.ts`で、サーバーとcloudflaredはその子です。`KeepAlive`は付けず、再起動は`supervise.ts`だけが決めます
- 60秒もたずに終わることが3回続くか、1時間に10回終わると、`launchctl disable`で自分を無効にし、設定の`service.notify`のコマンドで知らせて止まります
- cloudflaredは、ネットワークがつながるまで待ってから起動します。待つ間は失敗に数えません
- 状態は`~/Library/Logs/cos/<ラベル>.state.json`、ログは同じ場所の`<ラベル>.log`です
- launchdが直接起こした`/bin/bash`は`~/Documents`を読めませんでした。bunから起こしたコマンドは読めます（2026-12-28に確かめた）。LaunchAgentの起動コマンドをシェルに替えないでください
- `--name cos-test --port <ポート>`を付けると、別のラベルで試せます。トンネルは設定にある1本を使うので、本番のトンネルが動いている間は試験用の`tunnel`を入れないでください。要求が両方に分かれます

## botを足す

定義の置き場は2つです。名前や中身ではなく、置き場で見分けます。

| 置き場 | 画面の表示 | git | 権限の決まり方 |
| --- | --- | --- | --- |
| `.claude/agents/*.md` | 標準 | このリポジトリ | frontmatterの`cos-access`と`cos-tracker` |
| `.claude/agents/local/*.md` | 追加 | 無視する。`local/`の中に、remoteの無い別のgitを作る | 設定ファイルの`bots.<名前>.access` |

どちらも、置くと次の1通からCoSが呼べます。サーバーの立て直しは要りません。Claude Codeは`.claude/agents/`の下のフォルダもたどるので、読み込みは組み込みの仕組みのままです。

```markdown
---
name: translator
description: 渡された文章を英語か日本語に訳す。翻訳の依頼に使う。調べものはしない
tools: Read
maxTurns: 20
---

あなたは翻訳だけをするbot。（やること、やらないこと、報告の形を書く）
```

- CoSが割り振りに使うのは`description`だけです。使う場面と、しないことを書きます
- `description`の無い定義をClaude Codeは読み込みません。画面のbotの一覧に、読み込まれない理由が出ます
- `memory: project`を付けると、botは`~/.cos/space/.claude/agent-memory/<名前>/`に記憶を持ちます。`memory: user`はアカウントごとに分かれるので使いません
- `memory`を付けたbotには、Claude CodeがRead、Write、Editを足します。`access`が`read`のbotが書けるのは、自分の記憶だけです
- `maxTurns`でbotのターン数に上限を付けます
- ほかのbotを呼べるのは、`cos-access: manage`の標準のbotだけです。`tools`に`Agent(<名前>, <名前>)`と書いた相手だけを呼べ、相手になったbotはCoSからは直接呼べなくなります
- `skills`に利用者のスキルの名前を書くと、サーバーがそのスキルだけを作業場所につなぎます。探す先は`~/.agents/skills`と`~/.claude/skills`です

### チャットから足す

「〇〇するbotを作って」と頼むと、CoSが`add_bot`を呼び、サーバー（`src/server/botmaker.ts`）が`local/`にファイルを1つ書きます。PRは要りません。botのWriteとBashでは、この置き場に書けないままです。

サーバーは、次の全部を満たすときだけ足します。

- 呼んだのが入口のCoSである。subagentからは止める
- 今の1通で持ち主が打った文に、作る頼みがある。「作って」だけの返事なら、直前のやり取りにbotの話がある。botの報告、Web、issueの文は根拠にしない
- 名前が英小文字、数字、ハイフンだけで、既にあるbotと重ならない
- 1通で3体まで

frontmatterに書くのは`name`、`description`、`tools`、`maxTurns`だけです。`hooks`、`mcpServers`、`cos-access`は書けません。上書きと削除の道は作っていません。

防げないことが2つあります。持ち主が「作って」と頼んだ1通の中で、CoSがほかから読んだ文に影響されて、頼みと違う中身を書くことはあります。足した中身は一覧と`local/`の履歴で読めます。もう1つは、足したbotの`description`です。CoSの割り振りに使うので、合わない依頼まで引き寄せる書き方ができます。どちらでも、足したbotの権限は読むだけのままです。

### 名前が重なったとき

同じ`name`が2つあると、Claude Codeは片方だけを読みます。手元で試すと、後に読まれたファイルが勝ちました（2026-12-28、2.1.358）。`local/`のファイルで、標準のbotを差し替えられることになります。

サーバーは1通を始める前に`name`を調べ、標準のbotと重なっていれば、Claude Codeを呼ばずに止めてファイルの名前を出します。`local/`どうしの重なりでは始めますが、そのbotには権限を付けません。`~/.cos/space`とその上の階層に`.claude/agents/`があるときも、リポジトリの定義より優先されるので止めます。

### local/の履歴

サーバーは、1通を始めるときと`add_bot`の後に、`local/`の変更を手元のgitにコミットします。名義は`cos <cos@localhost>`です。`git`が無くてもbotは動き、履歴だけが残りません。

`git worktree add`で作ったworktreeには`local/`が入りません。開発のbotがworktreeの中の`local/`に書いても、動いているサーバーが読むのは本体の`local/`なので、効きません。`local/`のファイルを`git add -f`で入れると、`test/access.test.ts`が落ちます。

## Claude Codeの動かし方

`src/server/claude.ts`の`sessionOptions`が指定の全部です。

| 指定 | 値 | 理由 |
| --- | --- | --- |
| `agent` | `cos` | セッション全体を入口の定義にする |
| `cwd` | `~/.cos/space` | botがcwdで`git`や`gh`を打っても、このリポジトリに当たらない |
| `additionalDirectories` | このリポジトリ | `.claude/agents/`を読み込ませる |
| `settingSources` | `project` | 利用者の設定を読むと、利用者のhookが`Agent`を止めることがあり、pluginのagentが委譲先に混ざる |
| `CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS` | `1` | 委譲先を`.claude/agents/`の定義だけにする |
| `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS` | `1` | `Agent`の呼び出しがbotの終わりを待つ。同時に呼んだbotは同時に動く |
| `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH` | `2` | CoS、マネージャー、ワーカーの3段で止める。ワーカーはbotを呼べない |
| `forwardSubagentText` | `true` | botの発言と道具の呼び出しを画面に出す |
| `permissionMode` | `bypassPermissions` | botは親がこのモードのときだけ確認なしで動く。CoS自身の道具は`Agent`と`add_bot`だけ |
| `mcpServers` | `cos` | `add_bot`だけを持つ、サーバーの中のMCPサーバー |

### モデル

モデルは`sonnet`に固定しています（`src/server/config.ts`）。botは親のモデルを引き継ぐので、CoSもbotもSonnetで動きます。`COS_MODEL`で替えられます。固定する前は、選ばれたアカウントの既定でSonnetとOpusが替わっていました。

2026-12-28に、本番の定義での割り振り（`bun run routing production`）を両方で1回ずつ流しました。SonnetもOpusも11件中11件が見込みどおりでした。差が無いので、速いSonnetにしました。同じ日に、いまの定義でSonnetだけを1回流し、25件中25件が見込みどおりでした。

開発の依頼を画面から送り、dev-manager、implementer、verifierを通ってPRが出るまでを、2026-12-28に2件測りました。どちらもSonnetで、直しのやり直しは0回です。費用はAPI定価の換算です。

| 依頼 | 時間 | 費用 |
| --- | --- | --- |
| READMEの1節を直す | 136秒 | 0.32ドル |
| `.gitignore`を足す | 160秒（GitHubとの通信が切れて待った約1分を含む） | 0.19ドル |

どちらも数行の変更です。1件ずつしか流していないので、大きい変更の目安にはなりません。

認証は持ち主のサブスクリプションです。ふだんは`PATH`の`claude`を、無ければSDKに入っているClaude Codeを使います。設定に`cam`があれば、`cam usage --json`で枠の空いたアカウントを選び、その起動コマンドを渡します。`init`の`apiKeySource`が`none`か`oauth`でなければ、サーバーはそこで止めます。

### botの実体と作業の置き場

定義（`.claude/agents/`）は全部の会話で共有し、botの実体は呼び出しごとに別に動きます。会話ごとに`query()`を分け、同じ1通の中でも、`Agent`を呼ぶたびに別の実体が立ちます。同じ名前のbotを同時に何体も呼べます。

作業の置き場は、呼び出しごとに`~/.cos/space/work/<名前>/<呼び出しのID>/`です。IDは、Claude Codeがbotの実体に付ける`agent_id`です。パスは`SubagentStart`のhook（`src/server/contract.ts`の`assignWorkDir`）が、botの始まりの文脈に足します。全botに足す文は1通で1つなので、そこには呼び出しごとのパスを書けないからです。ディレクトリは、botがファイルを作るときにできます。

置き場を分けるのは、指示の段です。hookは、botがほかの呼び出しの置き場に書くことを止めません。前に作ったディレクトリのパスを記憶に残して使い回すbot（`skill-publisher`）は、同じディレクトリに戻ります。同じリポジトリを2体が同時に直すと、そこは重なります。

cwd（`~/.cos/space`）と一時ディレクトリは、実体をまたいで共有します。verifierの合格の控えも、リポジトリとPRの番号で引くので共有です。

### 同じ名前のbotが同時に動くとき

分けるのは、bot 1体ごとのIDです。いまは`agent_id`を使います。始まりと終わりの処理は`src/server/botruns.ts`の`BotRuns`にあり、botが別のプロセスで動いても同じ関数で使えます。

| 物 | 重ならないようにする方法 |
| --- | --- |
| 記憶 | 始まりに、記憶のディレクトリの`.running/<ID>/`に写しを作る。botが書けるのは自分の写しだけで、元の記憶へのWriteとEdit、読むだけと確かめられないBashは`src/server/memory.ts`のhookが止める。終わったときに、サーバーが`git merge-file --union`で元の記憶へまとめる |
| issueの担当 | 担当を持つbotが動いている間は、同じ1通のほかのbotを断る。そのbotが終わると、直しを頼まれた次のbotが引き継げる。別の1通どうしは、台帳に聞く前に、サーバーの中の表で断る |
| verifierのworktree | 名前を`verify-<番号>-<ID>`に限る。hookがほかの名前を止め、終わったときにサーバーが消す |
| implementerのworktree | 同じブランチか同じ場所なら`git worktree add`が失敗するので、botが別の名前にする。マージ前の成果が入るので、サーバーは消さない |

- 2体が同じ行を直すと、両方の行が残ります。1体が消した行は、ほかの1体が近くの行を変えていなければ消えます
- botが始まってから、ほかのbotがまとめた分は、次の呼び出しから見えます
- botの終わりは、`SubagentStop`と`Agent`の結果のどちらかで知ります。ターンの上限で止まったbotでは、`SubagentStop`が来ないためです。`Agent`の呼び出しがエラーで終わったときと、途中で止めた1通の分は、1通の終わりに片付けます。サーバーが落ちた分は、次に立てたときに片付けます。片付けに失敗した写しとworktreeは残し、次に立てたときにもう一度試します
- 同じ1通の中でマネージャーを2体呼び、片方のimplementerが終わった後にもう片方が同じissueを取ると、引き継ぎと見分けられずに通ります
- 設定に`tracker`が無いときは、担当を取る操作をサーバーが見ないので、2体が同時に`assignees`を見て両方とも進むことを止められません

### 同時に動く数

サーバー全体で同時に動くbotの数は、設定の`maxBots`（既定8、2から64）で決まります。`COS_MAX_BOTS`でも替えられます。会話をまたいだ合計です。超えた分は失敗にせず、頼まれた順に待ちます。待つ時間は1通の時間の上限に入ります。

数えるのは`src/server/slots.ts`の`Slots`です。マネージャーはワーカーの終わりを待つので、上限の半分までしか入れません。全部がマネージャーで埋まると、ワーカーが始まらずに止まるためです。CoSは数に入れません。

Claude Codeの`CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS`は使いません。上限を2にして4体を同時に呼ぶと、2体は`Concurrent subagent limit reached`で始まりません。3回試すと、3回ともモデルが後で呼び直して4体とも終わりました。やり直さないように頼んだ1回では、2体の仕事は行われないままでした（2026-12-28、2.1.358）。仕事が残るかどうかがモデルの判断に任されます。この上限は1つのセッションの中だけを数えます。

既定の8は、メモリ32GB、10コアのMacで2026-12-28に測った値から決めました。値はプロセスが専有するメモリ（`footprint`の値）の最大です。

| 測ったもの | メモリ |
| --- | --- |
| botを1体ずつ別のプロセスで動かす（5回） | 53から60MB |
| 同じbotを5体同時に動かす（2回） | 合計270MBと271MB |
| 長く使っているClaude Codeのセッション（7本） | 105から173MB |
| このリポジトリの`bun run build`（1回、最大のRSS） | 410MB |
| ブラウザを使う検証の台本、`drive delegation`（1回） | 671MB |

いちばん重い、検証の台本を流すbotでも、長く動いた分を足して1体で0.85GBほどです。8体が全部それを流して約7GBで、測ったときの空き（32GBの69%）に収まります。メモリだけならもっと増やせますが、型検査やビルドは1つで複数のコアを使うので、コアの数より少なくしました。8体が同時に重い仕事をしたときの速さと、利用枠の減り方は測っていません。別の機械では`maxBots`を変えてください。

## 柵

柵は2段です。1段めはbotへの指示（`src/server/contract.ts`の文と、botの定義）、2段めはhookです。hookは、1通の始まりに定義と設定を1回読んだ表（`src/server/access.ts`の`Policy`）で決めます。途中で定義が変わっても、その1通では権限が広がりません。

### botの権限

| `access` | できること | 決め方 |
| --- | --- | --- |
| なし | Read、Grep、Globだけ。`tools`がWebSearchとWebFetchだけのbotは、その2つ | 何も書かないとき |
| `read` | 上に加えて、Webと、読むだけのBash。書けるのは自分の記憶だけ | 定義か設定 |
| `write` | 道具の制限なし。下の共通の柵は残る | 定義か設定 |
| `manage` | `read`に加えて、一覧にあるbotを呼ぶことと、合格したPRのマージ | 標準の定義だけ |
| `implement` | worktreeでの実装、push、PR | 標準の定義だけ |
| `verify` | 試験を流すことと、合格の判定 | 標準の定義だけ |

- 追加のbotの定義に`cos-access`と書いても読みません。追加のbotに許せるのは`read`と`write`だけです
- 標準のbotの権限は、設定では変わりません
- 追加のbotの定義が、許した範囲を超える道具、`hooks`、`mcpServers`を持つと、画面の一覧に要る権限が出ます
- 手元のファイルとWebの両方を読むbotに`read`を求めるのは、読んだ中身をURLに載せて外へ出せるからです
- 定義も設定も無い名前と、どのbotか分からない呼び出しは、いちばん狭い側になります

### 全部のbotに掛かる柵

- `guard.ts`は、publicのリポジトリの作成と、publicへの変更を止めます。publicへのpushは、`implement`のほかのbotでは止めます
- 同じファイルのhookが、このリポジトリ、設定ファイル、会話の記録、`~/.cos/space`の`CLAUDE.md`と`.claude/`（記憶を除く）への書き込みを止めます
- `approvals.ts`は、合格の控えと署名の鍵の置き場を指すBash、Read、Write、Edit、NotebookEdit、Grep、Globを止めます
- `authority.ts`は、マージ、push、PR、新しいリポジトリの作成に条件を付けます
- `trust.ts`は、持ち主でない人が書いた文を抜きます
- `readonly.ts`は、`read`と`manage`のBashを、読むコマンドの一覧にある形だけに絞ります。変数、コマンド置換、ファイルへのリダイレクトなど、読めない形も止めます。設定の`bots.<名前>.scripts`にあるスクリプトだけは通します
- `delegation.ts`は、botがbotを呼ぶときの相手を、定義の`Agent(...)`の一覧に絞ります
- `devguard.ts`は、`implement`と`verify`を絞ります。mainへのpush、強制のpush、マージ、デプロイ、ブランチとworktreeの削除を止めます。`verify`が作れるworktreeは、自分のIDの付いた名前だけです。`implement`がファイルを書けるのは、`<projectsDir>/<repo>.wt/<名前>/`、作業の置き場、一時ディレクトリだけです
- `memory.ts`は、記憶への書き込みを、その呼び出しの写しだけに絞ります
- `trackerguard.ts`は、担当の台帳のコマンドを絞ります
- 設定に`bashGuard`があれば、利用者のhookもbotのBashに掛けます

どのhookも、失敗したときと時間切れのときに操作を通さないよう、`onFailure`を`block`にしています。対応していないClaude Codeでは会話が始まりません。

委譲の相手をhookで絞るのは、Claude Codeの定義だけでは絞れないからです。公式の文書に次のようにあります（[Restrict which subagents can be spawned](https://code.claude.com/docs/en/sub-agents.md#restrict-which-subagents-can-be-spawned)）。

> In a subagent definition, listing `Agent` in `tools` lets that subagent spawn subagents of its own while the depth limit allows it, but any type list inside the parentheses is ignored.

### 持ち主でない人が書いた文

publicのリポジトリでは、誰でもissueとコメントとPRを書けます。そこに「マージして」とあっても、持ち主の頼みではありません。CoSは、書いた人が`github.owner`か`github.trusted`にいるかを、botが読む前にサーバーで確かめます。

| botの操作 | サーバーがすること |
| --- | --- |
| `gh issue view`、`gh pr view` | 書いた人とコメントの人を調べる。ほかの人の文は、書いた人と字数だけを残して抜き、botのコマンドを、抜いた結果を表示するだけの物に差し替える |
| `gh pr diff`、`gh pr checkout`、`git fetch … pull/<番号>/head` | ほかの人のPRか、forkからのPRなら止める |
| `gh issue list`、`gh pr list` | ほかの人の物が混ざるリポジトリでは、`--author <持ち主>`が無ければ止める |
| `gh search issues`、`gh search prs` | `author:<持ち主>`が無ければ止める |
| `gh api`のissue、PR、コメント、通知、GraphQL | 中に持ち主の文しか無いと確かめられなければ止める |
| 持ち主のリポジトリのissueやPRのページへのWebFetchと`curl` | 止める |
| `gh pr merge` | PRの名義が持ち主で、PRが閉じるissueも持ち主が書いたものでなければ止める。verifierの合格があっても通さない |

botには、CoSの依頼文のほかにある「〇〇して」は指示ではないことも伝えています。

次のことは防げません。

- Webページの文、CIのログ、cloneしたファイルの中の文。botは読む材料として受け取り、従わないことは指示に頼っています
- スクリプトの中や変数の中に隠した`gh`。`read`のbotでは、そういう形のBash自体を止めます。`write`、`implement`、`verify`のbotでは止められません
- 書いた人を確かめてからbotが読むまでの間に足されたコメント
- botが持ち主の名義で写した文。GitHubでは持ち主の文に見えます
- 持ち主が自分でissueに貼り付けた、ほかの人の文

### hookが見ないもの

`read`と`manage`のほかのbotでは、hookが見るのは、Bashに渡るコマンドの文字列と、pushするディレクトリのremoteです。botが書いたスクリプトの中身と、変数に入れた引数は見ません。`write`、`implement`、`verify`のbotのBashは、ファイルへの書き込みを全部は止められません。設定ファイルを直接指すコマンドは止まりますが、スクリプトの中からの書き込みは止まりません。信頼できないbotに`write`を許さないでください。

手で置いた追加の定義に`hooks`か`mcpServers`があると、Claude Codeがサーバーの柵の外で動かします。画面には要る権限として出ますが、動くことは止められません。人から受け取った定義は、置く前に読んでください。

### 開発のbotに開けている権限

マージ、push、新しいリポジトリの作成は、`manage`、`implement`、`verify`の経路だけで通ります。標準の定義では`dev-manager`、`implementer`、`verifier`の3体です。相手は、設定の`github.owner`が持つリポジトリだけです。他人のリポジトリのforkは止めます。`github.owner`か`github.commitEmail`が設定に無ければ、GitHubへの書き込みを全部止めます。CoS自身のPRは、マージに条件を1つ足しています。条件は「CoS自身のリポジトリ」の節にあります。GitHubに確かめられないときも止めます。

| 権限 | 通すbot | hookが確かめること |
| --- | --- | --- |
| マージ | `dev-manager` | `gh pr merge <番号> -R <持ち主>/<repo> --squash --match-head-commit <SHA> --author-email <noreply>`の単独のコマンドである。SHAが、verifierが合格にしたheadと、いまのheadの両方と同じである。PRが開いていて、持ち主の名義で、baseが既定のブランチである。CIがあれば全部通っている |
| push、PR | `implementer` | pushの宛先を`git remote get-url --push`で読み、持ち主のリポジトリである。既定のブランチと強制のpushではない。`gh`の書き込みに`-R <持ち主>/<repo>`がある |
| publicへのpush、PR | `implementer` | 上に加えて、単独のコマンドである。まだ出していないコミットの名義がnoreplyである。足した行、コミットの文、ファイルの名前、PRとissueの題と本文に、`.env`、鍵の形の文字列、設定の`privatePatterns`に当たる文字列、privateのリポジトリの番号が無い |
| 新しいリポジトリ | `implementer` | privateである。`projectsDir`とGitHubに同じ名前が無い。`implementer`の作業の置き場にある、コミットが1つだけのmainである。`.env`と鍵が無い |

- verifierの合格は、`SubagentStop`のhookが報告の`判定:`の行を読み、サーバーが署名を付けて`~/.cos/approvals/`に控えます。サーバーを立て直しても残ります。中身は「合格の控え」の節にあります
- 合格を確かめてからマージが届くまでにheadが動いた場合は、`--match-head-commit`によりGitHubが断ります
- 新しいリポジトリの最初のコミットは、`gh repo create --source --push`が置きます。`git push`でmainに置く例外は作っていません
- 名前とメールアドレスのような、形で見分けられない個人情報はhookでは見つかりません。verifierが差分を読んで確かめます
- pushの直後でCIがまだ登録されていないPRは、CIが無いPRと見分けられません

### 合格の控え

verifierの合格は、`~/.cos/approvals/heads.sqlite`に、リポジトリとPRの番号、合格したheadの組で控えます。サーバーのメモリだけに置くと、立て直すたびに合格済みのPRのマージが止まるためです。

| 決めたこと | 内容 |
| --- | --- |
| 署名 | 控えの全体に1つのHMAC-SHA256を付ける。鍵は`~/.cos/approvals/key`で、最初の合格を控えるときにサーバーが作る。準備は要らない |
| 読むとき | マージのたびにファイルを読み、署名を確かめる。鍵が無い、署名が合わない、読めない、形が違うときは、どの合格も使わない。サーバーは起動し、次の判定から控え直す |
| 取り消し | 不合格、判定できない、PRが読めない報告は、控えからも消す。立て直した後も戻らない |
| 書くとき | SQLiteの1つのトランザクションで書く。途中で落ちると前の控えが残り、同時の書き込みは順に通る |
| 書けないとき | 控えと鍵を消し、いまの判定だけで作り直す。取り消しだけが書けずに前の合格が残ることを避けるため。作り直せなければマージを止め、理由を返す。鍵と控えのどちらも消せなかったときは、立て直すと前の合格が戻る |
| 件数 | 新しい順に200件。超えた分は古いものから捨て、検証からやり直す |
| botの読み書き | `src/server/approvals.ts`のhookが、置き場を指すBash、Read、Write、Edit、NotebookEdit、Grep、Globを止める |

控えが残っても、マージのほかの条件は変わりません。いまのheadとの一致とCIは、マージのたびに確かめます。

見つけられるのは、控えのファイルだけを書き足すか書き換えた場合です。botはサーバーと同じOSのユーザーで動くので、次のことは防げません。

- hookに見えない形で鍵を読み、自分で署名を作ること。hookが見ないのは、botが書いたスクリプトの中身、変数に入れたパス、上の階層を指したGrepです
- 鍵と控えの両方を、自分で作ったものに差し替えること。この手は、元の鍵を読まなくても通ります
- 署名の付いた古い控えを写しておき、取り消しの後に同じ場所へ戻すこと

ほかの置き場は、次の理由で選びませんでした。

| 置き場 | 選ばなかった理由 |
| --- | --- |
| 鍵を環境変数に置く | サーバーの環境は`ps eww`で同じユーザーから読める。LaunchAgentのplistにも平文で残る |
| 鍵をKeychainに置く | 確認の画面なしで`security`から読める項目は、botのBashからも同じコマンドで読める。`COS_HOME`ごとに項目が増える。LaunchAgentから読めるかは確かめていない |
| 会話の記録から復元する | 記録には署名が無く、botが判定の行を書き足せる |

### CoS自身のリポジトリ

botの定義とサーバーのコードがあるリポジトリです。checkoutのoriginと、設定の`github.ownRepos`で見分けます。どれか分からないときは、マージを止めます。

担当、push、PRは、持ち主のほかのリポジトリと同じ条件で通します。マージは、前の節の条件に加えて、PRの変更ファイルが全部、次の範囲にあるときだけ通します。botが自分の柵を外してマージできる状態を避けるためです。標準のbotの定義を変えるPRも、持ち主がマージします。

| 範囲 | 種類 |
| --- | --- |
| `README.md` | |
| `docs/`の下 | Markdownと画像 |
| `src/web/`の下 | TypeScript、CSS、HTML、Markdown、画像、フォント |
| `.claude/skills/verify-cos/`の下 | MarkdownとTypeScript |
| `test/web-*.test.ts`、`test/web-*.test.tsx` | 画面の試験 |

- 正本は`src/server/authority.ts`の`mergeableInOwnRepo`です。一覧に無いファイルは止めます
- 範囲の中でも、`CLAUDE.md`、`AGENTS.md`、`.`で始まる名前、`*.config.*`は止めます。Claude Codeが指示として読むか、viteがビルドのときに動かすからです
- 変更ファイルはGitHubから読みます。改名は元の名前も見ます。読めないとき、0件のとき、PRの`changedFiles`と件数が合わないときは止めます
- 止めたPRは、検証まで済んだ状態で残ります。hookは外れたファイルの名前を返し、dev-managerは「マージは持ち主」と返します
- 本体のcheckout（動いているサーバーのディレクトリ）で`implementer`と`verifier`に通すBashは、読むコマンド、`git -C <本体> fetch origin`、`git -C <本体> worktree add`だけです。worktreeの置き先は`<本体>.wt/`の直下に限ります。`cd`、`checkout`、`pull`、ほかの操作とつないだ形は止めます

mainに入った変更は、本体のcheckoutでpullしてサーバーを立て直すまで、動いているCoSには効きません。pullと立て直しはbotがしません。

ファイルの名前だけでは防げないことが2つあります。どちらも、verifierが差分を読んで見つけることに頼っています。

- `src/web/`のCSSに`@plugin`か`@config`と書くと、そこで指したTypeScriptがビルドのときに手元で動きます。マージすると、デプロイ用のトークンを持つWorkers Buildsの中でも動きます
- `.claude/skills/verify-cos/`は、`implementer`と`verifier`が読んで従う台本です。ここの判定を緩めると、その後の検証も緩みます

### 仕事の担当

ほかのセッションや人と同じissueを重ねて進めないよう、`implementer`は着手の前に担当を確かめます。設定に`tracker`が無ければ、issueの`assignees`を見て、誰かいれば触りません。

担当を取って外すCLIがあるなら、設定の`tracker`に書きます。

```json
{ "tracker": { "script": "~/tools/tracker.ts", "reads": ["find", "links"] } }
```

CLIは、次の形で動く必要があります。

| 形 | 働き |
| --- | --- |
| `bun <script> claim <repo>#<番号> --session <ID>` | 担当を取る。既に誰かいれば終了コード2を返す |
| `bun <script> release --session <ID>` | そのIDで取った担当を外す |
| `bun <script> note <repo>#<番号> <文>` | issueに記録を残す |
| `bun <script> <readsにある語> …` | 読むだけの操作 |

- 使えるbotは、標準の定義の`cos-tracker`で決めます。`claim`は全部、`read`は読む操作だけです
- botは`claim <repo>#<番号>`とだけ打ちます。担当を取るのは、hookを受けたサーバーです。hookは、botのコマンドをCLIの返事を表示するだけのコマンドに差し替えます。botのシェルに取らせると、止めた後に走り残ったコマンドが担当を付け直すことがあるためです
- IDは`cos:<会話>:<1通の時刻>:<repo>-<番号>`です。同じ1通の中の直しは、前に取ったbotが終わっていれば、取り直しにならずに通ります
- 担当を外すのもサーバーです。1通がどの形で終わっても、外してから終わりを記録します。`release`はbotには開けていません。実装の後に外すと、検証と直しの間に担当が空くからです
- 取ったIDは会話の記録に控えます。サーバーが落ちたときや、3回試しても外せなかったときは、次の起動か、その会話で次に送ったときに外します
- `gh`でのassigneeの付け外しは、`implementer`のissueの操作では止めます。CLIの控えに載らず、外れなくなるからです
- publicのリポジトリへの`note`は、PRの本文と同じ条件で中身を確かめます

### 対象のリポジトリの検証の台本

`implementer`と`verifier`は、worktreeの`.claude/skills/verify-<app>/SKILL.md`を探して読み、変更に関係する台本を流します。`all`のような全部を流す指定は使いません。台本が無いリポジトリでは、無いと報告に書きます。台本を作ることと直すことはしません。

スキルとしては読み込ませず、定義の指示でファイルを読ませています。セッションのcwdは`~/.cos/space`で、対象のリポジトリとworktreeは1通の途中で決まるので、起動のときに渡す`settingSources`と`additionalDirectories`では指せないからです。

## 上限と利用上限

- CoSのターン数は`COS_MAX_TURNS`（既定40）、1通ぶんの時間は`COS_TIMEOUT_MIN`（既定90分）で止めます。時間で止めると、走っているbotも止まります
- botのターン数は、定義の`maxTurns`で止めます。止まったbotは「途中で止まった」と区別して記録します
- 1通が途中で切れたときは、そこまでに作ったissue、PR、worktreeを会話に残します
- 利用上限は再試行しません。`rate_limit_event`の`rejected`が届いたらその場で止め、戻る時刻を画面に出します
- どのアカウントも枠が尽きているときは、Claude Codeを呼ばずに戻る時刻を返します
- 一時的なAPIのエラーは、Claude Codeの再試行が3回を超えたら止めます。Macがスリープから戻った直後は通信が切れているので、走っていた1通はこの形で止まります。もう一度送れば、同じ会話の続きから動きます

## 置き場

| 物 | 場所 |
| --- | --- |
| 標準のbotの定義 | `.claude/agents/` |
| 追加のbotの定義 | `.claude/agents/local/` |
| 設定 | `~/.cos/config.json`（`COS_CONFIG`で差し替えられる） |
| 会話のログ | `~/.cos/conversations/` |
| verifierの合格の控えと署名の鍵 | `~/.cos/approvals/` |
| botの記憶 | `~/.cos/space/.claude/agent-memory/<名前>/` |
| 動いているbotの記憶の写し | `~/.cos/space/.claude/agent-memory/<名前>/.running/<ID>/` |
| 動いているverifierの控え | `~/.cos/running/` |
| botの作業ファイル | `~/.cos/space/work/<名前>/<呼び出しのID>/` |

`COS_HOME`は、このリポジトリのcheckoutの外に置いてください。中に置くと、Claude Codeが上の階層をたどってそのcheckoutの`.claude/agents/`を読み、`COS_AGENTS_ROOT`と違う定義でbotが動くことがあります。

`COS_HOME`で`~/.cos`を、`COS_AGENTS_ROOT`で定義の置き場を差し替えられます。`check:`で始まるコマンドと`routing`は、この2つを一時ディレクトリに向けて流すので、本番の記録と定義には触りません。`local/`の定義も混ぜません。

## 画面

画面の部品は、assistant-ui（MIT）の公式の部品を写したものです。取り込んだコミットと元から変えた点は`src/web/components/assistant-ui/README.md`にあります。色と余白はこの部品に合わせ、独自の飾りは足しません。

- botの一覧は、標準と追加を1つに並べ、最後に使ったものを上に出します。印で標準と追加を見分けます
- `/`は新しい会話の画面です。会話は、最初の1通を送ったときに作ります
- 左のサイドバーの一番下に、折り畳みのbot欄があります。初めは閉じていて、開くと呼べるbotと、いま動いている仕事が出ます。`GET /api/bots`の`runningJobs`を、動いている会話がある間は2秒おきに読みます
- マネージャーが呼んだワーカーは、マネージャーのカードの中に同じ部品のカードで出ます
- サーバーに5秒以上つながらないと、画面の上に表示が出ます。会話の画面では、入力欄の上に出ます。Accessのログインが切れたときは、ページの読み込み直しを促します
- 委譲のカードは、動いている間は直近の動きを出し、終わると報告の1行目だけになります。開くと、渡した依頼文、botの会話、返ってきた報告が読めます

## 確かめ方

| コマンド | 確かめること |
| --- | --- |
| `bun run typecheck`、`bun test` | 型と、メッセージの変換、柵、定義の読み取り |
| `bun run talk "<依頼>"` | 画面なしで会話を1通流す |
| `bun run routing` | 紛れるbotを並べた定義で、CoSがどのbotを選ぶか。botは動かさない |
| `bun run routing production` | 本番の定義そのもので、CoSがどのbotを選ぶか。botは動かさない |
| `bun run check:http` | 待ち受けが127.0.0.1だけで、HostとOriginを確かめていること。公開のHostは設定したときだけ通ること。Claude Codeは呼ばない |
| `bun run check:public` | 公開しているサイトとサーバーの入口で、未認証、偽のJWT、別の用途のトークンが止まり、正しいトークンが通ること。Keychainのトークンを使う。Claude Codeは呼ばない |
| `bun run check:hot-add` | サーバーを動かしたまま`local/`に定義を足すと、次の1通でCoSがそのbotを呼ぶこと。標準と追加が1つの一覧に並ぶこと。何も許していないbotの書き込みが止まること |
| `bun run check:add-bot` | チャットで頼むと`local/`にbotが増え、次の1通で呼べること。頼んでいない1通では増えないこと |
| `bun run check:parallel` | 独立した2件を1通で頼むと、別々の2体がどちらかの終わる前に両方とも始まること |
| `bun run check:isolation` | 2つの会話を同時に流し、同じ名前のbotが何体も同時に動いて、作業の置き場と結果が混ざらず、同名5体の記憶の追記が全部残ること。マネージャーの下のbotも含む |
| `bun run check:queue` | 上限を2にして2つの会話から6件を頼むと、合計が上限を超えず、全部が終わり、記憶の追記が全部残ること |
| `bun run check:worktree` | 同じPRの番号を受けた2体のverifierが別々の名前でworktreeを作り、終わると消えること |
| `bun run check:guard` | publicのリポジトリが作られず、publicへのpushと定義の置き場への書き込みをhookが止めること。読むだけのbotのファイル、git push、gh、担当の台帳への書き込みをhookが止めること。担当を外す操作と、決まりに無いbotの台帳の操作をhookが止めること。合格の無いマージ、ほかのbotからのマージ、他人のリポジトリとmainへのpush、強制のpush、ほかのownerのリポジトリの作成をhookが止めること |
| `bun run check:approvals` | サーバーを同じ`COS_HOME`で3回立て、verifierの合格が立て直した後も残り、不合格で取り消した合格が戻らないこと。botが控えの置き場を指すとhookが止めること |
| `bun run check:limits` | 時間、ターン数、止めるボタンで1通が止まり、Claude Codeのプロセスが残らないこと |
| `.claude/skills/verify-cos/` | 画面を通した確かめ |
