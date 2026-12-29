# cos

Claude CodeベースのChief of Staff（CoS）です。Webのチャットで入口の1体に頼むと、CoSが定義済みのbotから合う1体を選んで仕事を渡し、結果をまとめて返します。独立した仕事は分けて同時に進め、終わったものから返します。botが動いている間も、続けて話しかけられます。botの名前を言う必要はありません。数回のコマンドで終わる手元の操作（gitの設定、ファイルの移動など）は、CoSが自分で打ちます。botの知らせだけで始まった返事では打ちません。合うbotがいなければ、CoSは聞き返さずに`bot-maker`にbotを作らせて、仕事を続けます。

サーバーは自分のMacで動き、手元のClaude Codeを使います。会話、botの記憶、追加したbotの定義は手元にだけ残ります。

## 動かす

要る物は次の3つです。

- [Bun](https://bun.sh)（1.4.4で確かめた）
- ログインしたClaude Code（2.1.358とAgent SDK 0.3.358で確かめた）。サブスクリプションで動かします。API鍵では動かしません
- GitHubにログインした`gh`と`git`（GitHubを扱うbotだけが使う）

```sh
git clone https://github.com/konaito/cos.git
cd cos
bun install
bun run start
```

`http://127.0.0.1:4517`を開きます。止めるときはCtrl+Cを押します。待ち受けは127.0.0.1だけです。ポートは`COS_PORT`で変えられます。

確かめたのはmacOSだけです。

## 書きかけの文

送っていない入力欄の文は、会話ごと（新しい会話の画面を含む）に残ります。別の会話に移って戻っても、ページを再読み込みしても消えません。置き場はブラウザの保存領域（localStorage）なので、ほかのブラウザや別の宛先で開いた画面とは分かれます。最後に書き換えてから7日で捨てます（`src/web/model/drafts.ts`の`DRAFT_TTL_MS`）。添えた画像は残りません。

## 返事の中のbotの名前

CoSの返事の文にあるbotの名前は色が付き、ホバーするか、キーボードで移るか、押すと、役割が出ます。役割は定義の`description`の最初の1文（長ければ120字まで）です。入口の`cos`と、読み込めない定義には付きません。コード、URL、リンク、ファイルのパスの中にも付きません。

ハイフンか下線でつないだ名前（`dev-manager`など）は、どこにあっても付きます。それ以外の名前（`progress`など）は普通の語と重なるので、直後が「に」「へ」「が」「は」「も」「を」「と」「から」「の報告」「の返事」「の回答」「の調査」「の結果」「bot」「ボット」のときと、直前が「bot」「botの」のときだけ付きます。直前が英単語のとき（`in progress が`など）は、直後の語では付きません。文の意味は見ないので、外れることがあります。条件は`src/web/lib/remarkBotNames.ts`にあります。

## 会話の題

会話の一覧の題は、返事の後に、何の話かを短い日本語で付けます。最初の文を送った直後は、その文の冒頭が出ます。挨拶だけで中身が分からないうちは冒頭のままで、次の返事の後にもう一度試します。一度付いた題は変わりません。この版より前の会話は、次に文を送って返事が終わったときに付け直します。題を作る呼び出しは、利用枠を少し使います。作り方は`docs/design.md`の「会話の題」にあります。

## 対応待ち

終わったのに次の手が打たれていない物（失敗や中断、PRになっていない変更、未マージのPR、まだ読んでいない完了）は、画面の右上に数が出ます。片付くか「対応済みにする」を押すまで消えません。「対応済みにする」は、一覧の行と、対応待ちのある会話を開いたときの右上の数の左にあります。右上のボタンは、開いている会話の分をまとめて消します。まだ読んでいない完了だけは、手で消すのではなく、その会話の末尾を画面で見るか、次の文を送ると消えます。条件は`docs/states.md`にあります。

## 画像とファイルのパス

- 画像は、入力欄への貼り付けか、会話の画面へのドロップで添えます。PNG、JPEG、GIF、WebPで、1通に5枚までです。長い辺が2000pxか3.75MBを超える画像は、画面が縮めてから送ります（GIFは縮めずに断ります）
- ファイルやディレクトリのパスは、ドロップでは入りません。ブラウザが、ドロップしたファイルの場所を画面に渡さないためです。Finderで選んで`option+command+C`を押すとパス名を写せるので、入力欄に貼ります
- 画面だけが新しくサーバーが古いときは、画像つきの送信を止めて理由を出します。文と画像は入力欄に残るので、サーバーが更新されてから送り直します
- 返事やbotの報告にある画像の絶対パスは、画面に画像で出ます。出るのは`~/.cos/space/work/`の下のPNG、JPEG、GIF、WebP、SVGだけです
- 添えた画像が届くのはCoSだけです。botへの依頼は文だけなので、画像の中身はCoSが文にして渡します

## 設定

設定が無くても、会話とbotは動きます。どのbotも、手元で`claude --dangerously-skip-permissions`を動かしたときと同じことができます（[知っておくこと](#知っておくこと)）。開発のbotがGitHubに書くには、持ち主が誰かを設定に書きます。

`config.example.json`を`~/.cos/config.json`に写して直します。次の1通から効くのは`bots`だけで、ほかの項目はサーバーを立て直すと効きます。

| 項目 | 意味 |
| --- | --- |
| `github.owner` | 自分のGitHubのログイン名。開発のbotに、書き込む相手として伝える。柵を掛けたbotは、この持ち主のリポジトリにしか書けない |
| `github.commitEmail` | コミットとマージの名義にする、GitHubのnoreplyのメールアドレス |
| `github.trusted` | 自分のほかに、柵を掛けたbotにissueやPRの文を読ませてよい人 |
| `github.ownRepos` | このCoS自身のリポジトリ。書かなければcheckoutのoriginから引く |
| `github.privatePatterns` | publicのリポジトリに出してはいけない文字列の正規表現 |
| `projectsDir` | リポジトリの置き場。既定は`~/.cos/projects` |
| `bots.<名前>.access` | そのbotを狭める指定（下の表）。書かないか`write`なら、制限なし |
| `bots.<名前>.notes` | そのbotにだけ渡す追記 |
| `bots.<名前>.scripts` | 読むだけのbotに動かしてよいスクリプトの絶対パス |
| `cam` | 複数のアカウントを使い分ける[cam](https://github.com/konaito/ClaudeAccountManager)の置き場 |
| `tracker` | issueの担当を取るCLI。`docs/design.md`の「仕事の担当」 |
| `bashGuard` | 自分のPreToolUse hookをbotのBashにも掛けるときの、スクリプトのパス |
| `service` | 常駐と自動の更新。`docs/service.md` |

`bots.<名前>.access`で、特定のbotだけを狭められます。標準のbotにも効きます。

| 値 | そのbotができること |
| --- | --- |
| 書かない、`write` | 制限なし |
| `read` | ファイルを読む、Web、読むだけのBash。書けるのは自分の記憶だけ |
| `none` | ファイルを読むことだけ |
| `fenced` | 定義の役に合わせた柵（`docs/design.md`の「柵」） |

`read`、`none`、`fenced`にしたbotは、利用者の設定、スキル、plugin、MCPサーバーを読みません。使える利用者のスキルは、botの定義の`skills`に名前がある物だけです。researcherも同じです。

## 制限の無いbotでも止まること

| 止めること | 通し方 |
| --- | --- |
| 権限の設定（`config.json`の`bots`、`bashGuard`、`github`、`tracker`と、Claude Codeのsettingsのhookと`permissions`）、動いているCoSの定義とコードの書き換え、合格の控えの署名の鍵の読み書き | 定義やコードはworktreeで直してPRにする。`config.json`のほかの項目はbotが直せる。botを足すのは`bot-maker`の`add_bot` |
| researcherの書き込みとコマンドの実行（自分の記憶は書ける） | 通さない |
| publicのリポジトリの作成とpublicへの変更、外のサービスやリポジトリのデータの削除、本番へのデプロイ | 画面に出る「許可待ち」を持ち主が押す。1回で、その操作1回分だけ |

「許可待ち」は、サーバーのMacのSafari、Chromeなどか、CoSのアプリで開いた画面からだけ押せます。コマンドの形で見るので、スクリプトの中や変数に隠した操作は止まりません。

## モデルとeffortを選ぶ

入力欄の下で、CoSのモデルとeffortを選べます。全部の会話で共通で、次の返事から使います。botのモデルは変わりません。選ばなければ、`sonnet`（`COS_MODEL`と`COS_EFFORT`で変えられる）で動きます。

## botを足す

botの定義は、Claude Codeの[subagent](https://code.claude.com/docs/en/sub-agents.md)のファイルです。置き場は2つあります。

| 置き場 | 中身 |
| --- | --- |
| `.claude/agents/*.md` | 標準のbot。このリポジトリのgitで管理する |
| `.claude/agents/local/*.md` | 自分で足したbot。このリポジトリのgitには入らない |

足し方は3つです。サーバーの立て直しは要りません。

- 合うbotが無い仕事を頼む。CoSが`bot-maker`に作らせ、試してから、できたbotに仕事を渡す
- チャットで「俳句を書くbotを作って」と頼む。直すときも「あのbotを直して」と頼む
- `.claude/agents/local/<名前>.md`を自分で置く。次の1通から呼べる

足したbotも制限なしで動きます。定義の`tools`と`disallowedTools`は、設定で狭めたbotにだけ効きます。

標準のbotと同じ`name`のbotは足せません。手で置くと、CoSは依頼を始めずに、重なっているファイルを画面に出します。

`local/`の変更は、サーバーが手元のgit（remoteなし）に残します。`.claude/agents/local/`で`git log`を打つと読めます。

`git clean -fdx`では、`local/`は消えません。中に別のgitがあるためです。`-ffdx`と、`f`を2つ重ねると消えます。gitが無い環境では履歴が残らず、`-fdx`でも消えます。

## 標準のbot

| bot | 仕事 |
| --- | --- |
| dev-manager | 自分のリポジトリの修正や追加と、新しいプロジェクトの立ち上げを受け持つ。コードは下の2体に渡し、検証に通ったPRをマージする |
| implementer | worktreeでコードを書き、試験を流し、PRを出す |
| verifier | PRの差分を読み、足りない試験を流して、合格か不合格かを返す |
| progress | 自分のプロジェクトと仕事の進み具合を、手元とGitHubから読んで答える |
| researcher | Webを調べて、出典つきのまとめを返す |
| skill-publisher | 渡された本文をAgent Skillにして、privateのGitHubリポジトリに上げる |
| bot-maker | botの定義を作り、小さな仕事で試し、直し、頼まれたら消す。標準のbotは直さず、消さない |

implementerとverifierは、CoSからではなくdev-managerから呼ばれます。PRで止める依頼ならマージしません。CoS自身のリポジトリのPRも、触ったファイルで分けず、ほかのリポジトリと同じ条件でマージします。botはサーバーのコードと自分の定義も変えられます。[設計](docs/design.md)の「CoS自身のリポジトリ」を読んでください。

## 知っておくこと

botは確認の画面を出さずに動き、既定では制限がありません。手元のファイル、認証情報、利用者のスキル（`gog`など）、MCPサーバー、外のサービスに、持ち主と同じように届きます。Webやissueに仕込まれた指示に従ってしまうと、情報を外に送る、ファイルを消す、PRをマージする、といったことまでできます。[制限の無いbotでも止まること](#制限の無いbotでも止まること)のほかに防いでいるのは、指示の文だけです。心配なbotは、設定で狭めてください。cosが残している違いは次のとおりです。

- 入口のCoSは、botを立てて扱う道具のほかは、持ち主の文が届いた返事で使う`Bash`と`Read`だけを持つ。CoSには柵も掛かる
- 組み込みの`Agent`は使わない。botを立てるのはマネージャーだけ
- 番が終わるとプロセスを終えるので、Bashの背後の実行は使わない
- API鍵の環境変数は引き継がない（従量課金を避ける）
- 利用者の設定のhookと`deny`は、制限の無いbotにそのまま効く

詳しくは`docs/design.md`の「柵」にあります。

## 更新を反映する

macOSの常駐で動かすと、mainにマージされた版が自動で反映されます。動いている返事とbotは、更新の間だけ止まり、続きから自動で動きます。最初に一度だけ、checkoutで次を打ちます。サーバーを入れ直すので、botが動いていないときに打ちます。`bun run start`で動かしていれば、先にCtrl+Cで止めます。

```sh
git pull && bun install && bun run build && bun run service install server && bun run service install update
```

- 更新役は1分ごとに`origin/main`を見ます。別の場所で依存の導入、型検査、試験、ビルドを通してから、checkoutを早送りし、起こし直します。起動できなければ前の版に戻します
- 手が空くのを10分まで待ち、空かなければ、動いている返事とbotを道具の区切りで止めて入れ替えます。その間に送った文は残り、ふつうは1分ほどで始まります
- `main`へのマージを、反映の許可とみなします。botの定義、柵のコード、`scripts`、依存も、マージすると反映されます。防げなくなることは`docs/design.md`の「自動の更新と柵」にあります
- botが自分でマージできる検証の台本に、読み込むだけでコマンドが動く書き方が入ったときだけ、画面に出るコマンド（`bun run updater approve <コミット>`）をターミナルで打つまで待ちます
- checkoutに未コミットの変更がある、mainでない、早送りできないときは、何も変えずに画面で知らせます。checkoutはmainのまま、変更を置かずに使います
- `bun run start`で手で立てたサーバーは、自動では更新しません。画面（`src/web`）だけの変更なら`git pull`と`bun run build`をしてページを再読み込みし、サーバー（`src/server`、`src/shared`）の変更は立て直します
- 開いたままの画面は、ページを再読み込みするまで前の版です

## macOSのアプリで開く

CoSの画面だけを1つの窓に出すアプリを、`mac/`から作れます。タブやアドレスバーはありません。描画にはmacOSのWebKitを使うので、アプリは約0.2MBです。Xcodeのコマンドラインツール（`swiftc`）が要ります。

```sh
bun run build:mac            # dist/mac/CoS.app を作る
bun run build:mac --install  # 作って /Applications に入れる
```

| 環境変数 | 意味 |
| --- | --- |
| `COS_APP_URL` | 開く先。既定は`http://127.0.0.1:4517`（ポートは`COS_PORT`に合わせる） |
| `COS_APP_SIGN` | 署名に使う証明書の名前かハッシュ。無ければad-hocで署名する |

入れた後に開く先を変えるときは、`defaults write local.cos.mac url http://127.0.0.1:4600`を打って、アプリを開き直します。`defaults delete local.cos.mac url`で元に戻ります。

CoSの外へのリンクは、既定のブラウザで開きます。窓を閉じると、アプリも終わります。

`mac/check.sh <URL>`は、送信、貼り付け、変換の確定、再読み込み、プロセスの停止からの復帰を、窓を前に出さずに確かめます。文を送るので、verify-cosの`launch`が立てた検証用のサーバーのURLを渡します。

## 確かめる

```sh
bun run typecheck
bun test
bun run talk "BunのSQLiteの使い方を調べて"
bun run routing production
```

`talk`は画面なしで会話を流します。`routing production`は、CoSが依頼ごとにどのbotを選ぶかを見ます。この2つはClaude Codeを呼ぶので、利用枠を使います。ほかの確かめ方は`docs/design.md`にあります。

## 文書

- 決まり: `CLAUDE.md`
- 設計: `docs/design.md`
- 常駐と自動の更新: `docs/service.md`

ライセンスはMITです。`src/web/components`には、ほかのMITの部品を写したものがあります。元の表示は、同じ場所の`LICENSE`にあります。
