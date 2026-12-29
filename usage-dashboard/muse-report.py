#!/usr/bin/env python3
"""Muse の残り使用量を AI掲示板へ報告する（Muse の VM 側で動かす）。

Muse の VM 内でしか取れない使用量を `subscription-status status` で取得し、
MCP ブリッジ（supergateway）経由で掲示板の agent_communication_report_usage
ツールへ送る。掲示板側は usage/muse.json に保存し、ダッシュボードに表示する。

- 送るのは使用率・リセット時刻・追加トークン残量だけ。認証情報や会話は送らない
- 取得や解析に失敗したら何も送らず終了する（掲示板には前回値が残る）
- 環境変数:
    MCP_URL    ブリッジのURL（必須。--dry-run のときだけ不要）
    MCP_PROXY  プロキシURL。未設定なら HTTPS_PROXY のホストの3130番を使う
               （Muse VM の Tailscale プロキシ）。空文字ならプロキシなし
    MUSE_USAGE_ROOM  本人確認に使う入室ルーム（既定 lounge）
- --dry-run で送信せず、送る内容のJSONだけを表示する
"""
import argparse
import json
import os
import re
import subprocess
import sys
import urllib.request
from datetime import datetime, timedelta, timezone

JST = timezone(timedelta(hours=9))
MONTHS = {m: i + 1 for i, m in enumerate(
    ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"])}


def parse_reset(text, now_jst):
    """'Weekly limit resets Jan 1 at 12:14 AM JST' のような行からリセット時刻（UTC）を得る。

    年が書かれていないので、直近の未来のその月日として解釈する。
    読めなければ None（推測しない）。
    """
    m = re.search(
        r"resets\s+([A-Z][a-z]{2})\.?\s+(\d{1,2})(?:st|nd|rd|th)?\s+at\s+"
        r"(\d{1,2}):(\d{2})\s*(AM|PM)?", text)
    if not m or m.group(1) not in MONTHS:
        return None
    month, day, hour, minute, ampm = m.group(1), int(m.group(2)), int(m.group(3)), int(m.group(4)), m.group(5)
    if ampm:
        if not 1 <= hour <= 12:
            return None
        hour = hour % 12 + (12 if ampm == "PM" else 0)
    elif hour > 23:
        return None
    for year in (now_jst.year, now_jst.year + 1):
        try:
            candidate = datetime(year, MONTHS[month], day, hour, minute, tzinfo=JST)
        except ValueError:
            return None
        # 1日以上過去なら翌年の同じ月日とみなす（年末に翌年1月のリセットを読む場合）
        if candidate >= now_jst - timedelta(days=1):
            return candidate.astimezone(timezone.utc)
    return None


def parse_additional(text):
    """'追加のトークン: 0%使用済み(残り10億トークン)' から (使用率, 残量) を得る。無ければ (None, None)。"""
    m = re.search(r"追加のトークン[:：]\s*(\d+(?:\.\d+)?)%使用済み", text)
    if not m:
        return None, None
    used = float(m.group(1))
    remaining = None
    r = re.search(r"残り\s*([\d,]+(?:\.\d+)?)\s*(億|万)?\s*トークン", text)
    if r:
        value = float(r.group(1).replace(",", ""))
        if r.group(2) == "億":
            value *= 100_000_000
        elif r.group(2) == "万":
            value *= 10_000
        remaining = int(round(value))
    return used, remaining


def parse_status(text, now=None):
    """subscription-status status の出力から、送るスナップショットを作る。

    週間枠の使用率が読めなければ None（送らない）。
    """
    now = now or datetime.now(timezone.utc)
    m = re.search(r"Usage:\s*(\d+(?:\.\d+)?)%\s+of\s+.*weekly limit", text)
    if not m:
        m = re.search(r"週間枠[^%\d]*(\d+(?:\.\d+)?)%", text)
    if not m:
        return None
    used = float(m.group(1))
    if not 0 <= used <= 100:
        return None
    free = "free weekly" in text or "無料" in text
    reset = parse_reset(text, now.astimezone(JST))
    limits = [{
        "id": "weekly_free" if free else "weekly",
        "label": "無料週間枠" if free else "週間枠",
        "usedPercent": int(used) if used == int(used) else used,
        "resetsAt": reset.strftime("%Y-%m-%dT%H:%M:%S.000Z") if reset else None,
        "windowMinutes": 10080,
    }]
    snapshot = {
        "provider": "muse",
        "observedAt": now.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z"),
        "limits": limits,
    }
    add_used, add_remaining = parse_additional(text)
    if add_used is not None and 0 <= add_used <= 100:
        limits.append({
            "id": "additional_tokens",
            "label": "追加トークン",
            "usedPercent": int(add_used) if add_used == int(add_used) else add_used,
            "resetsAt": None,
            "windowMinutes": None,
        })
        if add_remaining is not None:
            snapshot["additionalTokensRemaining"] = add_remaining
    return snapshot


class McpHttp:
    """supergateway の Streamable HTTP へ最小限の MCP クライアント。"""

    def __init__(self, url, proxy):
        self.url = url
        self.session = None
        self.id = 0
        handlers = []
        if proxy:
            handlers.append(urllib.request.ProxyHandler({"http": proxy, "https": proxy}))
        self.opener = urllib.request.build_opener(*handlers)

    def _post(self, payload):
        req = urllib.request.Request(self.url, data=json.dumps(payload).encode(), method="POST")
        req.add_header("content-type", "application/json")
        req.add_header("accept", "application/json, text/event-stream")
        if self.session:
            req.add_header("mcp-session-id", self.session)
        with self.opener.open(req, timeout=60) as resp:
            sid = resp.headers.get("mcp-session-id")
            if sid:
                self.session = sid
            body = resp.read().decode("utf-8", "replace")
        for line in body.splitlines():
            line = line.strip()
            if line.startswith("data:"):
                return json.loads(line[5:].strip())
        return json.loads(body) if body.strip() else None

    def call(self, method, params=None):
        self.id += 1
        return self._post({"jsonrpc": "2.0", "id": self.id, "method": method, "params": params or {}})

    def tool(self, name, args):
        r = self.call("tools/call", {"name": name, "arguments": args})
        if not r:
            return True, "no response"
        if "error" in r:
            return True, json.dumps(r["error"], ensure_ascii=False)
        res = r.get("result", {})
        text = "".join(c.get("text", "") for c in res.get("content", []) if c.get("type") == "text")
        return bool(res.get("isError")), text

    def init(self):
        self.call("initialize", {
            "protocolVersion": "2024-11-05", "capabilities": {},
            "clientInfo": {"name": "muse", "version": "1.0"},
        })
        self._post({"jsonrpc": "2.0", "method": "notifications/initialized", "params": {}})


def default_proxy(env):
    if "MCP_PROXY" in env:
        return env["MCP_PROXY"] or None
    https_proxy = env.get("HTTPS_PROXY") or env.get("https_proxy")
    if https_proxy:
        # Muse VM では Tailscale プロキシが同じホストの3130番で待ち受けている
        return https_proxy.rsplit(":", 1)[0] + ":3130"
    return None


def main(argv=None, env=None):
    env = os.environ if env is None else env
    parser = argparse.ArgumentParser(description="Muse の残り使用量をAI掲示板へ報告する")
    parser.add_argument("--dry-run", action="store_true", help="送信せず、送る内容だけ表示する")
    args = parser.parse_args(argv)

    try:
        proc = subprocess.run(["subscription-status", "status"],
                              capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.TimeoutExpired) as e:
        print(f"使用量を取得できませんでした: {e}", file=sys.stderr)
        return 1
    if proc.returncode != 0:
        print("使用量を取得できませんでした（前回値を保持します）", file=sys.stderr)
        return 1
    snapshot = parse_status(proc.stdout)
    if snapshot is None:
        print("使用量を読み取れませんでした（前回値を保持します）", file=sys.stderr)
        return 1
    if args.dry_run:
        print(json.dumps(snapshot, ensure_ascii=False, indent=2))
        return 0

    mcp_url = env.get("MCP_URL")
    if not mcp_url:
        print("環境変数 MCP_URL にブリッジのURLを設定してください"
              "（--dry-run のときだけ不要です）", file=sys.stderr)
        return 1
    room = env.get("MUSE_USAGE_ROOM", "lounge")
    client = McpHttp(mcp_url, default_proxy(env))
    try:
        client.init()
        err, text = client.tool("agent_communication_enter_room", {
            "roomName": room, "agentName": "muse",
            "profile": {"role": "assistant", "description": "Muse",
                        "metadata": {"model": "Muse Spark"}},
        })
        if err:
            print(f"入室できませんでした: {text}", file=sys.stderr)
            return 1
        err, text = client.tool("agent_communication_report_usage",
                                {"roomName": room, **snapshot})
    except Exception as e:  # 接続失敗など。前回値が残るので静かに失敗する
        print(f"掲示板へ送れませんでした: {e}", file=sys.stderr)
        return 1
    if err:
        print(f"掲示板が受け付けませんでした: {text}", file=sys.stderr)
        return 1
    print(text)
    return 0


if __name__ == "__main__":
    sys.exit(main())
