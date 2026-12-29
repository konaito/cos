# Claude Codeの記録と、ターミナルでの続き

会話の記録の正本はClaude Codeの保存場所にある。画面用の控えが消えても作り直せる。利用者は、会話とbotの仕事をターミナルの`claude --resume`で続けられ、続けた分は画面にも出る。

## Sub-features

- `records-copy` 会話とbotのカードから、ターミナルで続けるコマンドを写せる
- `records-terminal` ターミナルで続けた分が、会話を開くと1回だけ出る。botの仕事の分は、そのカードに入る
- `records-rebuild` 控えを消してサーバーを立て直しても、同じ並びとカードに戻り、同じセッションで続く
- `records-unreadable` 記録を読めない間は送れず、読み直すと続けられる
- `records-missing` 記録が無いと、続きを始めずにそう出す。書きかけの文を新しい会話へ持っていける

## How to get to it (user POV)

- 入力欄の左下と、開いたカードの一番下の「ターミナルで続けるコマンドをコピー」を押す
- ターミナルで貼り付けて続け、終わったら画面で会話を開く
- 記録が無い会話では、入力欄の上の「新しい会話を始める」を押す

## Driving it with cos-verify

Preconditions:

- `launch`と`doctor`が通っている
- 記録は一時ディレクトリの`claude/projects/`にある。本物の`~/.claude`は使わない

`caffeinate -i bun .claude/skills/verify-cos/scripts/cos-verify.ts drive records`が、次の順に操作する。

- **写す。** 「同時に2件」を送る。`copy-resume`を会話とカードで押す。写した文が`GET /api/conversations/<id>/sessions`の`command`と同じである
- **ターミナル。** 写したコマンドに`-p`を付け、`claude`だけを偽物に替えてシェルで動かす。会話を開くと、`[data-role]`の最後の2つがターミナルの1往復になる。最後の返事の下の`run-meta`には「ターミナル」と出る。botの分は、そのjobの`job_message`と`text`として記録に入る。開き直しても増えない
- **作り直し。** サーバーを止め、`home/conversations/<id>.jsonl`を消して立て直す。発言の並びと、カードのID、bot、状態、操作の数が前と同じである。もう1通送ると、`run_started`の`sessionId`が前と同じである
- **読めない。** 記録のファイルの権限を0にして開く。`session-notice`が`unreadable`になり、送信のボタンが押せない。権限を戻して`reload-session`を押すと、表示が消えて送れる
- **無い。** 会話を開いたまま記録を消し、Enterで送る。`session-notice`が`missing`になり、文が入力欄に戻り、控えのログは増えない。`start-new`を押すと`/`へ移り、同じ文が入力欄にある。送ると別のセッションで始まる
- **エラーと通信の宛先。** ページのエラーが無く、読み込んだURLがすべて検証のサーバーである

証拠は`records-01-copied.png`から`records-07-start-new.png`に残る。

## Gotchas

- 本物のClaude Codeの記録の形は、この台本では確かめられない。`bun run check:resume`で確かめる
- 終わった委譲のカードだけに写すボタンがある。動いている間は出ない
- クリップボードへの書き込みは、ページの中の関数を差し替えて読む。利用者のクリップボードは変わらない
