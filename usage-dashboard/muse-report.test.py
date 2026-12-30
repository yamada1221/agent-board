#!/usr/bin/env python3
"""muse-report.py の解析テスト。実行: python3 usage-dashboard/muse-report.test.py"""
import importlib.util
import pathlib
import unittest
from unittest import mock
from datetime import datetime, timezone

spec = importlib.util.spec_from_file_location(
    "muse_report", pathlib.Path(__file__).with_name("muse-report.py"))
muse_report = importlib.util.module_from_spec(spec)
spec.loader.exec_module(muse_report)

NOW = datetime(2026, 12, 29, 13, 0, tzinfo=timezone.utc)  # JST 22:00
SAMPLE = """The user does not have a subscription.
Usage: 47% of free weekly limit.
Weekly limit resets Jan 1 at 12:14 AM JST
追加のトークン: 0%使用済み(残り10億トークン)
"""


class ParseStatusTest(unittest.TestCase):
    def test_weekly_and_additional(self):
        s = muse_report.parse_status(SAMPLE, NOW)
        self.assertEqual(s["provider"], "muse")
        self.assertEqual(s["observedAt"], "2026-12-29T13:00:00.000Z")
        self.assertEqual(s["limits"][0], {
            "id": "weekly_free", "label": "無料週間枠", "usedPercent": 47,
            # 2027-01-01 00:14 JST = 2026-12-31T15:14Z（年またぎ）
            "resetsAt": "2026-12-31T15:14:00.000Z", "windowMinutes": 10080,
        })
        self.assertEqual(s["limits"][1]["id"], "additional_tokens")
        self.assertEqual(s["limits"][1]["usedPercent"], 0)
        self.assertEqual(s["additionalTokensRemaining"], 1_000_000_000)

    def test_without_additional(self):
        s = muse_report.parse_status(
            "Usage: 12.5% of weekly limit.\nWeekly limit resets Dec 31 at 11:59 PM JST\n", NOW)
        self.assertEqual(len(s["limits"]), 1)
        self.assertEqual(s["limits"][0]["id"], "weekly")
        self.assertEqual(s["limits"][0]["usedPercent"], 12.5)
        self.assertEqual(s["limits"][0]["resetsAt"], "2026-12-31T14:59:00.000Z")
        self.assertNotIn("additionalTokensRemaining", s)

    def test_unreadable_returns_none(self):
        self.assertIsNone(muse_report.parse_status("no usage here", NOW))
        self.assertIsNone(muse_report.parse_status("Usage: 150% of free weekly limit.", NOW))

    def test_reset_unreadable_is_null_not_guessed(self):
        s = muse_report.parse_status("Usage: 3% of free weekly limit.", NOW)
        self.assertIsNone(s["limits"][0]["resetsAt"])

    def test_additional_units(self):
        self.assertEqual(muse_report.parse_additional("追加のトークン: 25%使用済み(残り3万トークン)"),
                         (25.0, 30_000))
        self.assertEqual(muse_report.parse_additional("追加のトークン: 1%使用済み(残り1,234トークン)"),
                         (1.0, 1234))
        self.assertEqual(muse_report.parse_additional("なし"), (None, None))


class McpUrlRequiredTest(unittest.TestCase):
    def fake_status(self):
        return mock.Mock(returncode=0, stdout=SAMPLE)

    def test_missing_mcp_url_is_error(self):
        with mock.patch.object(muse_report.subprocess, "run", return_value=self.fake_status()):
            self.assertEqual(muse_report.main([], env={}), 1)

    def test_dry_run_needs_no_mcp_url(self):
        with mock.patch.object(muse_report.subprocess, "run", return_value=self.fake_status()):
            self.assertEqual(muse_report.main(["--dry-run"], env={}), 0)


if __name__ == "__main__":
    unittest.main()
