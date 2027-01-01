# 画面の更新

開いたままの画面が、新しい版の画面を見分けて、安全なときだけ自分で読み直す。

## 手順

`bun .claude/skills/verify-cos/scripts/cos-verify.ts run screen`

新しい版は、ページの`fetch("/")`の返事でファイル名を差し替えて作る。共有の`dist/web`は書き換えない。画面が隠れた状態は、`document.visibilityState`を差し替えて作る。

## 確かめること

- 見ている間は読み直さず、`[data-part="update-status"][data-status="screen"]`が出る
- 書きかけの文、添付、送り終わっていない文、返事の途中、末尾より上の読み位置があれば、隠れていても読み直さない
- 押して失う物があれば`[data-loses]`に挙げ、`[data-testid="reload-screen"]`をもう一度押すまで読み直さない
- 返事の途中で読み直しても、発言と返事が開き直した物と同じになる
- 読み直しても古いままのとき、同じ版へ繰り返し読み直さない
