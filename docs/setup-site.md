# サイトと常駐

サーバーを自分のMacで動かしたまま、外のブラウザから使うための手順です。サイトはCloudflare Workers、サーバーまでの道はCloudflare Tunnelです。どちらもCloudflare Accessのログインの後ろに置きます。

```
ブラウザ → サイト（Worker。画面と/api/*の中継）→ サーバーの入口（Cloudflare Tunnel）→ 127.0.0.1:4517
```

この文書では、サイトを`cos.example.com`、サーバーの入口を`cos-api.example.com`と書きます。

## 常駐だけを使う

サイトを使わないときも、サーバーをLaunchAgentで常駐させられます。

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
- トンネルは別のLaunchAgentなので、更新では止まりません
- 止めるときは`bun run service uninstall update`です

## Cloudflareの側で作る物

認証なしで届く時間を作らないため、この順に作ります。

1. Accessのアプリを2つ作ります。サイト用は自分のログイン（ほかの人のログインも許す場合は「誰でもログインできるようにする」）と、検証用とデプロイ用のサービストークンを通します。サーバーの入口用は、Worker用と検証用のサービストークンだけを通します
2. トンネルを作り、認証ファイルを`~/.cloudflared/<トンネルのID>.json`に置きます
3. サーバーの入口の名前を、トンネルに向けるDNSのレコードにします

外すときは、DNSを先に消します。

## 持ち主を設定する

サイトの会話を読んで操作できるのは、Workerのsecret`COS_OWNER_EMAIL`に入れたメールアドレスでログインした人だけです。入れていないか空なら、誰も使えません。Accessのログイン画面で自分が使うメールアドレスを入れます。

次のどちらかで入れます。値はコマンドの引数に書きません。`void.config.ts`の`vars`、ビルド変数、リポジトリのファイルにも書きません。

- 端末: `bunx wrangler secret put COS_OWNER_EMAIL --name <Workerの名前>`を打ち、聞かれたら値を入れます。Workerの名前は、`COS_SITE_WORKER`を指定していなければ`cos`です
- 画面: Cloudflareのダッシュボードの**Workers & Pages**でWorkerを開き、**Settings** > **Variables and Secrets** > **Add**で、種類に**Secret**を選びます

[Secrets](https://developers.cloudflare.com/workers/configuration/secrets/)には、`wrangler secret put`は新しい版を作ってすぐにデプロイする、とあります。`wrangler versions secret put`は使いません。デプロイしていない版が残り、次のビルドのデプロイが止まります。ビルドが動いていない時に入れます。

後のデプロイでは、このsecretは消えません。void 1.21.1は、前の版のsecretを引き継いでアップロードします（コードで2026-12-29に確かめた）。持ち主を替えるときは、同じ手順で入れ直します。

## 誰でもログインできるようにする

ログインできる人を広げても、持ち主でない人には「使う権限がありません」の画面しか出ません。APIは403です。次の順に進めます。順を入れ替えません。

1. **設定する。** 上の手順で`COS_OWNER_EMAIL`を入れます
2. **マージしてデプロイする。** 持ち主を照合する版をmainに入れ、Workers Buildsのデプロイが成功したことを見ます。secretより先にこの版が動くと、持ち主も使えません（secretを入れれば直ります）
3. **2つのアカウントで確かめる。** 持ち主でサイトを開き、会話が読めて送れることを見ます。次に、自分が持つ別のメールアドレスを、サイト用のアプリの許可に1つだけ足し、シークレットウィンドウでログインします。「使う権限がありません」が出て、`/api/state`を開くと403になることを見ます。違う結果なら、ここで止めて、足したアドレスを外します
4. **ポリシーを広げる。** 下の手順です

### ポリシーを広げる

変えるのはサイト用のアプリだけです。**サーバーの入口用のアプリは変えません。**サービストークンを通すポリシーも残します。

ポリシーは複数のアプリで使い回せます。今あるポリシーを書き換えると、それを使うほかのアプリも開くので、サイト用に新しく作ります。

1. ログインの方法を確かめます。**Zero Trust** > **Integrations** > **Identity providers**です。サイト用のアプリには、そのメールアドレスを持っている本人だと確かめる方法だけを出します。[One-time PIN](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/one-time-pin/)は、アドレスにPINを送ります。一覧に無ければ**Add new identity provider**で足します。利用者がメールアドレスを自由に書き換えられるIDプロバイダは、持ち主になりすませるので出しません
2. **Zero Trust** > **Access controls** > **Policies** > **Add a policy**で、Actionを**Allow**、Includeを**Login Methods** = `One-time PIN`にします（[Policies](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/)に、この形の例があります）。**Everyone**を選ぶと、アプリに出している全部の方法で誰でも入れます
3. **Zero Trust** > **Access controls** > **Applications**でサイト用のアプリを開き、作ったポリシーを足して、ログインの方法に**One-time PIN**を選びます。既にあるアプリの編集の画面は、公式の文書では項目の並びを確かめられませんでした（文書にあるのは作るときの手順です。2026-12-29に見た）
4. 持ち主でもう一度開けること、持ち主でないアドレスで権限が無い画面が出ること、`bun run check:public`が通ることを見ます

### 広げる前に知っておくこと

- ログインした人は、Zero Trustの席を1つ使います。[Seat management](https://developers.cloudflare.com/cloudflare-one/team-and-resources/users/seat-management/)には、席が埋まると、新しくログインする人は止められる、とあります。見知らぬ人のログインで席が埋まると、同じアカウントのほかのアプリで、まだ席の無い人が入れなくなります。使っている数は**Zero Trust**の概要で見ます。席は**Team & Resources** > **Users**でユーザーを削除すると空きます
- 戻すときは、足したポリシーをサイト用のアプリから外します。ログイン済みの人のセッションは期限まで残りますが、Workerが持ち主以外を止めます

## サーバーの側の設定

`~/.cos/config.json`の`service`に書きます。

```json
{
  "service": {
    "label": "com.example",
    "siteOrigin": "https://cos.example.com",
    "apiHost": "cos-api.example.com",
    "accessTeam": "<Accessのチームの名前>",
    "apiAccessAud": "<サーバーの入口用のアプリのAUD>",
    "tunnelId": "<トンネルのID>"
  }
}
```

`bun run build`の後に`bun run service install all`を打つと、サーバー、トンネル、更新役が入ります。LaunchAgentの名前は`<label>.cos.server`と`<label>.cos.tunnel`です。`label`を変えるときは、先に古い名前のまま`uninstall`します。

トンネルはHTTP/2（TCP）でつなぎます。`cloudflared`の既定のQUIC（UDP）は、回線によっては接続の1本が返事をしなくなり、サイトからの送信がときどき返りません。

`bun run start`で立てたサーバーは、公開のHostを受け付けません。

## サイトのデプロイ

mainへのpushで、Workers Buildsがデプロイします。このリポジトリを自分のアカウントに写し、Workerとつなぎます。

| 項目 | 値 |
| --- | --- |
| ビルド | `bun install --frozen-lockfile && bun run typecheck && bun test test/site-access.test.ts test/site-relay.test.ts` |
| デプロイ | `CLOUDFLARE_WORKERS_SUBDOMAIN=<workers.devの名前> bash scripts/deploy-workers-builds.sh` |
| main以外のブランチのビルド | しない |

ビルド変数は次のとおりです。`void.config.ts`がビルドのときに読みます。足りなければ、ビルドは名前を出して止まります。

| 変数 | 中身 | secret |
| --- | --- | --- |
| `BUN_VERSION` | `1.4.4` | |
| `CLOUDFLARE_ACCOUNT_ID` | アカウントのID | |
| `COS_SITE_DOMAIN` | `cos.example.com` | |
| `CF_ACCESS_TEAM_DOMAIN` | `https://<チームの名前>.cloudflareaccess.com` | |
| `CF_ACCESS_AUD` | サイト用のアプリのAUD | |
| `VERIFY_CLIENT_ID` | 検証用のサービストークンのclient id | |
| `COS_API_ORIGIN` | `https://cos-api.example.com` | |
| `COS_API_CLIENT_ID` | Worker用のサービストークンのclient id | |
| `CF_ACCESS_READINESS_ORIGIN` | `https://cos.example.com` | |
| `CF_ACCESS_CLIENT_ID`、`CF_ACCESS_CLIENT_SECRET` | デプロイ用のサービストークン | する |

持ち主のメールアドレスもWorkerのsecretです。入れ方は「持ち主を設定する」にあります。

Worker用のサービストークンのsecretは、Workerのsecret`COS_API_CLIENT_SECRET`に入れます。ビルド変数には入れません。値は引数に書かず、標準入力で渡します。

ビルドの環境には`zsh`が無く、Mac向けの試験が落ちます。`bun test`の全体は、PRを出す前に手元で流します。

### 公開のリポジトリからデプロイするとき

main以外のブランチのビルドは、必ず止めておきます。Cloudflareの設定では`previews_enabled`が`false`です。ビルド変数とデプロイ用のトークンは、ビルドで動くコードから読めるためです。

[Build branches](https://developers.cloudflare.com/workers/ci-cd/builds/build-branches/)には、次のようにあります。

> When enabled, every push to a branch that is not your production branch triggers a preview build.

forkから出されたPRをどう扱うかは、この文書にも[GitHub integration](https://developers.cloudflare.com/workers/ci-cd/builds/git-integration/github-integration/)にも書かれていません（2026-12-28に見た）。止めておけば、ビルドが動くのは、このリポジトリのmainへのpushだけです。

## 確かめる

`bun run check:public`は、公開している2つの入口で、認証の無い要求が止まることを外から確かめます。サービストークンは、Keychainの`cos.access.cos-site-worker`、`cos.access.cos-verify`、`cos.access.cos-void-deploy`から読みます。中身は`{"client_id": "…", "client_secret": "…"}`です。
