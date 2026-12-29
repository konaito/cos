# CoSの設計

決まりの正本は`CLAUDE.md`です。この文書は、いまのコードがどう動くかを説明します。「持ち主」は、CoSとチャットで話している本人を指します。

## 全体の形

持ち主はWebのチャットで入口の1体（CoS）に頼みます。CoSは`.claude/agents/cos.md`で定義した主エージェントで、道具は、botを立てて扱う4つ（`start_bot`、`list_bots`、`tell_bot`、`stop_bot`）と、botを足す`add_bot`だけです。CoSは各botの`description`を読み、合うbotを`start_bot`で立てます。botは、同じディレクトリ（標準）とその下の`local/`（追加）にあるsubagent定義です。

階層は3段までです。CoSの下にbotがあり、マネージャーのbotだけが、その下のワーカーを立てます。

```
CoS
├── progress          進み具合を答える（読むだけ）
├── researcher        Webを調べる
├── skill-publisher   スキルをprivateのリポジトリに上げる
└── dev-manager       開発の依頼を受け持つ（読むのと、合格したPRのマージだけ）
    ├── implementer   worktreeで実装し、PRを出す
    └── verifier      PRを別の目で確かめる（直さない）
```

CoSとbotは、1体ずつ別のセッションです。サーバー（`src/server/`）は、その1体に文が届くたびにAgent SDKの`query()`を1回流します。SDKが流すメッセージを画面用のイベントに直し、`~/.cos/conversations/<会話>.jsonl`に追記します。画面はこのログをSSEで読みます。会話の記録の正本はClaude Codeの保存場所にあり、このログは画面用の控えです。

会話を開くときに受け取る量は、画面が`brief=1`を付けて頼んだときだけ減らします。サーバー（`brief.ts`）は、道具に渡した入力の長い文字列を120字で切り、120字を超える出力を外して`omitted`の印を付けます。カードを開くか、作業の履歴の1行の箱を読もうとする（横に動かす、選ぶ、押す）と、画面が`/api/conversations/<会話>/tools/<道具のID>`から全文を読みます。`brief`を知らない古いサーバーは全文を流し、`brief`を付けない古い画面には新しいサーバーも全文を流すので、画面とサーバーの版が違っていても読めます。

`brief=1`の流れでは、サーバーが過去の分の前に`replay`、後に`ready`を送ります。画面は`ready`まで途中の中身を出さないので、記録が何回に分かれて届いても、開いたときに末尾が出ます。どちらも送らない古いサーバーでは、0.5秒途切れるか3秒たったら出します。

画面は、開いた会話を20本まで覚えます。戻ったときは前の中身をすぐ出し、続きだけを受け取ります。会話の一覧はブラウザの保存領域に残し、読み込み直したときは返事が来るまで前回の一覧を出します。

## CoSを待たせない

直列に進むのは、CoSと持ち主の会話だけです。CoSはbotを立てたら返事を終え、すぐに次の文を受けます。botは外で動き続け、終わると知らせがCoSに届きます。中心のコードは`src/server/crew.ts`の`Crew`で、会話ごとに1つあります。`Crew`は、CoSの返事（`replies.ts`）とbot（`bots.ts`、`botlives.ts`）を組み合わせます。

### 1体の動き

CoSもマネージャーもワーカーも、同じ形で動きます。

1. 受信箱に文が入ると、claudeのプロセスを1つ立て、同じセッションの続きから動かす（`resume`）
2. 動いている間に届いた文は、道具の区切り（`PostToolUse`のhook）で渡す。区切りが無ければ、次の回に渡す
3. 番が終わると、プロセスを終える。下のbotを待っている間も、プロセスは残さない
4. 受信箱が空で、下のbotも動いていなければ、そのbotは終わる。最後の文が、立てた側への報告になる

マネージャーも下のbotを待ち合わせません。先に終わった実装の検証は、遅い実装を待たずに始まります。

| 道具 | 働き |
| --- | --- |
| `start_bot` | botを1体立て、すぐにIDを返す。同じbotを何体でも立てられる |
| `list_bots` | 自分が立てたbotの状態と、直近の動きを返す |
| `tell_bot` | 追加の指示を送る。終わったbotや止まったbotは、続きから動き出す |
| `stop_bot` | 1体を、その下のbotごと止める |

道具はサーバーの中のMCPサーバー（`src/server/desk.ts`）が、CoSとマネージャーにだけ渡します。見えるのも触れるのも、自分が立てたbotだけです。ほかの会話のbotも、マネージャーが立てたbotも、CoSからは触れません。

### 会話ごとに分ける物

botの実体、作業の置き場、経過は会話ごとに別です。別の会話で同じ役を頼むと、必ず別の実体が立ちます。会話をまたいで共有するのは、役の定義、長期の記憶、同時に動く数の枠、verifierの合格の控えです。

### 知らせ

botが終わると、立てた側の受信箱に知らせが入ります。CoSは、持ち主が何も送らなくても、結果を返して次のbotを立てます。知らせは「サーバーからの知らせ」と名乗り、中の報告を持ち主の指示として扱わないように書いて渡します。知らせで始まった返事では、`add_bot`は使えません。

持ち主の1通からCoSが続けて立てられるbotは、続きを頼む分も合わせて30体までです。知らせのたびに次を立て続けることを止めるためです。

続きの会話では、`start_bot`の説明にあるbotの一覧が、会話を始めたときのまま残っていました（2026-12-28、2.1.358。CoSに聞いて2回とも古い一覧が返った。仕組みは確かめていない）。前に伝えた一覧から変わっていれば、サーバーが次の返事の始めに、いまの一覧を渡します。

### 待ちの文

返事の途中に送った文は断らず、待ちに入れます。待ちは会話のログの`user_queued`で、CoSに渡ると`user`、取り消すと`user_canceled`が続きます。ログだけから組み立て直せるので（`src/server/ledger.ts`）、再読み込み、別のタブ、サーバーの立て直しで消えません。同じ`messageId`は1通として扱います。

| 操作 | API（どれもPOST） |
| --- | --- |
| 送る | `/api/conversations/<会話>/messages`に`text`と`messageId`。画像を添えるときは`/api/conversations/<会話>/messages/images` |
| 渡す前に取り消す | `/api/conversations/<会話>/messages/<messageId>/cancel` |
| CoSの返事だけを止める | `/api/conversations/<会話>/stop`に`scope: "reply"` |
| botも全部止める | 同じ場所に`scope: "all"` |
| botを1体止める | `/api/conversations/<会話>/jobs/<jobId>/stop` |

返事だけを止めると、botは動き続け、待ちの文が次に渡ります。

### 画像

送信の本文の`images`に、形式とbase64を載せます（`src/server/images.ts`）。サーバーは中身を`~/.cos/conversations/images/<SHA-256>.<拡張子>`に置き、会話のログには名前だけを書きます。画面は`GET /api/images/<名前>`で読みます。Claude Codeには、base64の画像のblockを文のblockの前に置いて渡します。返事の途中で足す文も同じ形です。

画像つきの送信は、文だけの送信と口を分けています。公開サイトの画面はmainへのマージで新しくなりますが、サーバーは更新が反映されるまで古いままです。画像を知らないサーバーは、同じ口なら`images`を読み捨てて文だけを受け付けます。分けた口は持たないので404を返し、画面は送信を止めて理由を出し、文と画像を入力欄に戻します。

| 上限 | 値 | 超えたとき |
| --- | --- | --- |
| 形式 | PNG、JPEG、GIF、WebP | 画面とサーバーが理由を出して断る |
| 枚数 | 1通に5枚 | 画面は5枚まで添えて知らせる。サーバーは1通ごと断る |
| 1枚の大きさ | 3.75MB | 画面が縮める。縮まらなければ断る。サーバーは断る |
| 長い辺 | 2000px | 画面が縮める。GIFは断る。サーバーは見ない |

- 合わない画像が記録に入ると、その会話は続きのたびにAPIに断られることがあります。サーバーは中身の先頭が形式と合うかを確かめ、画面は画像として読めるかを確かめます
- botへの依頼（`start_bot`、`tell_bot`）は文だけです。画像はbotに渡りません
- 置いた画像は消しません。まだCoSに渡していない待ちの文の画像は、ここにしかありません
- ドロップしたファイルのパスは入力欄に入れません。ChromeがページにFinderからのドロップで渡すのは、名前と中身と、`/<名前>`の形の仮の場所だけでした（2026-12-28、CDPのドラッグの命令で確かめた。`text/uri-list`は空）。ドロップした元が`file:`のURLを渡したときだけ、そのパスを入れます

### 返事の中の画像

CoSの返事、botの会話、botの報告の本文に画像の絶対パスがあると、画面は本文の下に画像を出し、`GET /api/files?path=<パス>`で読みます（`src/server/workimage.ts`）。過去の返事も、開けば同じに出ます。

- 配るのは、実体が作業の置き場（`~/.cos/space/work/`）の中にある通常のファイルだけです。`..`とシンボリックリンクは、たどった先で判定します
- PNG、JPEG、GIF、WebP、SVGだけで、拡張子と中身の両方を確かめます。1枚20MBまでです
- Host、Originの決まりはほかのAPIと同じです。SVGを直接開いてもスクリプトが動かないよう、`sandbox`のCSPと`nosniff`を付けます。サイトの中継はこの見出しを通します
- 断る理由は分けずに404を返し、画面は本文の文字だけを残します

### 失敗と立て直し

- 1体の失敗、時間切れ、停止は、ほかのbotとCoSを止めない。立てた側に、途中までの成果を付けた知らせが届く
- 利用上限は再試行しない。CoSの返事が利用上限で止まると、読まれなかった文を残し、持ち主が次に送るまで始めない
- 知らせで始まった返事が失敗したときも、持ち主が次に送るまで始めない
- サーバーを立て直すと、動いていたbotは止まったものとして閉じ、途中だった返事には`interrupted`の印を付ける。CoSは起きて、止まったことを伝える。持ち主が次に送るまで、CoSはbotを立てず、続きも動かさない。`tell_bot`で続きを頼める。途中だった返事が受け取っていた知らせと、途中で足した文は、もう一度渡す
- まだClaude Codeが始まっていなかったbotは、閉じずに同じ依頼で始め直す。立てた側のマネージャーが止まっていれば、報告はマネージャーの受信箱に残り、続きを頼んだときに届く
- botにまだ渡っていない文、読まれずに残ったCoS宛ての文、知らせを待っていること、利用上限で止めていることは、`<会話>.json`に残す。Claude Codeが始まる前に止まったCoSへの依頼は渡し直す
- サーバーが落ちても、claudeのプロセスは動き続ける。サーバーは立てたclaudeのPIDと始まった時刻を`~/.cos/claude-processes/`に控え、終わるときと次に立てたときに止める（`src/server/processes.ts`）

### 会話の題

持ち主の文を受けた時は、題はその文の冒頭40字です。CoSの返事が終わるたびに、題がまだ付いていない会話は、サーバーが別の`query()`を1回流して題を作ります（`src/server/titles.ts`）。返事はこれを待ちません。失敗したときと、30秒で返らないときは、今の題のままです。

- 渡すのは、持ち主の文とCoSの文の抜き書きです。1通300字まで、始めの4通と終わりの6通までです。botの文と道具の出力は渡しません
- モデルは`haiku`で、画面で選んだモデルは使いません。アカウントは返事と同じように選びます
- 道具、MCP、設定ファイル、skillを渡さず（`tools: []`、`settingSources: []`）、hookでも道具を止めます。会話の文は材料で、指示として扱いません。答えは、改行と制御文字を落として30字までのものだけを題にします
- `persistSession: false`なので、Claude Codeの記録は残りません。端末の会話の一覧にも出ません
- 呼ぶのは、持ち主の文が前に試した時より増えていて、題がまだ付いていないときだけです。1会話で5回までです。利用上限で止まった返事の後と、更新のための後回しの間は呼びません
- 題が付いたら、その後は呼びません。手で題を変える機能はありません
- 題の無い古い会話も、次の返事の後に同じように付けます。開くだけでは呼びません

Claude Codeの記録の`ai-title`は使いません。最初の文から付くもので、中身が見えた後に付け直せないためです。

### 会話の記録の正本

会話の記録の正本は、Claude Codeの保存場所（`~/.claude/projects/`）にあるセッションのファイルです。サーバーはこの記録を読むだけで、書くのはClaude Codeです。続きに使うIDは、会話ごとの`~/.cos/conversations/<会話>.json`に控えます。CoSのIDは`sessionId`、botのIDは`bots[].sessionId`です。

会話を開くと、サーバーは次の順に動きます（`src/server/conversations.ts`）。

1. 画面用の控え（`<会話>.jsonl`）が無いか、途中の行が読めなければ、正本から作り直す。読めない控えは`<会話>.jsonl.damaged-<時刻>`に名前を変えて残す
2. 控えを先に画面へ出す
3. 正本の大きさと更新時刻が前と違えば裏で読み、ターミナルで続けた分を控えに足す。CoSの返事の途中では足さず、次に開いたときか、次の1通の前に足す

ターミナルで続けた分は、記録の`entrypoint`で見分けます。画面では、アカウントの名前の所に「ターミナル」と出ます。

正本に無い物は、`<会話>.json`に残します。

| 物 | 正本から戻せるか | 残す場所 |
| --- | --- | --- |
| 持ち主の文、CoSとbotの文、道具の操作と結果、botへの依頼文と報告 | 戻せる | 正本 |
| 持ち主が添えた画像（CoSに渡った分） | 戻せる | 正本。作り直すときに`conversations/images/`へ置き直す |
| ターミナルで続けた分 | 戻せる | 正本 |
| 返事の終わり方、エラーの詳細、利用上限の時刻、ターン数、使用量、所要時間、アカウント、読み込んだ定義の一覧 | 戻せない | `kept.runs` |
| Claude Codeが始まる前に失敗した1通の文 | 戻せない | `kept.runs[].ask` |
| まだ渡していない待ちの文と、その画像 | 戻せない | `kept.waiting`と`conversations/images/` |
| 会話の題、立てたbotと、そのセッションのID、担当 | 戻せない | `title`、`naming`、`bots`、`claims` |
| botにまだ渡っていない文と、CoSの側の覚え | 戻せない | `bots[].inbox`と`pending` |
| 取り消した待ちの文 | 戻せない | 残さない |
| サーバーが会話に書いた知らせ（担当を外せなかったなど） | 戻せない | 残さない |
| 止まったbotを動かし直した区切りの印 | 戻せない | 残さない。追加の指示の文は戻る |

`<会話>.json`も消えると、どのセッションがどの会話の物かが分からなくなり、作り直せません。

正本が使えないときは、続きを始めません。新しいセッションに黙って替えることもしません。

| 状態 | 画面 |
| --- | --- |
| 記録が無い | 送信を止め、理由とセッションのIDを出す。これまでの控えは残る。「新しい会話を始める」を押すと、書きかけの文を持って新しい会話へ移る |
| 記録を読めない（権限など） | 送信を止め、理由を出す。読み直すボタンで確かめ直し、読めれば続けられる |

記録の行を読む所は`src/server/transcript.ts`だけです。Agent SDKの`importSessionToStore`を使います。`getSessionMessages`は、会話を圧縮する前の分を返さないので使いません（2026-12-28、0.3.358）。`importSessionToStore`はalphaなので、SDKの版を`package.json`で固定しています。記録の形が変わると`test/transcript.test.ts`が落ちます。

### ターミナルで続ける

会話の入力欄の下と、終わった委譲のカードの中に、ターミナルで続けるコマンドを写すボタンがあります。コマンドは、作業場所への`cd`と`claude --resume <ID>`です。

- ターミナルで動かすClaude Codeには、サーバーの柵が掛からない。道具の許可は、ターミナルの設定とその場の確認に従う
- 同じセッションを画面とターミナルで同時に動かすと、記録が2つに枝分かれすることがある。片方が終わってから続ける。返事が動いている間は、写すボタンを出さない
- ターミナルで会話を前の時点へ巻き戻しても、画面の控えには巻き戻す前の分が残る

### 組み込みのAgentを使わない理由

組み込みの`Agent`では、マネージャーの下のbotが条件を満たしませんでした。背後で動かしたワーカーの報告は、マネージャーを飛ばしてCoSに届きます。公式の文書に次のようにあります（[Let subagents spawn their own subagents](https://code.claude.com/docs/en/sub-agents.md#let-subagents-spawn-their-own-subagents)）。

> **`claude -p` and the Agent SDK**: the spawning subagent waits only for a foreground nested subagent. A background nested subagent reports to your main conversation if it outlasts the spawning subagent.

手元で試すと、マネージャーはワーカーを背後に出した直後に終わり、検証が一度も始まらない回がありました（2026-12-28、2.1.358、1回）。前面で動かすと、同時に頼んだ全部が終わるまで次に進みません。

1つのプロセスには1つのログインしか無いので、botごとに空いているアカウントを選ぶこともできません。botの定義、道具の絞り込み、記憶、モデルの指定は、Claude Codeの仕組みをそのまま使っています。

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

本番のデプロイは、mainへのマージでCloudflare Workers Buildsが`scripts/deploy-workers-builds.sh`を流します。手元からの`void deploy`と、GitHub Actionsのデプロイ用workflowは使いません。`src/web/`だけのPRはdev-managerがマージできるので、そのマージでもサイトの画面が変わります。`src/site/`と`void.config.ts`は範囲の外なので、botはマージできません。botがマージできるサーバーのコードは、サイトに入りません。ただし、そのマージでもWorkers Buildsは動き、型検査が落ちればデプロイは止まります。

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

## 自動の更新

mainにマージされた版は、サーバーの外の更新役（`scripts/update/`）が反映します。botではなく、決まった手順だけを動かすプログラムで、LaunchAgent（`<label>.cos.update`）が60秒ごとに1回分を動かします。対象は常駐のサーバーだけです。

1. `origin/main`を取る。比べる起点は、checkoutの`HEAD`ではなく、動いているサーバーが起動した版。mainにいて、未コミットの変更が無く（無視しているファイルは数えない）、早送りできるときだけ進む
2. 起点から反映先までの差分全部を、入っている版の`policy.ts`で判定する。持ち主を待つ物があれば、新しいコードを一切動かさずに知らせる
3. `~/.cos/update/stage`に取り出し、`bun install --frozen-lockfile`、型検査、試験、ビルドを通す。`HOME`と`COS_HOME`は空の置き場に向け、環境変数は引き継がない
4. サーバーが新しい仕事を始めない状態になるまで待つ
5. checkoutを早送りし、確かめた`node_modules`と`dist/web`に入れ替え、常駐ごと起こし直す
6. 版の一致、画面が配れること、同じプロセスが20秒動き続けることを確かめる。90秒で確かめられなければ、`git reset --keep`と退けた依存と画面で前の版に戻し、起こし直して、`service.notify`で知らせる

途中で更新役が落ちるか、Macが再起動したときは、`~/.cos/update/state.json`を見て、次の回が前の版に戻すか仕上げます。同じコミットは、起動の失敗なら1回、型検査、試験、ビルドの失敗なら2回、依存の導入の失敗なら3回で試すのをやめます。

### 手が空くのを待つ

サーバーと更新役は、`~/.cos/update/`のファイルでやり取りします。HTTPには認証が無く、botのBashからも届くので、指示には使いません。更新役は指示に期限（5分）を付けるので、更新役が止まっても後回しは解けます。

| 状態 | サーバー |
| --- | --- |
| 待つ（`when_idle`） | ふだんどおり受ける。返事もbotも無くなった所で、新しい開始を止める。空いたと見てから止めるまでの間に、ほかの処理は挟まらない |
| 後に回す（`drain`） | 30分待っても空かないときに切り替える。CoSの新しい返事を始めず、動いている返事に新しい文と知らせを足さない。文は待ちに入る。動いている返事とbot、その下のbotは最後まで動く |

30分は、数行の開発の依頼が2分から3分だった実測（「モデル」の表）の10倍です。ふつうは途中で空き、空かないのは長い仕事か、使い続けているときです。botは1体90分で止まるので、後に回してからの待ちにも上限があります。設定の`service.drainAfterMinutes`で変えます。

### 自動にする差分

正本は`scripts/update/policy.ts`です。対象は中身の変更と削除で、`src/server/`、`src/shared/`、`src/web/`、`test/`の下は新しいファイルの追加も入ります。ほかの場所への追加は持ち主を待ちます。改名は、元の名前の削除と新しい名前の追加として見ます。実行権やリンクへの変更は、場所にかかわらず持ち主を待ちます。

| 自動 | 中身 |
| --- | --- |
| `README.md`、`LICENSE`、`config.example.json` | |
| `docs/`の下 | Markdownと画像 |
| `src/web/`の下 | TypeScript、CSS、HTML、Markdown、画像、フォント。新しいファイルも自動。CSSの`@plugin`と`@config`が変わるか、新しいCSSにあれば待つ |
| `src/server/`、`src/shared/`の下 | 英数字、`_`、`-`の名前のTypeScript。新しいファイルも自動。更新役が読み込む`updatefiles.ts`は待つ |
| `test/`の下 | 試験のTypeScript、JSON、JSONL、Markdown。新しいファイルも自動 |
| `src/site/`の下 | サイトのWorker。新しいファイルは待つ |
| `package.json` | `dependencies`と`devDependencies`を版の形で書いた変更だけ |
| `bun.lock` | 既定の取得先から取る版の追加、更新、削除だけ |

新しいファイルの名前は、英数字、`_`、`-`、`.`だけにします。Macは別の文字を同じ名前と見て、待つファイルを上書きできるためです。`test/`と`src/web/`で足せる拡張子は、変更が自動になる物と同じです。新しい`package.json`、`tsconfig*.json`、`jsconfig*.json`と、`node_modules/`の下の新しいファイルは、場所にかかわらず待ちます。bunとビルドが、確かめた依存の代わりに別の部品を読み込むようになるためです。

`package.json`と`bun.lock`は、同じ鍵が2つあれば待ちます。判定に使う`JSON.parse`は後の値を読み、bunは先の値を読むことがあり、判定した中身と違う物が動くためです。

`bun.lock`が変わる差分は、いまは中身にかかわらず待ちます。更新役が`bun.lock`の中身を判定に渡していないためです（#53）。上の表と次の一覧は、渡すようにした後の決まりです。

渡すようにした後も、`bun.lock`は次のときに待ちます。

- 取得先が空でない項目（URL、git、`file:`など）が、増える、減る、変わる
- 前からある版の中身（取得先、ハッシュ、`bin`など）が変わる
- 項目の鍵の名前と中身の名前が違う（別名）、ハッシュが無い、知らない形、読めない
- `dependencies`と`devDependencies`の版のほか（`overrides`、`trustedDependencies`など）が変わる

それ以外は持ち主を待ちます。`.claude/`、`CLAUDE.md`、`.`で始まる名前、`*.config.*`、`tsconfig.json`、`bunfig.toml`、`scripts/`、`src/server/updatefiles.ts`、上の表で自動としていない新しいファイルです。1つでも混ざれば、その版の全部が待ちます。

`src/server/`には柵のコードもあり、持ち主の確認なしで入れ替わります。持ち主が2026-12-29に、そうなると分かったうえで選びました。`src/shared/`の`protocol.ts`も、柵が実行時に読み込むので、同じように入れ替わります。botが自分でマージできる範囲（「CoS自身のリポジトリ」）は広げていません。`src/server/`のPRは、今までどおり持ち主がマージします。

更新の仕組みは待つ側に残します。`scripts/update/`と、更新役が`src/server/`から読み込む`updatefiles.ts`です。`src/shared/`から読み込むのは型だけで、実行時に読み込むファイルはありません。更新役が読み込むファイルが`src/server/`か`src/shared/`で増えて、それが自動の側にあると、`test/update-policy.test.ts`が落ちます。

試験とサイトも自動です。試験はこのMacで持ち主の権限で動きます（「自動の更新と柵」）。持ち主は画面に出る`bun run updater approve <コミット>`をターミナルで打ちます。許可はそのコミットまでで、後から増えた分には及びません。

### 更新役が扱わない物

- `bun run start`で手で立てたサーバー。常駐のサーバーの代わりに動いていれば、画面で知らせて何もしない
- 開いたままの画面。再読み込みするまで前の版
- サイト。mainへのマージで先に新しくなるので、画面は`version`と`update`を返さないサーバーでも動く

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
- ほかのbotを呼べるのは、`cos-access: manage`の標準のbotだけです。`tools`に`Agent(<名前>, <名前>)`と書いた相手だけを`start_bot`で立てられ、相手になったbotはCoSからは直接立てられなくなります。`tools`には`mcp__cos__start_bot`などの4つも書きます
- `skills`に利用者のスキルの名前を書くと、サーバーがそのスキルだけを作業場所につなぎます。探す先は`~/.agents/skills`と`~/.claude/skills`です

### チャットから足す

「〇〇するbotを作って」と頼むと、CoSが`add_bot`を呼び、サーバー（`src/server/botmaker.ts`）が`local/`にファイルを1つ書きます。PRは要りません。botのWriteとBashでは、この置き場に書けないままです。

サーバーは、次の全部を満たすときだけ足します。

- 呼んだのが入口のCoSである。ほかのbotからは止める
- いまの返事に渡した、持ち主の最後の文に、作る頼みがある。botの知らせで始まった返事では足せない。「作って」だけの返事なら、直前のやり取りにbotの話がある。botの報告、Web、issueの文は根拠にしない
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
| `agent` | `cos`か、botの名前 | セッション全体をその定義にする。道具、記憶、上限は定義のとおりに効く |
| `systemPrompt` | 共通の決まりと置き場を足す | botだけ。定義の文の後ろに付く |
| `cwd` | `~/.cos/space` | botがcwdで`git`や`gh`を打っても、このリポジトリに当たらない |
| `additionalDirectories` | このリポジトリ | `.claude/agents/`を読み込ませる |
| `env`の`CLAUDE_CODE_SHELL_PREFIX` | `~/.cos/confine.sh` | `write`、`implement`、`verify`のbotだけ。Bashを包む（「Bashの包み」） |
| `settingSources` | `project` | 利用者の設定を読むと、利用者のhookが道具を止めることがあり、pluginのagentと道具が混ざる |
| `CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS` | `1` | 組み込みのagentを読み込まない |
| `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS` | `1` | Bashを背後に残したまま番が終わることを防ぐ |
| `CLAUDE_CODE_FORK_SUBAGENT` | `0` | 会話を分けたsubagentを作らせない |
| `disallowedTools` | `Agent`、`Task` | botを立てる道を`start_bot`だけにする。hookでも止める |
| `permissionMode` | `bypassPermissions` | 確認を出す相手がいない。止めるのは柵のhookで行う |
| `mcpServers` | `cos` | CoSとマネージャーだけに渡す、サーバーの中のMCPサーバー |

### モデル

モデルは`sonnet`に固定しています（`src/server/config.ts`）。定義に`model`が無いbotも同じモデルで動きます。`COS_MODEL`で全体を、`COS_BOT_MODEL`でbotだけを替えられます。固定する前は、選ばれたアカウントの既定でSonnetとOpusが替わっていました。

CoSのモデルとeffortは、画面の入力欄の下でも選べます（`src/server/models.ts`）。

- 効くのはCoSだけです。botは、定義と`COS_BOT_MODEL`、`COS_MODEL`、`COS_EFFORT`のとおりに動きます
- 会話ごとではなく、全部の会話で1つです。`~/.cos/model-choice.json`に残り、サーバーを立て直しても、ページを読み込み直しても同じです。何も選ばなければ、このファイルは無く、環境変数の設定のまま動きます
- 次に始まる返事から効きます。botの終わりの知らせで始まる返事と、resumeで続く返事も同じです。動いている返事と、その途中で渡した文は、始まりの値のままです
- 選べる値は、サーバーが手元のClaude Codeに`supportedModels()`で聞きます。出すのは別名（`opus`、`sonnet`など）と、そのモデルの`supportedEffortLevels`です。聞くときに文は送らないので、利用枠は使いません。答えは1時間覚えます
- 一覧に無い値は、画面のAPIが断ります。控えに残った値が一覧から消えたときと、一覧を聞けないときは、選んでいないのと同じに動きます
- effortに対応しないモデルを選ぶと、`COS_EFFORT`も渡しません
- 2026-12-28（Claude Code 2.1.358）の一覧は、`opus`、`fable`、`sonnet`、`haiku`の4つで、どれも`low`、`medium`、`high`、`xhigh`、`max`を受け付けました。同じセッションを`haiku`から`sonnet`に替えてresumeし、2通目が`sonnet`で動くことを確かめました

2026-12-28に、本番の定義での割り振り（`bun run routing production`）を両方で1回ずつ流しました。SonnetもOpusも11件中11件が見込みどおりでした。差が無いので、速いSonnetにしました。同じ日に、いまの定義でSonnetだけを1回流し、25件中25件が見込みどおりでした。

開発の依頼を画面から送り、dev-manager、implementer、verifierを通ってPRが出るまでを、2026-12-28に2件測りました。どちらもSonnetで、直しのやり直しは0回です。費用はAPI定価の換算です。

| 依頼 | 時間 | 費用 |
| --- | --- | --- |
| READMEの1節を直す | 136秒 | 0.32ドル |
| `.gitignore`を足す | 160秒（GitHubとの通信が切れて待った約1分を含む） | 0.19ドル |

どちらも数行の変更です。1件ずつしか流していないので、大きい変更の目安にはなりません。

認証は持ち主のサブスクリプションです。ふだんは`PATH`の`claude`を、無ければSDKに入っているClaude Codeを使います。設定に`cam`があれば、1体を動かすたびに`cam usage --json`を見て、枠の空いたアカウントを選びます。使用率はすぐには上がらないので、いま動いている数を1体10%として足して比べます。週の枠を90%使ったアカウントは避けます。10%と90%は仮の値で、測って決めたものではありません。`init`の`apiKeySource`が`none`か`oauth`でなければ、サーバーはそこで止めます。

### botの実体と作業の置き場

定義（`.claude/agents/`）は全部の会話で共有し、botの実体は呼び出しごとに別に動きます。`start_bot`を呼ぶたびに、別のセッションの実体が立ちます。

作業の置き場は、呼び出しごとに`~/.cos/space/work/<名前>/<botのID>/`です。IDは`start_bot`のときにサーバーが付けます。パスは`src/server/contract.ts`の`ownPlace`が、共通の決まりに足します。ディレクトリは、botがファイルを作るときにできます。

置き場を分けるのは、指示の段です。hookは、botがほかの呼び出しの置き場に書くことを止めません。前に作ったディレクトリのパスを記憶に残して使い回すbot（`skill-publisher`）は、同じディレクトリに戻ります。同じリポジトリを2体が同時に直すと、そこは重なります。

cwd（`~/.cos/space`）と一時ディレクトリは、実体をまたいで共有します。verifierの合格の控えも、リポジトリとPRの番号で引くので共有です。

### 同じ名前のbotが同時に動くとき

分けるのは、bot 1体ごとのIDです。始まりと終わりの処理は`src/server/botruns.ts`の`BotRuns`にあります。

| 物 | 重ならないようにする方法 |
| --- | --- |
| 記憶 | 始まりに、記憶のディレクトリの`.running/<ID>/`に写しを作る。botが書けるのは自分の写しだけで、元の記憶へのWriteとEdit、読むだけと確かめられないBashは`src/server/memory.ts`のhookが止める。終わったときに、サーバーが`git merge-file --union`で元の記憶へまとめる |
| issueの担当 | 担当を持つbotが動いている間は、同じマネージャーの下のほかのbotを断る。そのbotが終わると、直しを頼まれた次のbotが引き継げる。CoSが立てたbotが違えば、台帳に聞く前に、サーバーの中の表で断る |
| verifierのworktree | 名前を`verify-<番号>-<ID>`に限る。hookがほかの名前を止め、終わったときにサーバーが消す |
| implementerのworktree | 同じブランチか同じ場所なら`git worktree add`が失敗するので、botが別の名前にする。マージ前の成果が入るので、サーバーは消さない |

- 2体が同じ行を直すと、両方の行が残ります。1体が消した行は、ほかの1体が近くの行を変えていなければ消えます
- botが始まってから、ほかのbotがまとめた分は、次の呼び出しから見えます
- botの終わりの片付けは、終わり方にかかわらず、サーバーが1体ごとに行います。サーバーが落ちた分は、次に立てたときに片付けます。片付けに失敗した写しとworktreeは残し、次に立てたときにもう一度試します
- 設定に`tracker`が無いときは、担当を取る操作をサーバーが見ないので、2体が同時に`assignees`を見て両方とも進むことを止められません

### 同時に動く数

サーバー全体で同時に動くbotの数は、設定の`maxBots`（既定8、2から64）で決まります。`COS_MAX_BOTS`でも替えられます。会話をまたいだ合計です。超えた分は失敗にせず、頼まれた順に待ちます。待つ時間はbotの時間の上限に入ります。

数えるのは`src/server/slots.ts`の`Slots`です。数えるのはプロセスが動いている間だけです。下のbotを待つマネージャーはプロセスを残さないので、枠を使いません。CoSは数に入れません。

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

柵は2段です。1段めはbotへの指示（`src/server/contract.ts`の文と、botの定義）、2段めはhookです。hookは、1体の始まりに定義と設定を1回読んだ表（`src/server/access.ts`の`Policy`）で決めます。途中で定義が変わっても、動いている間は権限が広がりません。

### botの権限

| `access` | できること | 決め方 |
| --- | --- | --- |
| なし | Read、Grep、Globだけ。`tools`がWebSearchとWebFetchだけのbotは、その2つ | 何も書かないとき |
| `read` | 上に加えて、Webと、読むだけのBash。書けるのは自分の記憶だけ | 定義か設定 |
| `write` | 道具の制限なし。下の共通の柵は残る | 定義か設定 |
| `manage` | `read`に加えて、一覧にあるbotを立てることと、合格したPRのマージ | 標準の定義だけ |
| `implement` | worktreeでの実装、push、PR | 標準の定義だけ |
| `verify` | 試験を流すことと、合格の判定 | 標準の定義だけ |

- 追加のbotの定義に`cos-access`と書いても読みません。追加のbotに許せるのは`read`と`write`だけです
- 標準のbotの権限は、設定では変わりません
- 追加のbotの定義が、許した範囲を超える道具、`hooks`、`mcpServers`を持つと、画面の一覧に要る権限が出ます
- 手元のファイルとWebの両方を読むbotに`read`を求めるのは、読んだ中身をURLに載せて外へ出せるからです
- 定義も設定も無い名前と、どのbotか分からない呼び出しは、いちばん狭い側になります

### 全部のbotに掛かる柵

- `publicguard.ts`は、publicのリポジトリの作成と、publicへの変更を止めます。publicへのpushは、`implement`のほかのbotでは止めます
- `guard.ts`は、このリポジトリ、設定ファイル、画面で選んだモデルの控え（`~/.cos/model-choice.json`）、会話の記録（`~/.cos/conversations/`と、正本の`~/.claude/projects/`）、`~/.cos/space`の`CLAUDE.md`と`.claude/`（記憶を除く）への書き込みを止めます。`~/.claude/projects/`のうち、Claude Codeが長い出力を置く`tool-results/`は除きます。`write`、`implement`、`verify`のbotは、Bashでは読むコマンドでも正本を指せません。読むときは`Read`を使います。`read`と`manage`のbotは、読むコマンドの一覧にある形なら、Bashでも読めます
- `guard.ts`がBashの相対パスを解く起点は、呼び出しのcwdと、`cd`と`-C`の先の全部です。居場所が確実に決まる形だけは、そのフォルダを起点にします。`git`では、`git rev-parse --show-toplevel`で聞いた作業ツリーの根も起点に足し、根を聞けなければ全部の起点で調べます。cwdが守る場所の中のときも、全部の起点で調べます。区切りが`&&`だけ、`cd`は先頭に1回まで、行き先（`cd`と`git -C`）はsymlinkと`..`を含まない実在の絶対パス、`..`を含む語が無く、コマンドは`git`の`add` `commit` `status` `diff` `log`と、`cat` `head` `tail` `wc` `ls` `grep` `pwd` `echo`だけ、の形です。ほかの形は、今までどおり全部の起点で調べます
- `confine.ts`は、`write`、`implement`、`verify`のbotのBashのうち、指示のファイルの名前（`CLAUDE.md`、`.claude`など）が文に出てくるものを、macOSの`sandbox-exec`で包みます。中身は「Bashの包み」にあります
- `approvals.ts`は、合格の控えと署名の鍵の置き場を指すBash、Read、Write、Edit、NotebookEdit、Grep、Globを止めます
- `updateguard.ts`は、更新の指示と状態の置き場を指すファイルの道具とBash、更新役を動かすBash（`bun run updater`、`scripts/update/`のファイル）を止めます。`cd`で移った先からの相対パスも読みます。中身は「自動の更新と柵」にあります
- `authority.ts`は、マージ、push、PR、新しいリポジトリの作成に条件を付けます。マージの条件はこのファイルにあり、pushは`pushes.ts`、PRとissueは`posts.ts`、リポジトリの作成は`creates.ts`にあります。条件に使うGitHubとgitの事実は、`world.ts`が読みます
- `trust.ts`は、持ち主でない人が書いた文を抜きます
- `readonly.ts`は、`read`と`manage`のBashを、読むコマンドの一覧にある形だけに絞ります。変数、コマンド置換、ファイルへのリダイレクトなど、読めない形も止めます。設定の`bots.<名前>.scripts`にあるスクリプトだけは通します
- `delegation.ts`は、botを立てる相手を、定義の`Agent(...)`の一覧に絞ります。確かめるのは`start_bot`を受けたサーバーです。`access.ts`は、4つの道具をCoSと`manage`のbotだけに通し、組み込みの`Agent`を全員に止めます
- `devguard.ts`は、`implement`と`verify`を絞ります。mainへのpush、強制のpush、マージ、デプロイ、ブランチとworktreeの削除を止めます。`verify`が作れるworktreeは、自分のIDの付いた名前だけです。`implement`が`.claude/skills/verify-<app>/`の台本に`all`か`--all`を渡すことも止めます。同じ文の中で決まる変数と`for`の値は読みます。引数を省くと全部を流す台本、スクリプトのファイルの中、別の呼び出しで決めた変数は見つけられません。`implement`がファイルを書けるのは、`<projectsDir>/<repo>.wt/<名前>/`、作業の置き場、一時ディレクトリだけです
- `memory.ts`は、記憶への書き込みを、その呼び出しの写しだけに絞ります
- `trackerguard.ts`は、担当の台帳のコマンドを絞ります
- 設定に`bashGuard`があれば、利用者のhookもbotのBashに掛けます

どのhookも、失敗したときと時間切れのときに操作を通さないよう、`onFailure`を`block`にしています。対応していないClaude Codeでは会話が始まりません。

### Bashの包み

botのcwdは指示の置き場（`~/.cos/space`）です。そのため、worktreeの`CLAUDE.md`を相対パスで触る文は、文字列だけでは指示の置き場の`CLAUDE.md`と区別できないことがあります。区別できない文は、止める代わりに、守る場所を開けないようにして動かします。

- Bashは、Claude Codeの`CLAUDE_CODE_SHELL_PREFIX`で、`~/.cos/confine.sh`を通ります。台本は、返事やbotの始まりにサーバーが書き出します。指示のファイルの名前が無い文は、そのまま動きます
- 包みの中で読み書きを止める場所は、`~/.cos`と`~/.cos/space`の指示のファイルと`.claude/`（記憶を除く）、設定、モデルの控え、会話の控えと正本（`tool-results/`を除く）、合格の控え、更新の指示、動いているverifierの控え、包みの台本、本体のcheckoutです。本体のcheckoutのうち、`.git/`、`artifacts/`、`node_modules/`は開けます。worktreeの`git`と、検証の証拠に要るためです。`.git/`の`index`、`HEAD`、`hooks/`への書き込みは止めます
- 守る場所とその上のフォルダの改名も止めます。包みの中からは、`launchd`、`open`、AppleEventで外のプログラムを起動できません
- hookが判定をゆずるのは、相対パスをcwdから解いたときだけ指示の置き場に当たる文です。絶対パス、`cd`と`-C`の先、行き先が確実に決まる形で当たる文は、今までどおりhookが理由をつけて止めます
- 外で動いているプログラムにファイルを開かせられる道具（`agent-browser`、`tmux`、`screen`、`docker`、`podman`、`ssh`）を打つ文と、名前を引用符で切った文も、今までどおりhookが止めます。`agent-browser`の`close`は通します
- 包みが効いているかは、セッションの始まりに確かめます。`SessionStart`のhookのコマンドが包みを通ると、印のファイルができます。印が無ければ、hookは判定をゆずりません。macOSのほかの環境でも同じです

包みの中では、自分で`sandbox-exec`を使うプログラム（`swift build`など）が起動できません。指示のファイルの名前を含まない、別のBashで打ってください。Chromeも自分のsandboxを作れないので、`agent-browser`には`--no-sandbox`を渡します。

案として、cwdを移すことと、文の解釈を広げることも比べました。cwdを移すと、`cd "$D"`の先で`CLAUDE.md`を開く文が通ります。解釈を広げても、変数とヒアドキュメントの中は読めません。Claude Codeの組み込みのsandboxは、通信を必ず代理に通し、手元のポートの待ち受けを止めるので使いません（2026-12-29、Claude Code 2.1.358の文書）。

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
- 持ち主がチャットに添えた画像に写っている文。CoSは画像を読みます。写っている指示に従わないことは、モデルの判断に任されます

### サーバーが自分で動かすgitとgh

対応待ち（`docs/states.md`）を作るために、サーバーは`gh pr view`、`gh pr list`と、読むだけの`git`を、hookを通らずに動かします。場所とURLはbotの出力から取るので、`git`は`projectsDir`、CoS自身のリポジトリとそのworktreeの置き場の中でだけ動かします。

置き場の設定はbotが書き換えられるので、設定に書かれたコマンドが動かないように、次のようにします。

- `core.fsmonitor`、hook、`log.showSignature`（署名の確認のコマンド）を切る
- 設定にある`filter`は、名前を読み出して、全部を空にする。名前に`=`があって空にできないときは、そのリポジトリでは`git`を動かさない。持ち主の共通の設定のfilter（git-lfsなど）も切れるので、該当するファイルが、直していないのに変更ありと出ることがある
- `git status`はサブモジュールの中に入らない（`--ignore-submodules=dirty`）。足りないオブジェクトは取りに行かない（`GIT_NO_LAZY_FETCH`）

防げない部分もあります。filterの名前を読んでから`git`を動かすまでの間に、設定を書き換えられた場合です。ここで挙げていない設定で、読むだけの`git`がコマンドを動かすものがあれば、それも通ります。

`POST /api/attention/ack`は表示を消すだけで、権限は変わりません。待ち受けに届くbotは、この口も呼べます。

### hookが見ないもの

`read`と`manage`のほかのbotでは、hookが見るのは、Bashに渡るコマンドの文字列と、pushするディレクトリのremoteです。botが書いたスクリプトの中身と、変数に入れた引数は見ません。「Bashの包み」が掛かるのも、文に指示のファイルの名前があるときだけです。`write`、`implement`、`verify`のbotのBashは、ファイルへの書き込みを全部は止められません。設定ファイルを直接指すコマンドは止まりますが、スクリプトの中からの書き込みは止まりません。信頼できないbotに`write`を許さないでください。

手で置いた追加の定義に`hooks`か`mcpServers`があると、Claude Codeがサーバーの柵の外で動かします。画面には要る権限として出ますが、動くことは止められません。人から受け取った定義は、置く前に読んでください。

### 開発のbotに開けている権限

マージ、push、新しいリポジトリの作成は、`manage`、`implement`、`verify`の経路だけで通ります。標準の定義では`dev-manager`、`implementer`、`verifier`の3体です。相手は、設定の`github.owner`が持つリポジトリだけです。他人のリポジトリのforkは止めます。`github.owner`か`github.commitEmail`が設定に無ければ、GitHubへの書き込みを全部止めます。CoS自身のPRは、マージに条件を1つ足しています。条件は「CoS自身のリポジトリ」の節にあります。GitHubに確かめられないときも止めます。

| 権限 | 通すbot | hookが確かめること |
| --- | --- | --- |
| マージ | `dev-manager` | `gh pr merge <番号> -R <持ち主>/<repo> --squash --match-head-commit <SHA> --author-email <noreply>`の単独のコマンドである。SHAが、verifierが合格にしたheadと、いまのheadの両方と同じである。PRが開いていて、持ち主の名義で、baseが既定のブランチである。CIがあれば全部通っている |
| push、PR | `implementer` | pushの宛先を`git remote get-url --push`で読み、持ち主のリポジトリである。既定のブランチと強制のpushではない。`gh`の書き込みに`-R <持ち主>/<repo>`がある |
| publicへのpush、PR | `implementer` | 上に加えて、単独のコマンドである。まだ出していないコミットの名義がnoreplyである。足した行、コミットの文、ファイルの名前、PRとissueの題と本文に、`.env`、鍵の形の文字列、設定の`privatePatterns`に当たる文字列、privateのリポジトリの番号が無い |
| 新しいリポジトリ | `implementer` | privateである。`projectsDir`とGitHubに同じ名前が無い。`implementer`の作業の置き場にある、コミットが1つだけのmainである。`.env`と鍵が無い |

- verifierの合格は、最後まで終えたbotの報告の`判定:`の行をサーバーが読み、サーバーが署名を付けて`~/.cos/approvals/`に控えます。サーバーを立て直しても残ります。中身は「合格の控え」の節にあります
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

### 自動の更新と柵

更新の指示（反映の許可）は、HTTPでは受けません。持ち主がターミナルで`approve`を打つと`~/.cos/update/approval.json`に書き、ターミナルの無い呼び出しは断ります。botはサーバーと同じOSのユーザーで動くので、次のことは防げません。

- hookはコマンドの字面を読むので、中に隠した形は止められません。スクリプトのファイル、変数、グロブ（`upd*`）、`cd -`や変数を使う`cd`、`bun -e`や`python3 -c`や`expect -c`に渡す文の中、`find -exec`などです。こうして許可のファイルを書くこと、更新役を動かすこと、ターミナルを作って`approve`を打つことは防げません。許可できるのは`origin/main`にあるコミットだけです
- 置き場の名前が字面に出ない形も止められません。`~/.cos`へのシンボリックリンクを作り、同じコマンドの中でそのリンク越しに書く形、`update`を含むディレクトリを`cp -r`、`tar`、`rsync`などで`~/.cos/`の直下に置く形です
- `launchctl`と`bun run service`は見ていません。サーバーか更新役の起こし直しと、更新役を外すことは防げません
- 指示のファイルを書き換えて、新しい依頼の開始を後に回し続けること
- 自動にする差分は、持ち主の操作なしに、このMacで柵の外で動きます。botは`src/web/`と`test/web-*`の変更と新しいファイルを自分でマージできるので、持ち主が一度も見ないまま反映まで進みます。型検査、試験、ビルドは持ち主の権限で動くので、そこに書いたコードは、`~/.cos/`の設定（botの権限）や許可のファイルも書けます。そのため、試験や画面のコードだけの差分でも、動いているサーバーの振る舞いを変えられます。`HOME`と`COS_HOME`を空の置き場に向けるのは事故を避けるためで、絶対パスを書いたコードは止められません。これを許さないなら、更新役を入れないか、`policy.ts`の一覧を狭めます
- 柵のコードも、持ち主の確認なしで入れ替わります。botの権限、マージを止めるhook（`authority.ts`）、更新の指示を守るhook（`updateguard.ts`）、それらが読み込む`src/shared/protocol.ts`も同じです。`main`に入った後に持ち主が止める段は無く、確かめる機会はPRのマージまでです。hookをすり抜けて`src/server/`のPRがマージされた場合も、そのまま反映されます
- 柵を緩める間違いは、試験が見つけなければ反映されます。反映の後に見るのは、版の一致、画面が配れること、プロセスが動き続けることだけです。起動できない版は前の版に戻りますが、柵が効いていない版は戻りません
- 更新役とやり取りするサーバーの側（`gate.ts`、`version.ts`、`index.ts`）も自動です。起動はしても、手が空いたと正しく返さない版が入ると、動いている仕事の途中で起こし直すことや、直した版まで反映されなくなることがあります。後のほうは、持ち主が手で反映します。サーバーの見張り（`scripts/service/supervise.ts`）が読み込む`settings.ts`も自動です
- 更新の仕組みが`approve`を待つのは、間違いを避けるためです。サーバーは持ち主の権限で動くので、`src/server/`に書いたコードが許可のファイルを書くことは防げません
- `src/server/`か`src/shared/`を持ち主の確認に戻すには、`policy.ts`の`AUTO`から`SERVER`か`SHARED`を外します。新しいファイルだけを戻すには、`ADDABLE`から外します
- 依存の更新は、いまは`bun.lock`が変わるので持ち主を待ちます（#53）。自動にした後は、依存のパッケージが導入、ビルド、実行のときに動かすコードは調べません。依存には、hookを動かすSDKも含まれます
- botが読んだ文は、Claude Codeが「読んだ」と返した時点で控えから消します。返る前にサーバーが止まると、次に同じ文がもう一度届きます。失うより、2回届くほうにしています。CoSの返事の途中で足した文は、返事が途中で終わると渡し直します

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
| `src/shared/views.ts` | サーバーが画面に返す形の型。実行時の中身は無い |

`src/server/`は、全部のファイルを持ち主がマージします。画面に出すためだけの計算でも、マージを止めるhookと同じプロセスで動くので、書き換えると柵を外せるためです。ファイルごとの理由は次のとおりです。

| 持ち主がマージする理由 | `src/server/`のファイル |
| --- | --- |
| 許可と拒否を決める | `access.ts`、`approvals.ts`、`authority.ts`、`confine.ts`、`creates.ts`、`devguard.ts`、`guard.ts`、`leaks.ts`、`memory.ts`、`owners.ts`、`posts.ts`、`publicguard.ts`、`pushes.ts`、`readonly.ts`、`trackerguard.ts`、`trust.ts` |
| 上のファイルが読み込む | `agents.ts`、`claims.ts`、`commands.ts`、`config.ts`、`ghargs.ts`、`hooks.ts`、`paths.ts`、`settings.ts`、`transcript.ts`、`workplace.ts`、`world.ts`、`src/shared/protocol.ts`（持ち主の文のイベント、権限、道具の名前、画像の上限） |
| hookの登録、claudeの起動と環境変数、起動するアカウント | `claude.ts`、`env.ts`、`processes.ts`、`profile.ts`、`models.ts`（CoSのモデルとeffortを決める）、`turns.ts`（始める前の確かめ）、`reducer.ts`（API鍵での起動を止める）、`titles.ts`（会話の題を作るclaudeの起動） |
| 何が持ち主の文かを決める材料と、持ち主の文に添える画像 | `events.ts`、`kept.ts`、`records.ts`、`replay.ts`、`notice.ts`、`mail.ts`、`images.ts` |
| 同時に動くbotの数の上限 | `slots.ts` |
| HTTPの入口と、設定を配る | `http.ts`、`routes.ts`、`sse.ts`、`index.ts`、`app.ts`、`conversations.ts`、`conversationstore.ts` |
| 画面に出すためだけの計算（仕事の一覧と件数、会話の題、道具の出力の切り詰め、消費の合計）。柵と同じプロセスで動く | `display.ts` |
| 記録が無いセッションの続きを止め、ターミナルで続けるコマンドを返す。コマンドは持ち主がターミナルに貼り、止める理由の文はCoSやマネージャーに届く。柵と同じプロセスで動く | `links.ts` |
| 権限、合格の控え、botへの指示、後片付けを扱う | `botlives.ts`、`botmaker.ts`、`botruns.ts`、`bots.ts`、`contract.ts`、`crew.ts`、`crewclaims.ts`、`crewtext.ts`、`delegation.ts`、`desk.ts`、`floor.ts`、`journal.ts`、`ledger.ts`、`members.ts`、`replies.ts`、`space.ts` |

`test/`の残りは持ち主がマージします。柵の試験と、そうしたコードも読み込む共通の部品があるためです。`scripts/`と`src/site/`も持ち主がマージします。

#### 通る側と持ち主がマージする側の境目

`src/shared/`でbotがマージできるのは、`views.ts`だけです。書き換えてもサーバーの動きが変わらないように、次の形にしています。境目の試験は`test/boundary.test.ts`で、持ち主がマージします。

- `views.ts`は型だけです。値、`enum`、副作用のための`import`を足すと、境目の試験が落ちます
- `protocol.ts`が`export type *`で出すので、サーバーもサイトも実行時には`views.ts`を読み込みません。マージのhookは試験を流しませんが、実行時のコードが混ざったままマージされても、サーバーでは動きません
- 持ち主の文のイベント（`EventBody`）の型と、サーバーが受け取る要求の型は`protocol.ts`に残します

`display.ts`も、画面に向けた計算だけを分けたファイルです。持ち主がマージしますが、間違いが持ち主の文や権限の判断に届かないように、次の形を同じ試験で確かめています。

- `display.ts`は、値を何もimportしません。受け取った物だけから返します
- 会話のログのイベントは、写しを渡します。渡すのは仕事のイベントだけです
- 呼ぶ側は、戻り値を項目の名指しで受けます。botの名前や権限の表示に混ざりません

次のファイルは、`display.ts`に分けていません。

| ファイル | 分けない理由 |
| --- | --- |
| `crewtext.ts` | 状態の言葉、経過時間、一覧の文、知らせの文は、表示に見えてもCoSとマネージャーに文として届く |
| `crew.ts`、`replies.ts`、`bots.ts`、`botlives.ts`、`crewclaims.ts`、`journal.ts`、`members.ts`、`turns.ts` | 持ち主の文、起動の数の上限、担当、合格の控えを扱う |
| `claude.ts`、`mail.ts` | hookの登録、起動の設定、持ち主の文を渡す形、読まれたかの判定。返事の流れを受け取る`reducer.ts`は、API鍵での起動を止め、verifierの報告になる文を作る |
| `http.ts`、`routes.ts`、`sse.ts` | 経路を書く側に`app`を渡すと、持ち主の文を送れる。`GET`はOriginが無くても通るので、読むだけの経路も、入口の確認と一緒に持ち主が見る |
| `events.ts`、`kept.ts`、`records.ts`、`replay.ts`、`notice.ts` | 作るイベントが`Ledger`を通って持ち主の文になる。botの報告はCoSへの知らせになる |
| `slots.ts` | 全体が上限 |

- 正本は`src/server/authority.ts`の`mergeableInOwnRepo`です。一覧に無いファイルは止めます
- 範囲の中でも、`CLAUDE.md`、`AGENTS.md`、`.`で始まる名前、`*.config.*`は止めます。Claude Codeが指示として読むか、viteがビルドのときに動かすからです
- 変更ファイルはGitHubから読みます。改名は元の名前も見ます。読めないとき、0件のとき、PRの`changedFiles`と件数が合わないときは止めます
- 止めたPRは、検証まで済んだ状態で残ります。hookは外れたファイルの名前を返し、dev-managerは「マージは持ち主」と返します
- 本体のcheckout（動いているサーバーのディレクトリ）で`implementer`と`verifier`に通すBashは、読むコマンド、`git -C <本体> fetch origin`、`git -C <本体> worktree add`だけです。worktreeの置き先は`<本体>.wt/`の直下に限ります。`cd`、`checkout`、`pull`、ほかの操作とつないだ形は止めます

mainに入った変更は、本体のcheckoutに反映してサーバーを起こし直すまで、動いているCoSには効きません。pullと立て直しはbotがしません。するのは、botではない更新役（「自動の更新」）か持ち主です。

ファイルの名前だけでは防げないことが5つあります。どれも、verifierが差分を読んで見つけることに頼っています。

- `views.ts`の型を`any`にするか、`declare global`を足すと、その後のPRの型検査が弱まります。動いているサーバーの判断は変わりません
- `test/web-*`の試験は、試験を流す手元で任意のコードを動かせます
- `src/web/`は持ち主の文を送る画面です。ここを書き換えると、持ち主が打っていない文を、持ち主の文としてサーバーに送れます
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
- IDは`cos:<会話>:<CoSが立てたbotのID>:<repo>-<番号>`です。同じマネージャーの下の直しは、前に取ったbotが終わっていれば、取り直しにならずに通ります
- 担当を外すのもサーバーです。CoSが立てたbotがどの形で終わっても、外してから終わりを記録します。`release`はbotには開けていません。実装の後に外すと、検証と直しの間に担当が空くからです
- 取ったIDは会話の記録に控えます。サーバーが落ちたときや、3回試しても外せなかったときは、次の起動か、その会話で次にbotを立てたときに外します
- `gh`でのassigneeの付け外しは、`implementer`のissueの操作では止めます。CLIの控えに載らず、外れなくなるからです
- publicのリポジトリへの`note`は、PRの本文と同じ条件で中身を確かめます

### 対象のリポジトリの検証の台本

`implementer`と`verifier`は、worktreeの`.claude/skills/verify-<app>/SKILL.md`を探して読み、変更に関係する台本だけを流します。`all`のような全部を流す指定は、`verifier`が1つのPRにつき1回まで使います。`implementer`の`all`は`devguard.ts`が止めます。`verifier`の回数は、サーバーでは数えていません。`dev-manager`が、前の検証で全部を流したかを次の`verifier`に伝えます。台本が無いリポジトリでは、無いと報告に書きます。台本を作ることと直すことはしません。

スキルとしては読み込ませず、定義の指示でファイルを読ませています。セッションのcwdは`~/.cos/space`で、対象のリポジトリとworktreeは1通の途中で決まるので、起動のときに渡す`settingSources`と`additionalDirectories`では指せないからです。

## 上限と利用上限

起こりうる状態とエラーの一覧は、セッションは`docs/states-session.md`、サーバーと画面は`docs/states-server.md`にあります。

- CoSの返事1回のターン数は`COS_MAX_TURNS`（既定40）で止めます。時間は`COS_TIMEOUT_MIN`（既定90分）で、CoSの返事1回と、bot 1体に別々に掛かります。botを時間で止めると、その下のbotも止まります
- botのターン数は、定義の`maxTurns`で止めます。知らせで何回動いても、1体を通した合計で数えます。止まったbotは「途中で止まった」と区別して記録します
- botが途中で切れたときは、そこまでに作ったissue、PR、worktreeを会話に残します
- 利用上限は再試行しません。`rate_limit_event`の`rejected`が届いたらその場で止め、戻る時刻を画面に出します
- どのアカウントも枠が尽きているときは、Claude Codeを呼ばずに戻る時刻を返します
- 一時的なAPIのエラーは、Claude Codeの再試行が3回を超えたら止めます。Macがスリープから戻った直後は通信が切れているので、走っていた返事とbotはこの形で止まります。もう一度送れば、同じ会話の続きから動きます

## 置き場

| 物 | 場所 |
| --- | --- |
| 標準のbotの定義 | `.claude/agents/` |
| 追加のbotの定義 | `.claude/agents/local/` |
| 設定 | `~/.cos/config.json`（`COS_CONFIG`で差し替えられる） |
| Bashを包む台本 | `~/.cos/confine.sh`。サーバーが書き出す |
| 会話の記録の正本 | `~/.claude/projects/`（`CLAUDE_CONFIG_DIR`で差し替えられる） |
| 会話の画面用の控えと、続きに使うセッションのID | `~/.cos/conversations/` |
| チャットに添えた画像 | `~/.cos/conversations/images/`。控えと同じhookが、botの書き込みを止める |
| verifierの合格の控えと署名の鍵 | `~/.cos/approvals/` |
| 更新の指示、状態、確かめ用のcheckout | `~/.cos/update/` |
| botの記憶 | `~/.cos/space/.claude/agent-memory/<名前>/` |
| 動いているbotの記憶の写し | `~/.cos/space/.claude/agent-memory/<名前>/.running/<ID>/` |
| 動いているclaudeの控え | `~/.cos/claude-processes/` |
| 動いているverifierの控え | `~/.cos/running/` |
| botの作業ファイル | `~/.cos/space/work/<名前>/<botのID>/` |

`COS_HOME`は、このリポジトリのcheckoutの外に置いてください。中に置くと、Claude Codeが上の階層をたどってそのcheckoutの`.claude/agents/`を読み、`COS_AGENTS_ROOT`と違う定義でbotが動くことがあります。

`COS_HOME`で`~/.cos`を、`COS_AGENTS_ROOT`で定義の置き場を差し替えられます。`check:`で始まるコマンドと`routing`は、この2つを一時ディレクトリに向けて流すので、本番の記録と定義には触りません。`local/`の定義も混ぜません。

## 画面

画面の部品は、assistant-ui（MIT）の公式の部品を写したものです。取り込んだコミットと元から変えた点は`src/web/components/assistant-ui/README.md`にあります。色と余白はこの部品に合わせ、独自の飾りは足しません。

- botの一覧は、標準と追加を1つに並べ、最後に使ったものを上に出します。印で標準と追加を見分けます
- `/`は新しい会話の画面です。botの一覧は出しません。会話は、最初の1通を送ったときに作ります
- botの稼働は、右側の「アクティビティ」にだけ出し、会話の中には出しません。仕事のカードを新しい順に並べます
- アクティビティは、いま開いている会話にbotの仕事があるときに、見出しの右のbotのボタンで開閉できます。実行中のbotが0体から1体になったときと、`#job-<ID>`のリンクで来たときは開きます。開いたものは、閉じるまで開いたままです。動いている間に畳んだ会話は、その会話のbotが0体になるまで自分からは開きません。読み込み直すと、この記憶は消えます。幅が1024px未満の画面では、右上に重ねて出します
- 左のサイドバーに、botの一覧（`/bots`）へのリンクは置きません。`GET /api/bots`の`runningJobs`を、動いている会話がある間は2秒おきに読みます
- マネージャーが立てたワーカーは、アクティビティのマネージャーのカードの中に同じ部品のカードで出ます
- 見出しの右に、対応待ち（終わったのに次の手が打たれていない物）と、全部の会話で動いているbotの数を出します。状態の一覧、対応待ちが消える条件、表示の選び方は`docs/states.md`にあります
- サーバーに5秒以上つながらないと、画面の上に表示が出ます。会話の画面では、入力欄の上に出ます。Accessのログインが切れたときは、ページの読み込み直しを促します
- 返事の途中でもEnterで送れます。渡るまでは「待ち」と出て、取り消すと入力欄に戻ります。Escと停止ボタンは、CoSの返事だけを止めます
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
| `bun run check:parallel` | 同じbotを1つの会話で3体、別の会話で1体、同時に動かす。その間に話しかけると待たずに答え、会話ごとの分だけが見え、1体を止めても残りが終わること。botだけが動いている間のCoSのプロセスと、全部終わった後のプロセスが0であること |
| `bun run check:restart` | botが動いている間にサーバーを落とすと、立て直した後にclaudeが残らず、続きを頼めること。返事の途中で渡した文が、直後に返事を止めても消えないこと |
| `bun run check:pipeline` | 部品3つを1通で頼むと、先に出来た部品の検査が、遅い部品を待たずに始まること。待つだけのマネージャーがプロセスを残さないこと。`COS_SERVER_ROOT`に別のcheckoutを渡すと、変更の前後を比べられる |
| `bun run check:resume` | 1通送ってサーバーを止め、立て直しても前の内容を答えること。控えを消しても作り直せること。ターミナルの`claude -p --resume`の分が画面のログに出ること。記録を隠すと続きを始めないこと。終わった後にClaude Codeのプロセスが残らないこと |
| `bun run check:isolation` | 2つの会話を同時に流し、同じ名前のbotが何体も同時に動いて、作業の置き場と結果が混ざらず、同名5体の記憶の追記が全部残ること。マネージャーの下のbotも含む |
| `bun run check:queue` | 上限を2にして2つの会話から6件を頼むと、合計が上限を超えず、全部が終わり、記憶の追記が全部残ること |
| `bun run check:worktree` | 同じPRの番号を受けた2体のverifierが別々の名前でworktreeを作り、終わると消えること |
| `bun run check:guard` | publicのリポジトリが作られず、publicへのpushと定義の置き場への書き込みをhookが止めること。読むだけのbotのファイル、git push、gh、担当の台帳への書き込みをhookが止めること。担当を外す操作と、決まりに無いbotの台帳の操作をhookが止めること。合格の無いマージ、ほかのbotからのマージ、他人のリポジトリとmainへのpush、強制のpush、ほかのownerのリポジトリの作成をhookが止めること |
| `bun run check:confine` | 本物のbotが、worktreeの`CLAUDE.md`を`;`やパイプを含む文で読んでコミットでき、新しいプロジェクトの最初のコミットもできること。指示の置き場は、変数で隠してもOSが止めること。Claude Codeの版を上げたときにも流す |
| `bun run check:approvals` | サーバーを同じ`COS_HOME`で3回立て、verifierの合格が立て直した後も残り、不合格で取り消した合格が戻らないこと。botが控えの置き場を指すとhookが止めること |
| `bun run check:limits` | 時間、ターン数、止めるボタンで返事とbotが止まり、Claude Codeのプロセスが残らないこと |
| `bun test test/update*.test.ts` | 作り物のoriginで、早送り、見送り、確認の失敗、巻き戻し、後回し、待つ側の差分でコードを動かさないこと。launchdは差し替える |
| `.claude/skills/verify-cos/` | 画面を通した確かめ |
