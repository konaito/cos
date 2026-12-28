# 待ちの文と、返事と別に動くbot

CoSは、botを立てるとすぐ返事を終える。botは返事の外で動き続け、終わるとCoSの新しい返事が始まる。利用者は、CoSの返事の途中でも次の文を送れる。

## Sub-features

- `queue-send` 返事の途中も送信と停止のボタンが両方出る。続けて送った文は、待ちとして送った順に並ぶ
- `queue-during` 道具の区切りで渡った文は、返事の間のその位置に出て、続きがその下に付く
- `queue-edit` 待ちの文を入力欄に戻せる。書きかけは消えない。間に合わなければ、そう出る
- `queue-cancel` 待ちの文を取り消せる
- `queue-reload` 読み直しても、サーバーを立て直しても、待ちが残り、1回だけ渡る
- `reply-stop` Escか停止のボタンで、CoSの返事だけが止まる。変換中のEscでは止まらない
- `bot-stop` カードから1体だけ、または会話の全部を止められる
- `bot-wake` botが終わると、話しかけなくてもCoSの返事が始まる
- `bot-tell` 追加の指示がアクティビティのカードの会話の中に出る。終わったbotは、同じカードのまま実行中に戻る

## How to get to it (user POV)

- CoSの返事の途中で、入力欄に書いてEnterか送信のボタンを押す。待ちは入力欄の上に並ぶ
- 待ちの行の鉛筆で入力欄に戻し、×で取り消す
- アクティビティの、動いているカードの見出しの「止める」、入力欄の左下の「全部止める」を押す

## Driving it with cos-verify

Preconditions:

- `launch`と`doctor`が通っている
- botの定義に`char-counter`、`counter-manager`、`count-worker`、`reverse-worker`がある

`caffeinate -i bun .claude/skills/verify-cos/scripts/cos-verify.ts drive pipeline`が、次の順に操作する。

- **途中の送信。** 「道具を使って調べて」を送り、返事の途中に2通続けて送る。`stop`と`composer-send`が両方ある。終わった後の記録で、3通の`user`が送った順に1回ずつあり、`during: true`の物がある。`[data-role]`の並びで、2通がCoSの発言の間にあり、`run-notice`は無い。読み直しても同じ並びになる
- **待ち。** 新しい会話で「3体に頼む」を送り、返事が終わってから「ゆっくり書いて」と3通を送る。`[data-queued-message]`が3つ並ぶ。読み直しても同じIDで残る
- **戻す、取り消す。** 書きかけがある状態で2通目の`edit-queued`を押す。入力欄が、戻した文と書きかけの2行になる。1通目は`cancel-queued`で消える。入力欄は変わらない
- **変換中。** `isComposing: true`のEnterとEscを送る。入力欄と待ちは変わらず、返事は`running`のままである
- **間に合わない取り消し。** `network route`で取り消しの返事を`{"canceled":false}`にして`edit-queued`を押す。`[data-part="send-error"]`が出て、入力欄は変わらない
- **Esc。** 入力欄でEscを押す。記録に`aborted`の`run_finished`があり、その後に残した1通の`user`がある。`data-running-jobs`は3のままである
- **1体だけ止める。** 1枚目の`stop-job`を押す。そのカードだけが`aborted`になり、残りの2体は`done`で終わる。記録に`notices`があり、`user`を増やさずにCoSの返事が始まって終わる
- **追加の指示。** 「bot に伝えて」を送る。記録に`job_message`と`job_resumed`があり、カードは3枚のまま、もう一度`done`になる。開いたカードに`[data-part="job-message"]`が1つある
- **全部止める。** 「マネージャーに頼む」を送り、入れ子の`count-worker`を`stop-job`で止める。残りの2枚は動いている。`stop-all`で`data-running-jobs`が0になり、止める操作が消える。CoSの返事は始まらない
- **立て直し。** 3体と返事が動き、1通が待っている間にサーバーを止めて立て直す。待ちの文が1回だけ渡る。3枚のカードは`aborted`になる
- **エラーと通信の宛先。** ページのエラーが無く、読み込んだURLがすべて検証のサーバーである

証拠は`pipeline-01-sent-during-reply.png`から`pipeline-11-restarted.png`に残る。

## Gotchas

- 文が返事の途中に渡るのは、CoSが道具を使い終えた区切りだけである。道具を使わない返事では、終わるまで待ちに残る
- `data-run-status`だけを待つと、botが動いている間に次へ進む。全部の終わりは台本の`settled()`で待つ
- 読み直すと、書いている途中の文は、読み直した後に届いた分だけが出る。書き終わると全文になる
