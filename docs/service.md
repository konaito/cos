# 常駐と自動の更新

## 常駐

サーバーをLaunchAgentで常駐させられます。

```sh
bun run build
bun run service install server
bun run service status server
bun run service uninstall server
```

- 同じポートを使うプロセスが残っていると入りません。`bun run start`で動かしているときは、先にCtrl+Cで止めます
- 60秒もたずに終わることが3回続くか、1時間に10回終わると、再起動をやめます。直してから`install`で入れ直します
- 止めたことを知らせるときは、設定の`service.notify`に、文を最後の引数に取るコマンドを書きます。例: `["python3", "~/bin/notify.py"]`
- ログは`~/Library/Logs/cos/`にあります。1つのログは5MBまでで、古い分は1つだけ残ります

## 自動の更新を入れる

mainにマージされた版を自動で反映するには、サーバーの常駐に加えて、更新役を入れます。最初に一度だけ、本体のcheckoutで打ちます。

```sh
git pull && bun install && bun run build && bun run service install server && bun run service install update
bun run service status update
```

- 更新役はLaunchAgentの`<label>.cos.update`で、60秒ごとに1回分だけ動いて終わります。`--port`、`--name`、`--env`を付けてサーバーを入れたなら、同じ指定を付けます
- ログは`~/Library/Logs/cos/<label>.cos.update.log`です。様子は`bun run updater status`で読めます
- 起動できずに前の版に戻したときは、`service.notify`のコマンドでも知らせます
- 止めるときは`bun run service uninstall update`です

## 設定

`~/.cos/config.json`の`service`に書きます。どちらも無くて構いません。

```json
{
  "service": {
    "label": "com.example",
    "notify": ["python3", "~/bin/notify.py"]
  }
}
```

LaunchAgentの名前は`<label>.cos.server`と`<label>.cos.update`です。`label`を変えるときは、先に古い名前のまま`uninstall`します。

## 停止の記録

サーバーは、毎秒の刻みが7秒以上空いたときに、1行を`~/.cos/stalls/<ポート>.jsonl`へ残します。刻みは1秒ごとなので、6秒台の停止が残ることもあります。Macが寝ていた時間は数えません。会話の中身、ID、パスは入れません。

1つのファイルは256KBまでで、超えると`.jsonl.1`に移して書き直します。残るのは2つまでです。

読むときは次を打ちます。

```sh
bun scripts/stalls.ts --days 7
bun scripts/stalls.ts --days 7 --list
```

置き場は`COS_HOME`、ポートは`--port`（既定は4517）で決まります。`--list`は停止を1件ずつ出してから、まとめを出します。

| まとめの項目 | 意味 |
| --- | --- |
| `upHours`、`stalls`、`perHour` | サーバーが起きて動いていた時間、停止の回数、1時間あたりの回数 |
| `over15s` | 15秒以上の回数。更新役は状態が15秒より古いと反映を見送る |
| `acrossSleep` | 空きの中でMacが寝ていた回数。寝入りや起き抜けの遅れが混ざるので、ほかの数に入れない |
| `by.computing` | 空きの半分以上でCPUを使っていた。サーバー自身の計算が塞いでいた見込み |
| `by.waiting` | CPUは使わず、種類を数えた処理の中で待っていた。gitやpsの返り、ディスクなど |
| `by.notRunning` | どちらでもない。プロセスが止められた、順番が回らない、ページの読み戻し待ち、数えていない処理の待ち |
| `medianSwapUsedMB`、`medianLoad1`、`medianMajorFaults` | 停止したときのスワップの使用量、1分の負荷、ディスクから読み戻したページの数 |
| `kinds` | 停止の半分以上を占めた処理の種類 |

`--list`の行の`work`は、前の刻みからの間に主スレッドで同期に進んだ区間を、種類ごとに数えた物です。名前は`http <メソッド> <資源>`、`report`（更新の状態の書き込み）、`attention`（対応待ちの計算）、`journal`（出来事の記録）、`conversation-load`（会話の控えの読み込み）、`ps`、`bot-git`です。種類が入れ子になる区間（`attention`の中の`conversation-load`など）は、両方に数えます。非同期の処理は最初の`await`までしか数えないので、`work`が空でもサーバーの処理が原因のことがあります。
