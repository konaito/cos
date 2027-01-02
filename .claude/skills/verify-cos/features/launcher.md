# ランチャー

`/launcher`は、macOSのアプリがopt+spaceで出す入力欄の画面。打った文を、新しい会話か、最近の会話のうち合うものに送る。ブラウザで開くと、送った後は同じ窓で会話に移る。

## Sub-features

- `launcher-new` 計算の前、計算中、失敗のときは新しい会話が先頭で送り先になり、Enterは計算を待たない
- `launcher-best` 合う会話は先頭に出て送り先になり、新しい会話は下に残る
- `launcher-keys` 上下で選んだ後は更新で動かない。⌘Enterはいつも新しい会話。変換中のキーは何もしない
- `launcher-stale` 前の文への判定は、先頭にも送り先にもならない
- `launcher-same` 末尾の句読点や「？」を足しただけでは、呼び直さず、先頭の候補も戻らない
- `launcher-send` 送信の失敗で文が残り、送り直しても1通

## Driving it with cos-verify

`bun $V run launcher`が、次の順に操作する。偽のclaudeは、「あいまい <語>」を含む文に、その語がある会話を返す。「ゆっくり」は4秒遅らせ、「壊れた答え」は読めない返事を返す。

- 会話を1つ作ってから`/launcher`を開く。行は`[data-row="new"]`だけ
- 遅い判定の途中でEnterを押すと、新しい会話ができて届く
- 判定が届くと`[data-best="true"]`の行が先頭になり、0.5秒後に`[data-part="launcher-target"]`の`data-target`がそのIDになる。カーソルの位置は変わらない
- `keyCode` 229と`isComposing`のEnter、下、Escは何もしない
- 下キーで選んだ後に文を足しても、選択は`new`のまま
- 判定が出た文に「？」を足しても、呼び出しは増えず、先頭は変わらない
- Meta+Enterは新しい会話、Enterは選ばれた会話に届く
- 判定の途中で文を書き換える。古い判定は出ない
- 候補の口を落とす、読めない答えを返す、会話の口を落とす

証拠は`launcher-01-empty.png`から`launcher-07-send-failed.png`に残る。

WebKitでの変換の確定、ホットキー、パネルの開閉は、ブラウザでは確かめられない。`mac/check.sh <URL>`の`launcher`の場面で確かめる。
