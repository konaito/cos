# Claude Codeのセッションの状態とエラー

CoSとbot（下のワーカーを含む）の1回の番は、同じ`runTurn`（`src/server/claude.ts`）と`MessageReducer`（`src/server/reducer.ts`）を通ります。下の扱いは、断りが無ければ両方に当てはまります。番をまたぐ扱いは、CoSの返事が`Replies`（`src/server/replies.ts`）、botが`BotLives`（`src/server/botlives.ts`）にあります。サーバーと画面の側の状態は`docs/states-server.md`にあります。

## 調べた版と根拠

- `@anthropic-ai/claude-agent-sdk` 0.3.358の`sdk.d.ts`。以下の型の名前はここのもの。例外の文は`sdk.mjs`
- [agent-loop](https://code.claude.com/docs/en/agent-sdk/agent-loop)、[TypeScript SDK](https://code.claude.com/docs/en/agent-sdk/typescript)、[errors](https://code.claude.com/docs/en/errors)、[hooks](https://code.claude.com/docs/en/hooks)、[MCP](https://code.claude.com/docs/en/agent-sdk/mcp)、[permissions](https://code.claude.com/docs/en/agent-sdk/permissions)、[APIのエラー](https://platform.claude.com/docs/en/api/errors)、[stop reason](https://platform.claude.com/docs/en/build-with-claude/handling-stop-reasons)（2026-12-28に読んだ）

判定の「テスト」は`bun test`です。R=`test/session-reducer.test.ts`、T=`test/session-turn.test.ts`、C=`test/session-crew.test.ts`。偽の`query`と偽の番で再現していて、本物のAPIにエラーを出させた確認はしていません。

## result（番の結果）

根拠は`SDKResultMessage`と、[agent-loop](https://code.claude.com/docs/en/agent-sdk/agent-loop)の「Handle the result」。扱うのは`MessageReducer.result`です。

| 状態 | 扱い | 判定 |
| --- | --- | --- |
| `success`、`is_error`なし | `done` | 対応済み（テストあり: `reducer.test.ts`） |
| `success`で`is_error` | 429は利用上限、ほかはエラー。本文が空でもHTTPの状態を残す | 対応済み（テストあり: R） |
| `error_max_turns` | ターン数の上限。botは作った物を添えて知らせる | 対応済み（テストあり: R、C、`reducer.test.ts`） |
| `error_during_execution` | 何が起きたかの文と`errors`を持つエラー | 対応済み（テストあり: R） |
| `error_max_budget_usd` | 同上。予算は設定していないので、ふつうは起きない | 対応済み（テストあり: R） |
| `error_max_structured_output_retries` | 同上。出力の形は指定していない | 対応済み（テストあり: R） |
| 型に無いsubtype、`errors`が無い | 落ちずにエラーにする | 対応済み（テストあり: R） |
| `startup_failure_reason`（`SDKStartupFailureReason`の全部） | 理由の名前と`errors`を詳細に出す。種類ごとの案内はしない | 対応済み（テストあり: R） |
| `terminal_reason`が`completed`以外の`success`（`blocking_limit`、`rapid_refill_breaker`、`prompt_too_long`、`image_error`、`model_error`、`api_error`、`malformed_tool_use_exhausted`、`stop_hook_prevented`、`hook_stopped`、`tool_deferred`、`tool_deferred_unavailable`、`conversation_ended`、`budget_exhausted`、`five_hour_line_reached`、`structured_output_retry_exhausted`、`turn_setup_failed`） | 以前は`done`。理由を書いたエラーにする | 対応済み（テストあり: R） |
| `terminal_reason`が`max_turns` | ターン数の上限 | 対応済み（テストあり: R） |
| `terminal_reason`が`aborted_streaming`、`aborted_tools` | こちらから止めたときに出る。`aborted`で上書きする | 対応済み（テストあり: T） |
| `terminal_reason`が`background_requested` | ターミナルの操作で出る値 | 未対応（こちらからは起こせない。`done`のまま） |
| `permission_denials` | 断った呼び出しは、道具の失敗の結果として画面に出ている | 対応済み（テストなし、表示は道具の結果と同じ道） |
| 1回の起動でresultが2回 | ターン数を足し、失敗は後の成功で消さない | 対応済み（テストなし、今回変えていない） |

## stop_reason

根拠は[stop reason](https://platform.claude.com/docs/en/build-with-claude/handling-stop-reasons)。

| 状態 | 扱い | 判定 |
| --- | --- | --- |
| `end_turn`、`stop_sequence`、`tool_use` | 通常 | 対応済み（テストあり: `reducer.test.ts`） |
| `refusal` | 以前は本文が空でも`done`。断られたと書いたエラーにする | 対応済み（テストあり: R） |
| `max_tokens` | 途中で切れたと書いたエラーにする。本文は残す | 対応済み（テストあり: R） |
| `model_context_window_exceeded` | 同上 | 対応済み（テストあり: R） |
| `pause_turn` | サーバー側の道具の区切りで、Claude Codeが続ける | 未対応（resultに届くかを確かめていない。届けば`done`） |

## assistantのerror（`SDKAssistantMessageError`）

| 状態 | 扱い | 判定 |
| --- | --- | --- |
| `authentication_failed`、`oauth_org_not_allowed`、`account_on_hold`、`verification_required`、`billing_error`、`invalid_request`、`model_not_found`、`cloud_credential_error` | その場で止め、次にできることを添える | 対応済み（テストあり: R） |
| `rate_limit` | 利用上限として、その場で止める | 対応済み（テストあり: `reducer.test.ts`、R） |
| `overloaded`（529） | 以前は利用上限と出していた。利用枠とは関係が無い（[errors](https://code.claude.com/docs/en/errors)）ので、エラーにする | 対応済み（テストあり: R） |
| `server_error`、`unknown`、`max_output_tokens` | 止めずにresultで決める。Claude Codeが立て直すことがある | 対応済み（テストあり: R） |

## APIの再試行と利用上限

| 状態 | 根拠 | 扱い | 判定 |
| --- | --- | --- | --- |
| `api_retry`（過負荷、サーバーエラー、通信の`unknown`） | `SDKAPIRetryMessage` | Claude Codeが諦めるまで待つ（最大15回）。待っても直らない種類は3回を超えたら止める | 対応済み（テストあり: R） |
| `api_retry`の`rate_limit` | 同上 | 1回めで利用上限として止める。`usage_limit`があれば戻る時刻を持つ | 対応済み（テストあり: R） |
| 利用枠と関係の無い短い429 | [errors](https://code.claude.com/docs/en/errors)の「Server is temporarily limiting requests」 | `rate_limit`と届けば、利用上限として止まる | 未対応（本物の上限と確実に見分けられるかを確かめていない。利用枠を使わない側に倒している） |
| `api_retry`の`no_response` | 同上 | ほかの一時的なエラーと同じ | 対応済み（テストなし、同じ分岐） |
| `rate_limit_event`の`rejected` | `SDKRateLimitInfo` | その場で止め、戻る時刻と枠の種類を出す。画面の枠の名前に`seven_day_overage_included`と`overage`を足した | 対応済み（テストあり: `reducer.test.ts`。画面の名前はテストなし、対応表の追加だけ） |
| `rate_limit_event`の`allowed`、`allowed_warning` | 同上 | 何も出さない | 未対応（止まらない状態。残量の表示は依頼の外） |
| 追加の利用分（overage）に移れる`rejected` | `isUsingOverage`、`overageStatus` | 止める。従量の支払いを避ける | 対応済み（テストなし、今回変えていない） |
| どのアカウントも枠が無い | `chooseProfile` | 呼ばずに戻る時刻を返す | 対応済み（テストあり: `profile.test.ts`） |
| `cam usage`が返らない | `chooseProfile` | 以前は止めることもできずに待った。60秒で打ち切る | 対応済み（テストあり: `profile.test.ts`） |
| 認証がサブスクリプションでない | `SDKSystemMessage.apiKeySource` | 止める | 対応済み（テストあり: `reducer.test.ts`） |

## 文脈の超過と圧縮

| 状態 | 根拠 | 扱い | 判定 |
| --- | --- | --- | --- |
| 自動の圧縮（`compact_boundary`、`status: compacting`） | [agent-loop](https://code.claude.com/docs/en/agent-sdk/agent-loop)の「Automatic compaction」 | 番は続く。画面には「考えています」のまま出る | 未対応（圧縮中の表示は足していない） |
| 圧縮の失敗（`compact_result: failed`） | `SDKStatusMessage` | 番が失敗したら、詳細に理由を添える | 対応済み（テストあり: R） |
| 長すぎて続けられない | `terminal_reason: prompt_too_long`など | 新しい会話で頼むよう書く | 対応済み（テストあり: R） |

## システムとその他のメッセージ（`SDKMessage`の全種類）

| 種類 | 扱い | 判定 |
| --- | --- | --- |
| `system/init`の`mcp_servers`が`failed`、`needs-auth`、`disabled` | 以前はbotを立てる道具が無いまま返事をした。止めてエラーにする。`pending`では止めない | 対応済み（テストあり: R） |
| `system/session_writes_lost`（`ENOSPC`、`EDQUOT`） | 成功した返事もエラーにして、ディスクの空きを確かめるように書く | 対応済み（テストあり: R） |
| `system/model_refusal_no_fallback` | 断られた文を持つエラー | 対応済み（テストあり: R） |
| `system/model_refusal_fallback` | 別のモデルで返事が続く | 未対応（どのモデルが答えたかと、取り下げた文は画面に反映しない） |
| `system/permission_denied` | 道具の失敗の結果が画面に出る | 対応済み（テストなし、同じ道） |
| `system/task_started`、`task_updated`、`task_progress`、`background_tasks_changed` | 組み込みの`Agent`は使わない。`task_notification`だけは古い記録のために読む | 未対応（起こらない設定） |
| `system/hook_started`、`hook_progress`、`hook_response` | `includeHookEvents`を付けていないので、一部だけが届く | 未対応（hookの失敗は道具の結果かresultで分かる） |
| `system/informational`、`notification` | 読み飛ばす。止めた場合は`terminal_reason`で分かる | 未対応（ターミナル向けの知らせは出さない） |
| `system/session_state_changed`（`requires_action`）、`elicitation_complete` | 確認を出す相手がいる仕組みは使っていない | 未対応（起こらない設定） |
| `system/mirror_error`、`worker_shutting_down`、`files_persisted`、`control_request_progress` | `sessionStore`やリモートの仕組みで出る | 未対応（使っていない） |
| `system/plugin_install`、`commands_changed`、`local_command_output`、`memory_recall`、`thinking_tokens` | 進み方の知らせ | 未対応（失敗ではない） |
| `auth_status`、`tool_progress`、`tool_use_summary`、`prompt_suggestion` | 読み飛ばす。失敗はresultに出る | 未対応（resultで足りる） |
| `conversation_reset`（`/clear`） | セッションのIDが替わる | 未対応（次の番は前のIDから続く。文は失わない） |
| 知らない`type`と`subtype` | 読み飛ばす | 対応済み（テストあり: R） |

## 権限、hook

根拠は[permissions](https://code.claude.com/docs/en/agent-sdk/permissions)と[hooks](https://code.claude.com/docs/en/hooks)。

| 状態 | 扱い | 判定 |
| --- | --- | --- |
| 確認待ち | `bypassPermissions`で動かすので出ない。止めるのはhookだけ | 対応済み（テストなし、設定で出ない） |
| hookが断る | 道具の失敗として出る | 対応済み（テストあり: R、`access.test.ts`など） |
| hookの失敗と時間切れ | `onFailure: "block"`で止める側にする | 対応済み（テストなし、Claude Codeの中の動き） |
| hookが番を止める | `terminal_reason`でエラーにする | 対応済み（テストあり: R） |

## 中断、異常終了、無応答

| 状態 | 扱い | 判定 |
| --- | --- | --- |
| 持ち主の停止、`stop_bot` | `aborted` | 対応済み（テストあり: `crew.test.ts`、C） |
| 長く動き続ける | 経過時間では止めない。`timeout`は前の版の記録にだけある | 対応済み（テストあり: `crew.test.ts`） |
| 止めても流れが閉じない | 以前は終わらないまま。10秒で見切る。残ったプロセスは、次にサーバーを立てたときに止める | 対応済み（テストあり: T。プロセスを強制で止める所は未対応で、`processes.ts`の担当） |
| claudeの異常終了（終了コード、シグナル）、起動の失敗 | 例外の文とstderrの末尾を持つエラー | 対応済み（テストあり: T） |
| resultの無いまま流れが閉じる | エラー。渡した文は読まれていない扱い | 対応済み（テストあり: T） |
| エラーのresultの後にSDKが投げる | resultの中身を残す | 対応済み（テストあり: T） |
| 流れている途中で止まる、切れる | 以前は画面から消えた。流れた分を発言として記録する | 対応済み（テストあり: R、T） |
| APIの接続が切れる、返らない | Claude Codeの再試行と時間切れに任せる（`API_TIMEOUT_MS`など。[errors](https://code.claude.com/docs/en/errors)の「Automatic retries」） | 対応済み（テストなし、Claude Codeの中の動き） |
| 何も届かないまま固まる | 持ち主が停止ボタンか`stop_bot`で止めるまで、動いている扱いのまま | 未対応（自動で見つける仕組みは無い。長い道具の実行と見分けられない） |

## resumeとMCP

| 状態 | 扱い | 判定 |
| --- | --- | --- |
| 記録が無い、読めない | 頼む前に断る（`blockedBy`） | 対応済み（テストあり: `links.test.ts`、C） |
| 記録はあるがresumeに失敗する | `startup_failure_reason`か`errors`を出す。新しいセッションには切り替えない | 対応済み（テストあり: R、C） |
| MCPの接続の失敗 | 上の`system/init` | 対応済み（テストあり: R） |
| 番の途中でMCPが切れる | CoSの道具はサーバーの中のMCPで、道具の失敗として返る | 未対応（途中の切断は再現していない） |

## 番をまたぐ扱い（`Crew`）

| 状態 | 扱い | 判定 |
| --- | --- | --- |
| 利用上限、失敗した知らせの返事で待たせる（held） | 次に送るまで始めないのは変えていない。待つ物があれば、画面にそう書く（`run_finished.held`） | 対応済み（テストあり: C、`web-timeline.test.ts`。画面の文はテストなし、`verify-cos`の`limits`で目で見た） |
| 戻る時刻を過ぎた後の自動の再開 | しない（`docs/design.md`の「利用上限は再試行しません」） | 未対応（設計の決まり） |
| 読まれずに終わった文と知らせ | 以前はサーバーを立て直すと消えた。文は`run_finished.carried`に残し、次の1通と一緒に渡す。渡している途中でサーバーが何回止まっても残る | 対応済み（テストあり: C） |
| ターミナルで続けた分を足した後、控えを作り直した後の立て直し | 以前は`carried`と`held`が落ちた。会話のJSONにも残して戻し、ターミナルの1通は残した文を読んだと数えない | 対応済み（テストあり: C、`replay.test.ts`） |
| 返事の途中でサーバーが止まる | `interrupted`で閉じ、知らせと、途中で足した文を渡し直す。返事の始まりの文は渡し直さない | 対応済み（テストあり: `crew.test.ts`、C） |
| 前から引き継いだ文を渡している途中でサーバーが止まる | 古い指示だけが動かないように、自分からは始めない。引き継いだ文、始まりの文、途中で足した文を残し、次の1通と一緒に渡す。同じ文が2回届くことがある | 対応済み（テストあり: C） |
| botが動いている間にサーバーが止まる | `aborted`で閉じ、作った物を書く | 対応済み（テストあり: `crew.test.ts`、C） |
| `job_finished`の後、控えを保存する前に止まる | 以前は「動いている」のまま。立て直しで直す | 対応済み（テストあり: C） |
| 立て直した後の、まだCoSに渡していないbotの結果 | 次の1通と一緒に渡す | 未対応（自分からは知らせない。設計の決まり。画面のカードには出る） |
| botの後片付け（記憶、worktree、担当、合格の控え）の失敗 | 以前はbotが終わらないままになり得た。失敗を報告に添えて終える | 対応済み（テストあり: C） |
| 定義や設定を読めず、botを始められない | 以前は「動いている」のまま。エラーで閉じ、`start_bot`と`tell_bot`は失敗を返す | 対応済み（テストあり: C） |
| botの終わり際に指示が届く | 続きから動かす。始められないときは、前の報告と届いていない数を添えて、頼んだ側に知らせる | 対応済み（テストあり: C） |
| 返事の後始末で例外（控えを保存できないなど） | 以前は処理されない例外。記録して待つ | 対応済み（テストあり: C） |
| 止まったbotに届いていない指示 | 読まれなかった分も数えて知らせる | 対応済み（テストあり: C） |
| 同時の数の空き待ち（`maxBots`を設定したとき）で止める | 待ちから外す | 対応済み（テストあり: `slots.test.ts`、C） |
| 会話のログを書けない | `EventLog`の側 | 未対応（`events.ts`の担当の範囲） |

## 確かめられていない範囲

- 本物のAPIのエラー、利用上限、過負荷、圧縮の失敗、ディスクの不足は起こしていません。型と公式の文書から作ったメッセージで確かめています
- `terminal_reason`と`stop_reason`の各値が、どのresultに実際に付くかは確かめていません
- 本物のClaude Code（2.1.358）で確かめたのは、ふつうの短い返事1回だけです。MCPが`connected`、`terminal_reason`が`completed`で、`done`になりました
