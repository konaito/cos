---
name: verify-cos
description: CoS（Chief of Staff）のWebチャットの画面を、ブラウザで実際に操作して確かめる。src/web、src/shared/protocol.ts、画面が読むAPIを変えたとき、会話、待ちの文、委譲のカード、botの停止、利用上限の表示、botの一覧の動きを証拠つきで示したいときに使う。本物のclaudeは呼ばず、一時ディレクトリの記録と偽のclaudeで通す。
---

# verify-cos

CoSの画面を、利用者と同じ操作で通して証拠を残す台本。サーバーは本物（`src/server/index.ts`）を動かし、claudeの起動コマンドだけを偽物に差し替える。利用枠は使わない。

確かめる範囲は画面までにしている。本物のbotを動かす受け入れの確認は、この台本には入っていない。

操作はすべて1本のスクリプトで行う。リポジトリのルートで打つ。

```sh
V=.claude/skills/verify-cos/scripts/cos-verify.ts
bun $V run bots chat
```

`run`には、変えた所に当たる機能だけを渡す。機能の一覧と手順は[features/README.md](features/README.md)にある。

全部を流す`all`は、PRを検証する人が、1つのPRにつき1回まで流す。変更が画面全体に及ぶときや、当たる機能を絞れないときに使う。実装した人は流さない。CoSの実装のbotも`all`は渡さない。

## Run

```sh
bun $V run <機能…>
bun $V wait
```

`run`は、ビルドを1回だけして、機能ごとに別のサーバーとブラウザを立て、4つまで並べて流す。機能ごとに`launch`、`doctor`、`drive`、`cleanup`を済ませるので、ほかに打つ物は無い。Macがスリープしないように、自分で`caffeinate`を立てる。

台本は呼んだコマンドから切り離されて流れる。Bashの1回の上限（10分）で切れないように、`run`は9分たつと`wait: まだ流れている`と出して終わる。そのときは流し直さずに`wait`を打つ。Bashのtimeoutは600000にする。短いtimeoutで`run`が切れても台本は流れ続けるので、`wait`で続きを待てる。

| 終了コード | 意味 |
| --- | --- |
| 0 | 全部通った |
| 1 | 外れた判定があるか、途中で止まった |
| 3 | まだ流れている。`wait`を打つ |

`run`と`wait`は、外れた判定、やり直し、`TIME`（機能ごとの所要時間）と最後のまとめだけを出す。通った判定も含む全部の出力は、証拠の置き場の`run.log`に残る。途中でやめるときは`cleanup`を流す。

同時に流れる機能の数は、同じMacの全部のworktreeを合わせて6つまでにしている。空きが無い間は、空くのを待ってから始める。

1つの機能を直しながら何度も流すときは、下の`launch`、`drive`、`cleanup`を自分で打つ。サーバーを立てたままにできる。`launch`、`doctor`、`drive`、`cleanup`は、1つのサーバーを相手にする。

## Launch

```sh
caffeinate -i bun .claude/skills/verify-cos/scripts/cos-verify.ts launch
```

`launch`は次の順に進む。

1. `bun run build`で画面を`dist/web`に出す
2. 一時ディレクトリ`/tmp/cos-verify/<checkoutのパスのハッシュ>/`を作り直す
3. `home/`に検証用の会話9本とbotの記憶を作る。`test/fixtures/sdk-*.jsonl`を本物の`MessageReducer`に通して作るので、イベントの形はサーバーが保存するものと同じになる
4. 本体のcheckoutに`artifacts/ui-fixture-home`があれば、その会話と記憶も写す。無くても進む
5. `cam/bin/fake`に偽のclaudeの起動コマンドを置く。会話の記録は一時ディレクトリの`claude/projects/`に書き、サーバーもそこを読む
6. `agents-root/.claude/agents/`に、リポジトリの標準のbotの定義（`local/`は除く）と検証用の定義10個を写す
7. 空いているポートを選び、`COS_HOME`、`COS_SPACE`、`COS_AGENTS_ROOT`、`CAM_HOME`、`COS_PROFILE=fake`を一時ディレクトリに向けてサーバーを起動する

使える状態の判定は、`GET /api/state`の`space`が一時ディレクトリを指すことで行う。URL、pid、証拠の置き場は標準出力と`state.json`に出る。

同じcheckoutで前の検証のサーバーが動いている間は、`launch`は断る。先に`cleanup`を流す。別のworktreeの検証とは、一時ディレクトリもポートも分かれるので同時に動かせる。

## Doctor

```sh
bun .claude/skills/verify-cos/scripts/cos-verify.ts doctor
```

読むだけの確認で、1つでも外れると終了コード1を返す。動きがおかしいときは最初にこれを流す。

- サーバーのpidが生きていて、コマンドが`src/server/index.ts`である
- ポートを聞いているのが、そのpidである
- `/api/state`の作業場所とbotの定義の置き場が、一時ディレクトリの中である
- claudeの起動コマンドが一時ディレクトリの偽物で、サーバーの環境（`ps eww`で読む`CAM_HOME`と`COS_PROFILE`）がそれを指している
- 配っている`index.html`が、このcheckoutの`dist/web/index.html`と同じである
- 検証用の会話が入っている
- `agent-browser`が使える

`drive`も、送信の前に上の3つ（pid、ポート、偽の起動コマンド）を確かめ、確かめられなければ何も送らずに止まる。

## Drive

```sh
caffeinate -i bun .claude/skills/verify-cos/scripts/cos-verify.ts drive <chat|commands|delegation|limits|bots|running|pipeline|records|retry|open|scroll|connection|attention|sending|ack|search|launcher|shortcuts|settings|screen>
```

`scroll`は、広い画面の`scroll-wide`と狭い画面の`scroll-narrow`をまとめた名前。片方だけも渡せる。機能を渡さない`drive`は、使い方を出して終わる。

ブラウザは`agent-browser`を、`launch`ごとに新しいセッション名で使う。判定は画面の文言ではなく、次のdata属性とAPIの返事、保存された記録（`home/conversations/<id>.jsonl`）を突き合わせて行う。

| 見るもの | セレクタ |
| --- | --- |
| 会話の根と状態 | `[data-conversation-id][data-run-status][data-loaded]` |
| 発言 | `[data-role="user"]`、`[data-role="assistant"]`。CoSの文は`[data-slot="aui_assistant-message-content"] > .aui-md` |
| エラーの返事のやり直し | `[data-part="run-notice"] [data-testid="retry-run"]`。いちばん後の返事がエラーのときだけ出る。始めた返事の考え中は`[data-part="run-activity"]` |
| 入力、送信、返事を止める、新しい会話 | `[data-testid="composer-input"]`、`composer-send`、`stop`、`new-conversation` |
| 動いているbotの数 | 会話の根の`data-running-jobs`。`data-run-status`はCoSの返事だけの状態で、botが動いていても`done`になる |
| 待ちの文 | `[data-queued-message="<messageId>"]`。中に`[data-testid="edit-queued"]`と`[data-testid="cancel-queued"]`。サーバーの記録がまだ届いていない行は`data-sending`、添えた画像は`[data-part="queued-images"]` |
| 送信中の発言 | `[data-role="user"][data-sending]`と`[data-part="sending"]` |
| botを止める | 右のバーのカードの`[data-testid="stop-job"]`、会話の`[data-testid="stop-all"]` |
| botへの追加の指示 | 開いたカードの`[data-part="job-message"]` |
| ターミナルで続けるコマンドを写す | `[data-testid="copy-resume"][data-resume-target][data-copied]`。`data-resume-target`は、会話が`cos`、カードがjobのID |
| Claude Codeの記録の状態 | 会話の根の`data-session-state`。使えないときは`[data-part="session-notice"][data-session-state][data-session-id]`と、`[data-testid="start-new"]`か`[data-testid="reload-session"]` |
| 送信、取り消し、停止の失敗 | `[data-part="send-error"]` |
| 委譲のカード | `[data-job-id][data-bot-id][data-job-status][data-step-count]` |
| 稼働のカードの置き場 | 右のバーの中の`[data-part="job-list"]`。動いている仕事が上で、その中と残りは新しい仕事が上。会話の中（`[data-conversation-id]`の下）には無い。閉じたバーの中身は`hidden`のまま残る |
| 閉じたカードの中 | 動いている間は`[data-part="live"]` |
| アクティビティの開閉 | `[data-testid="toggle-bot-bar"][aria-expanded][data-running-count]`。開いている会話にbotの仕事があるときにある。動いていなければ数は0 |
| アクティビティ（右のバー） | `[data-part="bot-bar"]`。閉じている間は`hidden`。中身は稼働のカードだけで、実行中は`[data-job-status="running"]` |
| 動いているbotの数の丸 | `[data-part="running-ring"][data-running-count]`。会話の一覧の行の中に出る。0は、CoSだけが動いていることを表す |
| 開いたカードの中 | `[data-part="prompt"]`、`[data-part="transcript"]`、`[data-part="reply"]`、`[data-tool-id]` |
| コマンドやパスの1行の箱 | `[data-part="scroll-line"]` |
| 終わり方の表示 | `[data-part="run-notice"][data-status]`、途中で切れた記録は`data-interrupted="true"` |
| サーバーとの切断 | 「CoS」の横（サイドバーが閉じていれば header）の`[data-part="connection-problem"][data-problem]`と、会話の根の`data-connection` |
| 会話が届くのを待つ表示 | `[data-part="waiting"][data-filled]`。`data-filled="true"`は、前の中身を出したまま続きを待っている |
| 道具の全文の読み込み | `[data-tool-id][data-tool-detail]`（`ready`、`loading`、`failed`）。失敗すると`[data-testid="retry-tool-detail"]`が出る |
| 利用上限 | `[data-testid="limit-banner"][data-resets-at][data-expired][data-source]` |
| 会話の一覧 | `[data-conversation-link]`。対応待ちの印は`[data-attention-mark]` |
| 対応待ち | `[data-testid="attention-button"][data-count][data-top][data-running-bots][data-unsure]`、種類ごとの数は`[data-attention-count]` |
| 対応待ちの一覧 | `[data-part="attention-panel"]`、`[data-attention-item][data-attention-kind][data-check]`、`[data-testid="attention-ack"]` |
| 開いている会話を対応済みにする（見出し） | `[data-testid="attention-ack-here"][data-count]`、失敗は`[data-part="attention-ack-here-error"]` |
| botの一覧の行 | `[data-bot-name][data-loadable][data-entrance][data-job-count][data-memory-file-count]` |
| botの詳細 | `[data-part="definition"]`、`[data-memory-file]`、`[data-part="jobs"] [data-job-id]` |
| 設定 | `[data-page="settings"]`、`[data-setting="<キー>"]`、同時に動く数は`[data-setting="maxBots"][data-file][data-running][data-pending]`、botの権限は`[data-permission][data-access][data-fenced]`、保存は`[data-testid="save-settings"]`、結果は`[data-part="settings-saved"]`と`[data-part="settings-error"]` |
| 画面の更新 | `[data-part="update-status"][data-status="screen"]`、失う物は`[data-loses]`、読み直しは`[data-testid="reload-screen"]`、添付の準備中は会話の根の`data-preparing` |

偽のclaude（`scripts/fake-claude.ts`）は、送った文に含まれる語で返事を変える。

| 送る文に含む語 | 起きること |
| --- | --- |
| `三段` | 3段の入れ子（`deep-director`、`deep-manager`、`deep-worker`）を立てる。末端はファイルを作り、コマンドを25回打ち、追加の指示を受ける。約45秒動く |
| `マネージャー` | マネージャーを立て、その下でワーカー2体が同時に動いて終わる |
| `同時` | 別々のbotを2体立てる |
| `3体` | `char-counter`を3体立てる。1体は約45秒動く |
| `止められる` | 居ないbotを立てようとして断られ、失敗した操作が1つ出る |
| `失敗する` | 立てたbotがエラーで終わり、失敗したカードが出る |
| `出荷して <置き場>` で始まる | botが`<置き場>/demo.wt/fix`のworktreeを作り、PRを出した形の記録を残す |
| `上限` | 利用上限で終わる。戻る時刻は送信の37分後になる |
| `切れる` | コマンドを1回打った後、APIに届かないエラーで終わる。「もう一度試す」を押すと、3秒後に続きを書いて終わる |
| `ずっと切れる` | 同じエラーで終わり、やり直しても同じエラーになる |
| `大勢` | `char-counter`を12体、少しずつ立てる。全部終わるまで約45秒かかる |
| `長いコマンド` | `char-counter`が、改行を含む長いコマンドと短いコマンド2つを、8秒ずつかけて打つ |
| `伝えて` | 最初に立てたbotへ、追加の指示を送る |
| `道具` | 道具を6回使う。途中で送った文は、道具の区切りで読まれる |
| `ゆっくり` | 道具を使わずに長い文を少しずつ書く。途中で送った文は、返事が終わるまで待ちに残る |
| `長文` | 画面の高さを超える長い返事を少しずつ書く |
| `コマンド例` | シェルのコードブロックを並べて返す。動かせる物と、ボタンが出ない物がある |
| `題の確かめ` | 返事の後の題を作る呼び出しに「偽の題」を返す。この語が無い会話には`NONE`を返し、題は変わらない |
| 上のどれも含まない | 短い文を少しずつ書いて終わる |

botが終わると、サーバーが知らせを渡し、CoSはまとめの返事を1つ書く。

1件でも外れると`drive`は終了コード1を返し、外れた機能の画面を`<機能>-99-failed.png`に撮る。

## Evidence

証拠は本体のcheckoutの`artifacts/verify/<launchの日時>/`に置く。worktreeを消しても残る。

- `<機能>-<番号>-<名前>.png` 操作の途中と終わりの画面
- `report.json` 判定の一覧。機能、手順、通ったか、画面の値と期待した値を持つ。`took`に機能ごとの所要時間が残る
- `server.log`、`fake-claude.log` `cleanup`のときに一時ディレクトリから写す

`run`では、画面とログは`<機能>/`の下に機能ごとに分かれ、全部をまとめた`report.json`と`run.log`が上に置かれる。

証拠として数えるのは次のものにする。

- 利用者と同じ道で操作したもの。画面のボタンと入力欄を使い、APIを直接叩いて状態を作らない。記録を先に置くのは、過去の会話を読む確認だけにする
- 操作と、その結果の状態の両方。送信なら、流れている途中の画面と、終わった後の画面を残す
- 画面の外の結果。送信と停止は、保存された記録とAPIの返事でも確かめる
- 通信の宛先。各機能の最後に、ページが読み込んだURLがすべて検証のサーバーであることを確かめる

偽物に差し替えているのはclaudeの起動コマンドだけである。サーバー、記録の保存、SSE、画面は本物を通る。

## Cleanup

```sh
bun .claude/skills/verify-cos/scripts/cos-verify.ts cleanup
```

`launch`が記録したサーバーのpidのコマンドを確かめてから、そのpidだけを止める。ブラウザのセッションを閉じ、一時ディレクトリを消す。プロセス名やポートで止めることはしない。証拠の置き場は消さず、残ったファイルの数を出す。

`drive`が外れたときも`cleanup`を流す。`run`は外れても自分で片付ける。`run`が途中で止まったときの`cleanup`は、流れている台本と、機能ごとのサーバーを全部止める。

## Helpers

| ファイル | 役目 |
| --- | --- |
| `scripts/cos-verify.ts` | `run`、`wait`、`all`、`launch`、`doctor`、`drive`、`cleanup`を持つ入口 |
| `scripts/features/<機能>.ts` | 機能ごとの操作と判定。場面ごとの関数に分けてある |
| `scripts/lib/background.ts` | `run`と`wait`。台本の切り離し、機能ごとのサーバー、同時に流す数 |
| `scripts/lib/drive.ts` | 機能の一覧と流す順、やり直し。機能を足すときは、ここの`DRIVERS`に足す |
| `scripts/lib/report.ts` | `report.json`を書く、機能ごとの報告をまとめる |
| `scripts/lib/run.ts` | 送信、会話の作成、待ち合わせなど、どの機能でも使う操作と、判定の記録 |
| `scripts/lib/page.ts` | 2つ以上の機能が使うセレクタと、画面の状態を読む式 |
| `scripts/lib/browser.ts` | `agent-browser`の呼び出しと、画面を読む式に返り値の型を付ける`probe` |
| `scripts/lib/launch.ts`、`scripts/lib/doctor.ts` | 検証のサーバーを立てて片付ける操作と、読むだけの確認 |
| `scripts/lib/server.ts`、`scripts/lib/place.ts` | サーバーの起動と立て直し、APIと記録の読み取り、一時ディレクトリの場所と`state.json` |
| `scripts/lib/images.ts`、`scripts/lib/network.ts`、`scripts/lib/process.ts` | 画像の会話を開く操作、インターフェースの変化の見張り、プロセスの起動と停止 |
| `scripts/seed.ts` | 検証用の会話と記憶を作る。`scripts/lib/launch.ts`が呼ぶ |
| `scripts/heavy.ts` | 道具の出力が大半を占める、約1.2MBの作り物の会話 |
| `scripts/slow-route.ts` | 帯域と遅延を絞り、返事を止める、遅らせる、落とす口。遅い経路の代わりに使う |
| `scripts/measure-open.ts` | 会話を開く時間と受け取る量を、変更の前と後のcheckoutで交互に測る。使い方はファイルの先頭にある |
| `scripts/fake-claude.ts` | 偽のclaude。CoSもbotも1体ごとに別のプロセスで立ち、`--agent`で役を決める。サーバーのMCPの道具とhookを、本物と同じ`control_request`で呼ぶ。会話の記録を本物と同じ形で書き、`-p`ではターミナルでの1通として答える |
| `seed/agents/*.md` | 検証用のbotの定義。`no-description.md`は読み込まれない定義の見本 |
| `scripts/tsconfig.json` | 台本の型検査に使う |

台本を直したら型検査を通す。

```sh
bunx tsc --noEmit -p .claude/skills/verify-cos/scripts
```

変えられる環境変数は次の7つ。

| 変数 | 既定 | 意味 |
| --- | --- | --- |
| `COS_VERIFY_RUN` | `/tmp/cos-verify/<ハッシュ>` | 一時ディレクトリ。`/tmp`か`$TMPDIR`の下で、`..`もシンボリックリンクも通らないパスだけを指定できる（`/tmp`と`/var`自体のリンクは除く）。ほかを指すと、`run`、`launch`、`cleanup`は理由を出して、何も消さず作らずに止まる（サーバーが検証用のブラウザを通すのは、この中に置いた記録だけ） |
| `COS_VERIFY_EVIDENCE` | 本体のcheckoutの`artifacts/verify` | 証拠の置き場 |
| `COS_VERIFY_RECORDS` | 本体のcheckoutの`artifacts/ui-fixture-home` | 写す本物の記録 |
| `COS_VERIFY_LANES` | `4` | 1回の`run`で同時に流す機能の数 |
| `COS_VERIFY_WEB` | 無し | `open`で配る画面のビルド。直す前の`dist/web`を渡すと、前の画面で同じ判定を流せる |
| `FAKE_CLAUDE_SPEED` | `1` | 偽のclaudeが流す速さの倍率 |
| `COS_VERIFY_CODEX_PATH` | 空 | 検証のサーバーがcodexを探すPATH。空なら実物を起こさない。渡すと利用枠を使うので、手で確かめるときだけにする |

## 気をつけること

- 時間のかかる`launch`と`drive`は`caffeinate -i`で包む（`run`は自分で立てる）。Macがスリープをまたぐと結果が狂う。変な結果が出たら`pmset -g log | grep -E "\s(Sleep|Wake|DarkWake)\s" | tail`を先に見る
- Macのネットワークのインターフェースが増減すると、Chromeは127.0.0.1への通信も`net::ERR_NETWORK_CHANGED`で落とし、その後しばらく通信が詰まることがある。ほかのセッションの仮想マシンが`vmenet`と`bridge`を作るたびに起きる。台本は2段で備えている。ページの読み込み、読み取り、撮影は6回まで間隔を伸ばして試し直す。機能が外れ、その間に`ifconfig -a`のインターフェースかアドレスが変わっていたときは、その機能だけを最初から1回やり直す。どちらも`RETRY`と出し、やり直した機能と外れた手順は`report.json`の`retried`に残る。インターフェースが変わっていないのに外れたときは、やり直さない
- `limits`を流すと、サーバーが利用上限を覚える。その`launch`の間は、どの画面にも利用上限の表示が出る。表示が無いことを見たいときは`cleanup`して立て直す
- 本物の`~/.cos`と`~/.claude`には何も置かない。偽の起動コマンドは一時ディレクトリの中にだけ作る
