# 送信中の表示

利用者が送った文と画像は、サーバーの記録を待たずに薄く出て、送信中だと分かる。画像の送信は時間がかかるので、出るまでの間が空くと、送れたのか分からない。

## Sub-features

- `send-pending` 送った直後に、文章と画像が会話の末尾に薄く出る。新しい会話の最初の送信でも同じ
- `send-settled` 記録が届くと、同じ場所で通常の表示になる。消えず、二重にならず、画像が出直さない
- `send-queue` 返事の途中や、前の文の送信中に送った文は、入力欄の上の列に「送信中」で出て、受け付けられると「待ち」になる
- `send-failed` 失敗したら薄い表示は消え、文章と画像が入力欄に戻り、理由が出る

## How to get to it (user POV)

- 入力欄に画像を貼るか落として、Enterか送信のボタンで送る
- 遅い回線ほど、薄い表示の時間が長い

## Driving it with cos-verify

Preconditions:

- `launch`と`doctor`が通っている

`caffeinate -i bun .claude/skills/verify-cos/scripts/cos-verify.ts drive sending`が、`scripts/slow-route.ts`の口を通して送信を遅らせ、落とし、次を確かめる。画面は16ミリ秒ごとに控え、途中の形も見る。

- **最初の送信。** 画像2枚と文を送る。直後に`[data-role="user"][data-sending]`が1つ出る。出来た会話に移って記録が届くまで、発言は1つのままで、画像は2枚とも読めている
- **続けて送る。** 画像だけの文を送り、送信中にもう1通送る。2通目は`[data-queued-message][data-sending]`に出る。終わると送った順に会話に並ぶ
- **返事の途中。** 列の行が`data-sending`から「待ち」に変わり、渡ると会話に1回だけ出る
- **失敗。** 送信を502で落とし続ける。送り直しの後に、薄い表示が消え、入力欄に文と画像2枚が戻り、`[data-part="send-error"]`が出る。回線を戻して送ると、1通だけ届く
- **文章だけ。** 画像が無くても同じように出る

証拠は`sending-01-first-sending.png`から`sending-06-failed.png`に残る。`COS_VERIFY_WEB`に直す前の`dist/web`を渡すと、直す前の画面で同じ判定を流せる。

## Gotchas

- 落とした送信は1、2、4秒あけて3回送り直すので、失敗が出るまで10秒あまりかかる
- 貼り付けは、ページの中で画像を作り、`paste`の出来事を入力欄に送る
