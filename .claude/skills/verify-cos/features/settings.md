# 設定

Macアプリのメニューから開く画面（`/settings`）。台本は`scripts/features/settings.ts`。

```sh
bun .claude/skills/verify-cos/scripts/cos-verify.ts run settings
```

台本は、一時ディレクトリの`home/config.json`に見本の値を書いてから始め、終わりに消す。本物の`~/.cos/config.json`は読まない。

## 通すこと

1. 会話の画面に、`/settings`へのリンクが無い
2. 値が出る。`service.notify`は有無だけで、引数の目印の文字列がページにもAPIの応答にも無い
3. botの行（`[data-part="bot-models"]`）の外の入力欄は「同時に動くbotの数」の1つだけ
4. 範囲の外の値を保存すると理由が出て、ファイルが変わらない
5. 正しい値を保存すると、該当のキーだけが変わり、前の版が残り、読み込み直しても同じ値が出る
6. ブラウザでないプロセスからの要求は、見出しを偽装しても断る
7. botごとの行で、`codex`、`agy`、`grok`は理由が出て押せない。モデルを選ぶと`GET /api/models/bots`に残り、読み込み直しても同じ。控えが選べないプロバイダーならその値と理由を出し、`cam`に戻せる

検証のサーバーは`COS_MAX_BOTS=16`で立つので、画面には環境変数が優先されると出る。
