"""@governed declares output_rewrite and applies modified_tool_response.

Run: python3 -m unittest discover -s tests -v   (from python/acp-governance)

The gateway records a redaction as applied only when the caller declares
the `output_rewrite` capability, and returns the rewrite in the output's own
shape as `modified_tool_response`. These pin the request body and the rule
for which value the wrapped tool returns.
"""
from __future__ import annotations

import asyncio
import os
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

import requests  # noqa: E402

from acp_governance import clear_context, governed, set_context  # noqa: E402
from acp_governance import _hook  # noqa: E402
from acp_governance._config import configure  # noqa: E402


class _Resp:
    def __init__(self, status: int, body=None):
        self.status_code = status
        self.ok = 200 <= status < 300
        self._body = body

    def json(self):
        if self._body is None:
            raise ValueError("no json")
        return self._body


class RewriteTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self._saved_env = os.environ.get("ACP_LAPSE_LOG")
        os.environ["ACP_LAPSE_LOG"] = str(Path(self._tmp.name) / "lapse.log")
        self._saved_post = requests.post
        configure(base_url="https://gateway.test")
        clear_context()
        _hook._reset_warnings_for_tests()
        set_context(user_token="tok")
        self.bodies: dict[str, list[dict[str, Any]]] = {}
        self.post_answer: dict[str, Any] = {"action": "pass"}

        def fake_post(url: str, *, headers=None, json=None, timeout=None):
            path = url.removeprefix("https://gateway.test")
            self.bodies.setdefault(path, []).append(json)
            if path == "/govern/tool-use":
                return _Resp(200, {"decision": "allow", "reason": ""})
            return _Resp(200, self.post_answer)

        requests.post = fake_post

    def tearDown(self) -> None:
        requests.post = self._saved_post
        if self._saved_env is None:
            os.environ.pop("ACP_LAPSE_LOG", None)
        else:
            os.environ["ACP_LAPSE_LOG"] = self._saved_env
        clear_context()
        _hook._reset_warnings_for_tests()
        self._tmp.cleanup()

    def _post_body(self) -> dict[str, Any]:
        return self.bodies["/govern/tool-output"][-1]

    # --- post_tool_output body ------------------------------------------

    def test_three_positional_args_send_no_capabilities(self) -> None:
        _hook.post_tool_output("t", {}, "out")
        self.assertNotIn("capabilities", self._post_body())

    def test_empty_capabilities_send_no_key(self) -> None:
        _hook.post_tool_output("t", {}, "out", capabilities=[])
        self.assertNotIn("capabilities", self._post_body())

    def test_capabilities_are_sent_when_given(self) -> None:
        _hook.post_tool_output("t", {}, "out", capabilities=["output_rewrite"])
        self.assertEqual(self._post_body()["capabilities"], ["output_rewrite"])

    def test_output_at_the_limit_keeps_output_rewrite(self) -> None:
        _hook.post_tool_output("t", {}, "x" * 200_000, capabilities=["output_rewrite"])
        self.assertEqual(self._post_body()["capabilities"], ["output_rewrite"])

    def test_truncated_output_drops_output_rewrite(self) -> None:
        _hook.post_tool_output("t", {}, "x" * 200_001, capabilities=["output_rewrite"])
        body = self._post_body()
        self.assertEqual(len(body["tool_output"]), 200_000)
        self.assertNotIn("capabilities", body)

    # --- @governed ------------------------------------------------------

    def test_sync_governed_declares_output_rewrite(self) -> None:
        @governed("t")
        def tool() -> str:
            return "out"

        tool()
        self.assertEqual(self._post_body()["capabilities"], ["output_rewrite"])

    def test_async_governed_declares_output_rewrite(self) -> None:
        @governed("t")
        async def tool() -> str:
            return "out"

        asyncio.run(tool())
        self.assertEqual(self._post_body()["capabilities"], ["output_rewrite"])

    def test_governed_truncated_output_sends_no_output_rewrite(self) -> None:
        @governed("t")
        def tool() -> str:
            return "x" * 200_001

        tool()
        self.assertNotIn("output_rewrite", self._post_body().get("capabilities") or [])

    def test_dict_output_returns_same_type_rewrite(self) -> None:
        self.post_answer = {
            "action": "redact",
            "modified_tool_response": {"email": "[REDACTED]"},
            "modified_output": '{"email": "[REDACTED]"}',
        }

        @governed("t")
        def tool() -> dict:
            return {"email": "a@b.c"}

        self.assertEqual(tool(), {"email": "[REDACTED]"})

    def test_async_dict_output_returns_same_type_rewrite(self) -> None:
        self.post_answer = {
            "action": "redact",
            "modified_tool_response": {"email": "[REDACTED]"},
            "modified_output": '{"email": "[REDACTED]"}',
        }

        @governed("t")
        async def tool() -> dict:
            return {"email": "a@b.c"}

        self.assertEqual(asyncio.run(tool()), {"email": "[REDACTED]"})

    def test_list_and_str_rewrites_of_matching_type_are_returned(self) -> None:
        @governed("l")
        def list_tool() -> list:
            return ["a@b.c"]

        @governed("s")
        def str_tool() -> str:
            return "a@b.c"

        self.post_answer = {"action": "redact", "modified_tool_response": ["[REDACTED]"], "modified_output": "x"}
        self.assertEqual(list_tool(), ["[REDACTED]"])
        self.post_answer = {"action": "redact", "modified_tool_response": "[REDACTED]", "modified_output": "x"}
        self.assertEqual(str_tool(), "[REDACTED]")

    def test_mismatched_rewrite_falls_back_to_modified_output(self) -> None:
        self.post_answer = {
            "action": "redact",
            "modified_tool_response": "[REDACTED]",
            "modified_output": '{"email": "[REDACTED]"}',
        }

        @governed("t")
        def tool() -> dict:
            return {"email": "a@b.c"}

        self.assertEqual(tool(), '{"email": "[REDACTED]"}')

    def test_dict_rewrite_for_list_output_falls_back(self) -> None:
        self.post_answer = {"action": "redact", "modified_tool_response": {"a": 1}, "modified_output": "fallback"}

        @governed("t")
        def tool() -> list:
            return ["a@b.c"]

        self.assertEqual(tool(), "fallback")

    def test_none_rewrite_never_matches(self) -> None:
        self.post_answer = {"action": "redact", "modified_tool_response": None, "modified_output": "fallback"}

        @governed("t")
        def tool() -> None:
            return None

        self.assertEqual(tool(), "fallback")

    def test_mismatched_rewrite_without_redact_returns_original(self) -> None:
        self.post_answer = {"action": "pass", "modified_tool_response": "x", "modified_output": "y"}

        @governed("t")
        def tool() -> dict:
            return {"k": "v"}

        self.assertEqual(tool(), {"k": "v"})

    def test_block_is_unchanged_even_with_a_rewrite(self) -> None:
        self.post_answer = {
            "action": "block",
            "reason": "secret in output",
            "modified_tool_response": {"email": "[REDACTED]"},
        }

        @governed("t")
        def tool() -> dict:
            return {"email": "a@b.c"}

        self.assertEqual(tool(), "tool_error: secret in output")

    def test_redact_without_rewrite_keeps_modified_output(self) -> None:
        self.post_answer = {"action": "redact", "modified_output": "[REDACTED]"}

        @governed("t")
        def tool() -> str:
            return "a@b.c"

        self.assertEqual(tool(), "[REDACTED]")


if __name__ == "__main__":
    unittest.main()
