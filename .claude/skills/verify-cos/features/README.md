# CoSの画面の確認の地図

CoSのWebチャットで、利用者から見える動きを確かめるための正本。操作の前にこの索引を読み、当たる機能のファイルを手順として使う。

## Baseline preconditions

- `cos-verify.ts`の`launch`か`run`が立てたサーバーだけを操作する。ほかのセッションが立てたサーバーと、本物の記録（`~/.cos`）は操作しない
- `doctor`が終了コード0を返している（`run`は機能ごとに自分で確かめる）
- 記録は一時ディレクトリの`home/`にある。検証用の会話はIDが`c-seed-`で始まる

| 会話のID | 中身 |
| --- | --- |
| `c-seed-two-bots` | 2体のbotへ同時に委譲して、両方が終わった |
| `c-seed-denied` | 委譲がhookに止められて失敗した |
| `c-seed-usage-limit` | 利用上限で終わった |
| `c-seed-timeout` | 委譲が2件動いている途中で時間切れになった |
| `c-seed-max-turns` | ターン数の上限で終わった |
| `c-seed-error` | エラーで終わった。詳細は複数行ある |
| `c-seed-aborted` | 委譲が2件動いている途中で止められた |
| `c-seed-interrupted` | 記録が途中で終わっている。サーバーが立ち上がるときに中断として閉じる |
| `c-seed-plain` | botを呼ばずに終わった |

- botの定義は、リポジトリの3体に検証用の定義を足してある。`char-counter`（記憶はproject）、`reverser`（記憶はlocal）、`deep-director`と`deep-manager`と`deep-worker`の3段、`counter-manager`とその下の`count-worker`、`reverse-worker`、`no-description`（読み込まれない）、追加のbotの`local/note-writer`

## Driving conventions

- 操作は`cos-verify.ts run <機能…>`で行う。直しながら何度も流すときは、`launch`で立てて`drive <機能>`を使う。台本の中身は`scripts/features/<機能>.ts`にある。手で追うときは、`state.json`の`session`を`agent-browser --session <名前>`に渡す
- 判定はdata属性、APIの返事、保存された記録で行う。画面の文言では判定しない
- 本物の記録の会話はIDを決め打ちしない。記録の中身（同時に動いた委譲があるか、など）で選ぶ
- 送信は偽のclaudeにだけ届く。送る文に含める語は`SKILL.md`のDriveにある

## Proof and skip reporting

- 操作と、その結果の状態の両方を残す
- 送信と停止は、画面に加えて保存された記録とAPIでも確かめる
- 前提が足りなくて通れない手順は、`SKIP`と理由を出す。別の道で通ったことにしない
- 画面のスクリーンショットと`report.json`は`artifacts/verify/<日時>/`に残る

## Features

- [会話](./chat.md) 会話の一覧、新しい会話、送信、流れてくる文、止める
- [委譲のカード](./delegation.md) botに渡した依頼文、botの記録、返ってきた報告、同時の2枚、失敗
- [会話のコマンドの実行](./commands.md) 再生ボタン、出力、停止、読み込み直し、狭い画面
- [終わり方と利用上限](./limits.md) 利用上限の戻る時刻、時間切れ、ターン上限、エラー、中断、途中で終わった記録
- [botの一覧](./bots.md) 一覧、読み込まれない定義の理由、定義の原文、記憶、過去の仕事から元の会話へ
- [動いているbotの数](./running.md) 会話の一覧の行の丸と、右のアクティビティ
- [待ちの文と、返事と別に動くbot](./pipeline.md) 返事の途中の送信、待ちの取り消し、botの停止、botの終わりで始まる返事、立て直し
- [Claude Codeの記録と、ターミナルでの続き](./records.md) 続けるコマンドを写す、ターミナルの分を出す、控えの作り直し、記録が無いとき
- [会話を開く速さと待ち](./open.md) 長い会話、道具の全文、戻ったとき、返事が来ないとき、前回の一覧
- [末尾を追う動き](./scroll.md) 開いた直後の末尾、返事を追う、上を読んでいる間は動かない、「↓」
- [対応待ち](./attention.md) 見出しの右の数と一覧、未読が消える条件、消えない条件、確認できないときの表示
- [サーバーの停止と復帰](./connection.md) 切断の表示、読み込み直さない復帰
- [送信中の表示](./sending.md) 送った直後の薄い表示、通常の表示への切り替わり、失敗して入力欄に戻る
- [会話の検索](./search.md) 題の一致、AIの候補、待ち、失敗、見つからないとき、きっかけ
- [ランチャー](./launcher.md) 送り先の候補、Enterと⌘Enter、変換中のキー、古い判定、送信の失敗
- [ショートカット](./shortcuts.md) 新しい会話、対応待ち、番号とCtrl+Tabでの移動、検索、サイドバー、対応済み
- [設定](./settings.md) 値の表示、同時に動くbotの数の保存、画面の外からの要求の拒否
- [画面の更新](./screen.md) 開いたままの画面への新しい版の知らせ、自動の読み直しの条件、失う物の表示
