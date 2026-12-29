# assistant-uiから取り込んだ部品

[assistant-ui](https://github.com/assistant-ui/assistant-ui)（MIT、コミット`7766bda`）の公式の部品です。著作権表示は同じディレクトリの`LICENSE`にあります。`src/web/components/ui/`は、assistant-uiのregistryと一緒に入る[shadcn/ui](https://github.com/shadcn-ui/ui)（MIT）の部品です。

色、文字の大きさ、角丸、ホバーとフォーカスの見た目は、`docs/ui.md`の決まりに合わせて変えています。そのほかに元から変えたのは次の点です。

| ファイル | 変えた点 |
| --- | --- |
| `elements/thread.aui.tsx` | 添付、音声、編集、再生成、分岐、推論、候補文を削った。画像の添付は、小さい表示と外すボタンだけを足し直した。送った画像は吹き出しの上に出す。文言を日本語にした。委譲、終わり方、利用上限、botの一覧、待ちの文、全部止める操作、返事の本文を差し込む口を足した。返事の途中も送信のボタンを残し、停止のボタンと並べた。発言の`content-visibility: auto`を外した（会話を開くと末尾の手前で止まるため）。中身を出さない道具のまとまりは、余白も残さない。入力欄のある下の帯の高さを`--composer-footer-height`に出す。骨組みの下に、待っている物を書く口を足した。末尾にいる時だけ追う普通のチャットにした（`turnAnchor="bottom"`、返事の開始での移動は切り、自分の送信で末尾へ移る）。下の帯は`ViewportFooter`にしない（帯の高さぶん上にいても末尾扱いになるため）。発言と返事の下のボタンが出るときの動きを外した（開いた会話が薄い状態から出るため） |
| `elements/thread-list.aui.tsx` | 名前の変更、保管、削除を削った。行をURLを持つリンクにした。終わり方の印を足した。動いている印を、botの数が入る丸（`components/RunningRing.tsx`）にした。対応待ちの印（`components/AttentionMark.tsx`）を足した。開いている会話の行に、ホバーより濃い背景と左端の棒（`selected-marker`）を付けた |
| `elements/task-card.tsx` | 状態の読み上げを日本語にした。`label`に要素を渡せるようにした。見出しの右に操作を置く`headerAction`を足した。見出しを、botの名前と経過時間の行、題、推測の時間の順に縦に並べた。`eyebrow`、`detail`と、子のカードの枠を左の線だけにする`nested`を足した |
| `elements/tool-call.tsx` | 渡した中身と結果を、改行を保って出すようにした。中身の上に、全文の読み込みの状態を出す`notice`を足した。終わりの印が出るときの動きを外した。引数の箱を省略記号で切らず、横に動かして読む1行（`components/ScrollLine.tsx`）にして、開くボタンの外に出した |
| `elements/markdown-text.tsx` | 裸のURLの切り方を直す`remarkBareUrls`を足した。画像は外へ取りに行かず、リンクで出す。写すボタンが出るときの動きを外した。リンクは別のタブで開く。remarkのプラグインを足す口を足した |
