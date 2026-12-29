# 会話の検索

左の一覧の「会話を検索」は、打つと題の一致ですぐ絞り込む。EnterかAIのボタンを押すと、言い方が違う会話も候補に出る。

## Sub-features

- `search-literal` 打っただけでは題の一致だけで絞り込み、AIは呼ばない
- `search-trigger` 変換を確定するEnterと、修飾キー付きのEnterでは呼ばない
- `search-ai` 待ちの表示が出て、候補が題の一致の下に足される。選ぶと会話が開く
- `search-stale` 文を書き換えると、前の問い合わせの結果は出ない
- `search-failure` 見つからないとき、利用上限、サーバーに届かないとき、それぞれの表示が出る

## Driving it with cos-verify

`bun $V run search`が、次の順に操作する。偽のclaudeは、「あいまい <語>」を含む検索に、その語がある会話を返す。

- 会話を1つ作り、題にも本文にも無い言い方を打つ。`[data-slot="aui_thread-list-ai"][data-state="idle"]`のままで、偽のclaudeの記録に`search`の行が無い
- `keyCode` 229のEnter、`isComposing`のEnter、Meta付きのEnterを送る。`idle`のままで、呼び出しも無い
- 同じ作り方の修飾なしのEnterを送る。`data-state="loading"`の後に`ok`になり、`[data-ai-result]`に作った会話が出る。候補の行には`data-conversation-link`が付かない。押すと会話が開く
- ここからは本物のEnterを押す。遅い問い合わせの途中で文を書き換える。`idle`に戻り、遅い方の結果は出ない
- 当たらない文は`ok`で候補が0件、「上限」を含む文は`usage_limit`、`/api/search`を落とすと`unreached`
- 会話の数と記録は、検索の前後で変わらない

証拠は`search-01-literal.png`から`search-05-limit.png`に残る。
