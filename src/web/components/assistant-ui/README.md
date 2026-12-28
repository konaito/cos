# assistant-uiから取り込んだ部品

[assistant-ui](https://github.com/assistant-ui/assistant-ui)（MIT、コミット`7766bda`）の公式の部品です。著作権表示は同じディレクトリの`LICENSE`にあります。`src/web/components/ui/`は、assistant-uiのregistryと一緒に入る[shadcn/ui](https://github.com/shadcn-ui/ui)（MIT）の部品です。

色、余白、動きは元のままです。元から変えたのは次の点です。

| ファイル | 変えた点 |
| --- | --- |
| `elements/thread.aui.tsx` | 添付、音声、編集、再生成、分岐、推論、候補文を削った。画像の添付は、小さい表示と外すボタンだけを足し直した。送った画像は吹き出しの上に出す。文言を日本語にした。委譲、終わり方、利用上限、botの一覧、待ちの文、全部止める操作を差し込む口を足した。返事の途中も送信のボタンを残し、停止のボタンと並べた。発言の`content-visibility: auto`を外した（会話を開くと末尾の手前で止まるため）。中身を出さない道具のまとまりは、余白も残さない。入力欄のある下の帯の高さを`--composer-footer-height`に出す。骨組みの下に、待っている物を書く口を足した。末尾にいるときに画像が届いたら末尾へ寄せる（`hooks/use-keep-bottom-on-image-load.ts`） |
| `elements/thread-list.aui.tsx` | 名前の変更、保管、削除を削った。行をURLを持つリンクにした。終わり方の印を足した。動いている印を、botの数が入る丸（`components/RunningRing.tsx`）にした。対応待ちの印（`components/AttentionMark.tsx`）を足した |
| `elements/task-card.tsx` | 状態の読み上げを日本語にした。`label`に要素を渡せるようにした。見出しの右に操作を置く`headerAction`を足した |
| `elements/tool-call.tsx` | 渡した中身と結果を、改行を保って出すようにした。中身の上に、全文の読み込みの状態を出す`notice`を足した |
| `elements/markdown-text.tsx` | 裸のURLの切り方を直す`remarkBareUrls`を足した。画像は外へ取りに行かず、リンクで出す。リンクは別のタブで開く |
