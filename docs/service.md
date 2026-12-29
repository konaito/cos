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
