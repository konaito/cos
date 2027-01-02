# セッションの外側の状態とエラー

Claude Codeのセッションの外側（サーバー、ディスク、控え、接続、画面）で起こる状態とエラーと、cosの扱いです。SDKのメッセージとresultの種類、APIエラー、利用上限、compact、権限、hook、中断、時間切れ、Crewの返事とbotの制御は、この文書に入りません。

根拠は、この版のコード（`ファイル`の中の関数名）、Agent SDK 0.3.358の型定義（`node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts`）、次の公式の文書です。

- [C] Claude Codeの保存場所 https://code.claude.com/docs/en/claude-directory
- [S] SDKのセッション https://code.claude.com/docs/en/agent-sdk/sessions
- [E] Claude Codeのエラー https://code.claude.com/docs/en/errors
- [N] Nodeのprocessの出来事 https://nodejs.org/api/process.html#process-events
- [H] SSE https://html.spec.whatwg.org/multipage/server-sent-events.html
- [B] beforeunload https://developer.mozilla.org/en-US/docs/Web/API/Window/beforeunload_event

区分は「対応済み（テストあり）」「対応済み（テストなし、理由）」「未対応（理由）」の3つです。テストの`server-*`は`test/server-*.test.ts`です。

## 持ち主への伝え方

会話の控えに、`status: "error"`の`run_finished`を1件足して知らせます（`src/server/events.ts`の`warn`）。返事の失敗と分けるため、`notice`の印を付けます。対応待ちから消える条件は`states.md`にあります。画面には「エラーで停止しました」と理由が出ます。返事の途中なら、その返事が終わってから足します。会話に結び付かない失敗は、サーバーのログと、APIの返す理由で伝えます。

## サーバーの終了、クラッシュ、再起動

| 状態 | 根拠 | 扱い | 区分 |
| --- | --- | --- | --- |
| SIGTERM、SIGINTで終わる | `processes.ts`の`surviveFaults`、[N] | 立てたclaudeにSIGTERMを送って終わる | 対応済み（テストあり: server-process） |
| ターミナルを閉じる（SIGHUP） | 同上。claudeは別の組（`detached: true`）で立つ | 前は扱いが無くclaudeが残った。SIGTERMと同じにした | 対応済み（テストあり: server-process） |
| クラッシュや強制終了でclaudeが残る | `processes.ts`の`stopLeftovers` | 控えのPIDと開始時刻が合う物を、次に立てたときに止める。控えは別名に書いてから替える | 対応済み（テストなし、落ちたサーバーが残したプロセスをテストで作っていない） |
| claudeの控えを書けない、消せない | `processes.ts`の`spawn` | 書けなければそのclaudeを止めて、始めずにエラーにする。消せなくても投げない | 対応済み（テストあり: server-process） |
| 前の分を止める処理が失敗する | `index.ts` | ログに出して立ち上げる | 対応済み（テストなし、`index.ts`は読み込むとサーバーが立つ） |
| claudeの子や孫だけが残る | `stopLeftovers`は控えた親で判断する | 親が先に終わると、組に残った子は止めない | 未対応（組の中身を、使い回されたPIDと見分ける手段が無い） |
| 返事やbotの途中で再起動した | `conversations.ts`の`open`、`crew.ts`の`recover` | 途中の返事とbotを「止まった」と閉じ、待ちの文を続ける | 対応済み（テストあり: records、crew） |
| worktree、稼働の控え、記憶の写しが残る | `botruns.ts`の`recover` | 次に立てたときに片付ける。失敗した分は残して次に試す | 対応済み（テストあり: botruns） |
| 担当が残る | `crewclaims.ts`の`releaseLeftovers` | 会話を開くときに外し直す | 対応済み（テストあり: claims） |
| verifierの合格の控え | `approvals.ts`の`SealedHeads` | 再起動をまたいで残る。壊れていれば、どの合格も使わない | 対応済み（テストあり: approvals） |
| ポートが使われている、起動時の設定が読めない | `index.ts`、`settings.ts`の`readSettings` | 理由を出して起動しない。常駐では`scripts/service/supervise.ts`が再起動し、やめるときに`service.notify`で知らせる | 対応済み（テストなし、前からの扱い。`supervise.ts`はservice.test） |
| 主スレッドやプロセスが7秒以上止まる | `stalls.ts`の`StallWatch` | 長さ、負荷、スワップ、していた処理の種類を残す。スリープは数えない。読み方は`service.md`の「停止の記録」 | 対応済み（テストあり: stall-record） |
| 止まったまま落ちる、強制終了される | `stalls.ts`は次の刻みで書く | その停止は残らない | 未対応（止まっている最中に書くには別のプロセスが要る） |
| 同じ置き場でサーバーを2つ、別のポートで立てる | `index.ts` | 互いの会話を止まったと読むことがある | 未対応（置き場の鍵が要る。使い方に無い） |

## 拾われない例外とPromiseの拒否

| 状態 | 根拠 | 扱い | 区分 |
| --- | --- | --- | --- |
| どこかで投げ落とした例外や拒否 | [N]。Bunは受け手が無いとプロセスを終える | 待ち受けを始めた後は、ログに出して動かし続ける。画面には出ない | 対応済み（テストあり: server-process） |
| 画面1つへのSSEの送信が投げる | `events.ts`の`notify` | その受け手だけを外す。返事は続く | 対応済み（テストあり: server-log） |
| 閉じた流れへのkeep-alive | `sse.ts`の`sse` | 投げずに片付ける | 対応済み（テストなし、閉じた直後の一瞬を再現できない） |
| APIの処理が投げる | `http.ts`の`createFetch` | 理由の入った500を返す | 対応済み（テストあり: server-http） |

## ディスクの書き込み失敗

テストは、置き場を読むだけにして再現しています。実際にディスクをいっぱいにしての確認はしていません。

| 状態 | 根拠 | 扱い | 区分 |
| --- | --- | --- | --- |
| 画面の控え（`.jsonl`）に書けない | `events.ts`の`append` | 投げずに覚えておき、次の書き込みで全部を書き直す。返事の後に知らせる | 対応済み（テストあり: server-log） |
| 会話のJSONに、返事やbotの途中で書けない | `conversationstore.ts`の`save` | 投げずに覚えておき、次の書き込みで書く。知らせる。書けた後にまた失敗したら、もう一度知らせる | 対応済み（テストあり: server-conversations） |
| 上の2つが書けないまま、サーバーが止まる | 同上 | その間の分は欠けることがある | 未対応（書ける場所が無い。知らせの文で伝える） |
| 文を受けるときに書けない（画像とファイルを含む） | `conversations.ts`の`send` | 受けずに理由を返す。文は入力欄に戻る。同じIDの受け付け済みの文は、受け付けたと返す | 対応済み（テストあり: server-conversations） |
| モデルの選択を書けない | `routes.ts`の`chooseModel` | 理由を返す | 対応済み（テストなし、理由の文だけの変更） |
| 担当の控えを書けない | `claims.ts`の`persist`は`conversationstore.ts`の`save`に行く | メモリに持って続ける。落ちると外し直せない担当が残りうる | 未対応（上と同じ。知らせは出る） |
| 記憶のまとめ、稼働の控え、合格の控えを書けない | `botruns.ts`の`#settle`、`approvals.ts`の`update` | 残して次に試す。合格は捨てる側にする | 対応済み（テストあり: botruns、approvals） |
| Claude Codeがディスク不足で記録を書けない | 型`SDKSessionWritesLostMessage`、[E] could-not-save-because-the-disk-is-full | SDKのメッセージの扱いは、この文書の範囲の外 | 未対応（`reducer.ts`の担当） |

## 控え、記録、設定の破損と書きかけ

| 状態 | 根拠 | 扱い | 区分 |
| --- | --- | --- | --- |
| 会話のJSONが壊れている、形が違う | `conversationstore.ts`の`read`、`#restore` | 前は一覧、botの一覧、起動時の再開が全部止まった。画面の控えから作り直し、元は`.damaged-<時刻>`に残して知らせる。作り直しを書けなければ元の`.json`も残り、立て直した後にもう一度作り直す | 対応済み（テストあり: server-conversations） |
| 作り直したJSONに戻らない物 | 控えにbotのセッションと担当が無い | botの続きと担当は引き継げない。知らせの文で伝える | 未対応（元の情報が無い） |
| 会話のJSONを開けない（権限など） | `conversations.ts`の`list` | その会話だけ「読めない会話」と出す。ほかは動く | 対応済み（テストあり: server-conversations） |
| 会話のJSONの書きかけ | `conversationstore.ts`の`write` | 別名に書いてから替える | 対応済み（テストなし、書き込みの途中で落とせない） |
| 控えの最後の行が書きかけ | `events.ts`の`append` | 改行を入れてから足し、次の1件を道連れにしない | 対応済み（テストあり: server-log） |
| 控えに出来事の形でない行がある | `events.ts`の`parse` | 捨てて、壊れていると扱う。書き直すときは、元を`.damaged-<時刻>`に残す | 対応済み（テストあり: server-log） |
| セッションの無い会話の控えが壊れた | `conversations.ts`の`#prepare` | 前は持ち主の文が消えることがあった。読める行で書き直す | 対応済み（テストあり: server-conversations） |
| セッションのある会話の控えが壊れた | `records.ts`の`rebuild` | 記録から作り直し、元は残す。記録にまだ無い文は画面から消えうる | 対応済み（テストあり: records）。消えうる分は未対応 |
| 記録から作り直す処理が投げる | `conversations.ts`の`#prepare` | 前は、立て直すまでその会話を開けなかった。知らせて開き、空の控えは次に作り直す | 対応済み（テストあり: server-conversations） |
| 会話を開く処理が失敗する | `conversations.ts`の`open`、`routes.ts`の`opened` | 失敗を覚えず次に試す。いまある控えは見せる | 対応済み（テストなし、上の直しで投げる道を作れない） |
| 設定や定義が動いている間に壊れた | `claude.ts`の`currentPolicy` | 返事はエラーで終わって理由が出る。botの一覧は理由つきの500 | 対応済み（テストあり: server-conversationsが返事、server-httpがbotの一覧） |
| 同上の間に、botを立てる、追加で頼む | `botlives.ts`の`bringUp`が投げる | サーバーは落ちないが、そのbotは立て直すまで動いているように見える | 未対応（`botlives.ts`の担当） |
| 選んだモデルの控えが壊れた | `models.ts`の`#stored` | 既定で動かす | 対応済み（テストあり: models） |

## Claude Codeの保存場所の記録

| 状態 | 根拠 | 扱い | 区分 |
| --- | --- | --- | --- |
| 記録が無い（resumeできない） | `links.ts`の`blockedBy`、[E] no-conversation-found-with-the-session-id | 続きを始めず、理由と「新しい会話を始める」を出す | 対応済み（テストあり: records） |
| 記録を読めない | `transcript.ts`の`findSession` | 理由と「読み直す」を出し、読めるようになれば続ける | 対応済み（テストあり: records、transcript） |
| 期限が過ぎて消える（既定30日） | [C] cleanupPeriodDays | 「記録が無い」と同じ。画面の控えは残る | 未対応（期限を延ばすかは持ち主の設定。`claude.ts`の担当） |
| 作業場所（`space`）の場所が変わった | [S]。記録の置き場は作業場所ごと | 「記録が無い」と同じ | 対応済み（テストあり: transcript） |
| ターミナルで続けた分を読むところが投げる | `conversations.ts`の`catchUp` | 前は、その会話に文を送れなくなった。文は受けて、知らせる | 対応済み（テストあり: server-conversations） |
| ターミナルで続けた分の記録が読めない | `records.ts`の`newsFrom` | 取り込まず次に試す。「記録を読めない」は会話の画面に出る | 対応済み（テストなし、前からの扱い） |

## claudeの起動

| 状態 | 根拠 | 扱い | 区分 |
| --- | --- | --- | --- |
| 実行ファイルが無い、起動してすぐ落ちる | 型`SpawnedProcess`、`claude.ts`の`runTurn` | 返事はエラーで終わり、理由が出る。文は読まれていないと扱い、控えは残らない | 対応済み（テストあり: server-process） |
| camが失敗する、起動用コマンドが無い | `profile.ts`の`chooseProfile` | 返事はエラーで終わり、理由が出る | 対応済み（テストなし、前からの扱い） |
| 起動したまま何も返さない | `replies.ts`、`botlives.ts` | 経過時間では止めない。持ち主が停止ボタンか`stop_bot`で止めると`aborted`で終わる | 未対応（自動で見つける仕組みは無い） |

## SSE、画面から送った文

| 状態 | 根拠 | 扱い | 区分 |
| --- | --- | --- | --- |
| SSEが切れてつなぎ直す | [H] Last-Event-ID、`sse.ts`の`resumeFrom` | 続きだけを流す | 対応済み（テストあり: server-http） |
| 切れている間に控えが欠けた、作り直された | 同上 | 前は番号がずれて、出来事が出ないままになった。idを「番号:時刻」にし、合わなければ`event: reset`を送って始めから流す | 対応済み（テストあり: server-http、server-web） |
| つないでいる画面があるまま控えを作り直す | `events.ts`の`replace` | 足りない番号を送る。前からある番号の中身の違いは、次につなぎ直すまで残る | 対応済み（テストなし、記録が読めない状態からの作り直しでだけ起こる） |
| 通信が止まったまま切れない | `store.ts`はEventSourceの`onerror`で知る | 画面は気づかない | 未対応（keep-aliveの行は画面から見えない。出来事の形を足す必要がある） |
| つなぐ要求に返事が来ない、過去の分の途中で止まる | `store.ts`の`reopen` | 2秒で何を待っているかを出し、8秒でつなぎ直す。間隔は64秒まで倍に伸ばす | 対応済み（テストあり: web-store、verify-cosの`open`） |
| 間の中継（`dev:web`のproxy）の502、504 | `api.ts`の`connectionProblem` | 同じIDで送り直す。2通にはならない | 対応済み（テストあり: server-webが送り直しのID、server-conversationsが同じIDは1通） |
| 返事が途中で切れる、返事が来ない | `api.ts`の`send` | 120秒で打ち切り、同じIDで送り直す。だめなら文を入力欄に戻す | 対応済み（テストあり: server-web。120秒そのものは待っていない） |
| 送り終わる前に、ページを閉じる、読み込み直す | `outbox.ts`、[B] | ブラウザに確かめさせる | 対応済み（テストあり: server-web。実際のブラウザでは未確認） |
| 同上で、確かめが出ない（携帯の強制終了など） | [B]は、携帯では確実に起こらないと書いている | 文は残らない | 未対応（送り中の文の保存には`useOutgoing.ts`の変更が要る） |

## 確かめていないこと

- 実際のディスク不足、電源断、Macのスリープをはさんだ動き
- 本物のclaudeを動かしての再起動（`bun run check:restart`。利用枠を使う）
- 実際のブラウザでの、`event: reset`と閉じる前の確かめ
- macOS以外
