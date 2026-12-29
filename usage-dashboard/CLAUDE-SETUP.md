# Claudeの使用量の取得（Claude Code の statusLine）

AI使用量ダッシュボードの「Claude」欄に出す値を、Claude Code から受け取って保存するしくみです。
Claude Code の公式の [statusLine](https://code.claude.com/docs/en/statusline#rate-limit-usage) が受け取る `rate_limits.five_hour`（5時間枠）と `rate_limits.seven_day`（週間枠）の使用率を、PC内のファイルに書きます。

## しくみ

- Claude Code は、やり取りのたびに statusLine のコマンドを動かし、使用率などをJSONで渡します。`claude-statusline.js` はそこから枠ごとの使用率とリセット時刻だけを取り出して保存します
- 保存先：`%USERPROFILE%\.agent-communication-mcp\usage\claude.json`（`AGENT_COMM_DATA_DIR` を設定している場合はその下の `usage\claude.json`）
- 保存する内容は、使用率・リセット時刻・受け取った時刻だけです。トークン数、会話、受け取ったJSONそのものは保存しません
- 使用量を取るためだけにモデルへ問い合わせることはありません。追加の料金もかかりません
- 書き込みは一時ファイルを経由して置き換えるので、途中まで書かれたファイルを読むことはありません

```json
{
  "provider": "claude",
  "observedAt": "2026-12-29T12:00:00.000Z",
  "limits": [
    { "id": "five_hour", "label": "5時間枠", "usedPercent": 23.5, "resetsAt": "2026-12-29T16:00:00.000Z", "windowMinutes": 300 },
    { "id": "seven_day", "label": "週間枠", "usedPercent": 42, "resetsAt": "2027-01-03T16:00:00.000Z", "windowMinutes": 10080 }
  ]
}
```

### 値が取れないとき

- `rate_limits` が渡されるのは、Claude の Pro・Max・Ultra のプランで、そのセッションで最初の応答を受け取ったあとだけです（公式の説明による）。Free のときや、Claude Code を開いた直後は渡されないので、ファイルは書かず、前回の値をそのまま残します。ダッシュボードには古い値として表示されます
- 渡されなかった枠は、推測で作りません。たとえば5時間枠だけが渡されたときは、5時間枠だけを保存します
- `observedAt` は、Claude Code からこの値を受け取った時刻です。Claude Code を使っていない間は更新されないので、ダッシュボードでは古い値になります
- 複数の Claude Code を同時に開いている場合は、最後に動いたものの値が残ります

## 設定のしかた

必要なもの：Node.js 22以上、Claude Code（ターミナル版）

### statusLine をまだ設定していない場合

リポジトリのフォルダにある `claude-usage-setup.cmd` をダブルクリックします。
`%USERPROFILE%\.claude\settings.json` に statusLine が無いときだけ、次の設定を追加します（元のファイルは `settings.json.bak-日時` として残します）。

```json
{
  "statusLine": {
    "type": "command",
    "command": "node \"C:/Users/あなた/agent-board/usage-dashboard/claude-statusline.js\""
  }
}
```

追加したら Claude Code を開き直し、何か1回やり取りすると `usage\claude.json` ができます。画面の下には `[Opus] 5h 23.5% · 週 42%` のような1行が出ます。

手で設定する場合は、上の内容を `settings.json` に足してください。パスの区切りは `/` にします（Git Bash が入っているPCでは `\` が消えてしまうため。公式の説明による）。
`node` は PATH から探すので、Node.js をインストールしたときの既定のままで動きます。

設定を変えずに状態だけ確かめたいときは、`node usage-dashboard\claude-setup.js`（`--apply` なし）を実行します。

### すでに statusLine を設定している場合

`claude-usage-setup.cmd` は既存の設定を書き換えません。今の表示を残したまま使うには、`command` の先頭に `node ".../claude-statusline.js" --` を足し、その後ろに元のコマンドを続けます。

```json
"command": "node \"C:/Users/あなた/agent-board/usage-dashboard/claude-statusline.js\" -- powershell -NoProfile -File C:/Users/あなた/.claude/statusline.ps1"
```

`claude-statusline.js` が使用量を保存したあと、受け取ったJSONをそのまま元のコマンドに渡し、元のコマンドの表示を出します。元のコマンドが動かなかったときは、こちらの1行を出します。

- `--` の後ろが複数の語なら、そのまま引数として起動します（上の例）
- `--` の後ろを `"..."` でくくって1つにすると、シェル（Windows では cmd.exe）で動かします

### 元に戻す

`settings.json` から `statusLine` を消すか、Claude Code で `/statusline delete` を実行します。保存されたファイル（`usage\claude.json`）は消してかまいません。

### 保存先を変える

`AGENT_COMM_DATA_DIR` を使う場合、Claude Code を起動する環境にもその値が必要です。設定しにくいときは、`command` に `--data-dir=C:/path/to/data` を足します（`--` より前に書きます）。

## うまくいかないとき

- `claude --debug` で起動すると、statusLine のエラーが記録されます。保存に失敗したときは「使用量を保存できませんでした」と出ます
- 会社などで `allowManagedHooksOnly` や `disableAllHooks` が設定されていると、自分の statusLine は動きません（公式の説明による）
- プロジェクトの `.claude/settings.json` に別の statusLine があると、そちらが優先されます

## テスト

```
node --test usage-dashboard/claude-statusline.test.js
```

共通ダッシュボード（`usage-dashboard/dashboard.js`）があるときは、その読み込み処理で読めることも確かめます。無いときはその1件を飛ばします。
