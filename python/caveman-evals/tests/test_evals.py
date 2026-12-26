import asyncio
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from caveman_evals import (
    Eval,
    ScoreResult,
    contains,
    exact_match,
    tool_called,
    traced,
    wrap_agent,
    wrap_openai,
)


class FakeOpenAI:
    def __init__(self) -> None:
        self.chat = SimpleNamespace(
            completions=SimpleNamespace(create=self._create),
        )

    def _create(self, **kwargs):
        return SimpleNamespace(
            choices=[SimpleNamespace(message=SimpleNamespace(content="refund $12 processed"))],
            usage=SimpleNamespace(prompt_tokens=40, completion_tokens=10),
        )


class TestCavemanEvalsPy(unittest.TestCase):
    def test_local_eval_with_wrappers_and_trials(self) -> None:
        client = wrap_openai(FakeOpenAI())

        def task(inp):
            order = traced("lookup_order", lambda oid: {"id": oid, "amount": 12}, inp["order_id"])
            res = client.chat.completions.create(
                model="gpt-4o-mini",
                messages=[{"role": "user", "content": f"Refund {order['amount']}"}],
            )
            return res.choices[0].message.content

        with tempfile.TemporaryDirectory() as tmp:
            res = Eval(
                "support-py",
                data=[
                    {"item_key": "t1", "input": {"order_id": "o1"}, "expected": "refund $12 processed"},
                    {"item_key": "t2", "input": {"order_id": "o2"}, "expected": "refund $12 processed"},
                ],
                task=task,
                scorers=[
                    exact_match(),
                    contains(["$12"]),
                    tool_called(["lookup_order"]),
                ],
                trials=2,
                concurrency=2,
                local_cache_path=Path(tmp) / "last-run.json",
            )
            self.assertEqual(len(res.results), 4)
            self.assertEqual(res.summary["scores"]["exact_match"]["mean"], 1.0)
            self.assertEqual(res.summary["scores"]["tool_called"]["pass_pow_k"], 1.0)
            # Verify inline spans captured both lookup_order tool and openai LLM call
            kinds = [s["kind"] for s in res.results[0]["spans"]]
            self.assertIn("tool", kinds)
            self.assertIn("llm", kinds)
            self.assertEqual(res.results[0]["metrics"]["input_tokens"], 40)

    def test_wrap_agent_records_nested_agent_and_generator_spans(self) -> None:
        @lambda f: wrap_agent("stream_agent", f)
        def stream_agent(prompt: str):
            yield "hello "
            yield prompt

        with tempfile.TemporaryDirectory() as tmp:
            res = Eval(
                "agent-py",
                data=[{"item_key": "g1", "input": "world", "expected": "hello world"}],
                task=stream_agent,
                scorers=[exact_match()],
                local_cache_path=Path(tmp) / "last-run.json",
            )
            self.assertEqual(res.summary["scores"]["exact_match"]["mean"], 1.0)
            spans = res.results[0]["spans"]
            self.assertEqual(len(spans), 1)
            self.assertEqual(spans[0]["kind"], "agent")
            self.assertEqual(spans[0]["metrics"]["chunks"], 2)

    def test_async_wrap_agent_through_eval_nests_child_spans(self) -> None:
        async def child(x):
            return x + 1

        async def agent(x):
            return await traced("child", child, x)

        with tempfile.TemporaryDirectory() as tmp:
            res = Eval(
                "async-agent-py",
                data=[{"item_key": "a1", "input": 1, "expected": 2}],
                task=wrap_agent("agent", agent),
                scorers=[exact_match()],
                local_cache_path=Path(tmp) / "last-run.json",
            )
        r = res.results[0]
        self.assertEqual(r["status"], "completed", r["error"])
        self.assertEqual(r["output"], 2)
        by_name = {s["name"]: s for s in r["spans"]}
        self.assertEqual(by_name["child"]["parent_id"], by_name["agent"]["span_id"])
        self.assertNotIn("parent_id", by_name["agent"])

    def test_concurrent_traced_gather_attaches_children_to_own_parent(self) -> None:
        async def child(x):
            await asyncio.sleep(0)
            return x

        async def parent(x):
            await asyncio.sleep(0)
            return await traced("child", child, x)

        def task(_inp):
            async def main():
                return await asyncio.gather(
                    traced("p1", parent, 1, kind="agent"),
                    traced("p2", parent, 2, kind="agent"),
                )

            return asyncio.run(main())

        with tempfile.TemporaryDirectory() as tmp:
            res = Eval("gather-py", data=[{"item_key": "g", "input": 0}], task=task,
                       local_cache_path=Path(tmp) / "last-run.json")
        r = res.results[0]
        self.assertEqual(r["status"], "completed", r["error"])
        self.assertEqual(r["output"], [1, 2])
        spans = r["spans"]
        for pname, val in (("p1", 1), ("p2", 2)):
            p = next(s for s in spans if s["name"] == pname)
            c = next(s for s in spans if s["name"] == "child" and s["output"] == val)
            self.assertEqual(c["parent_id"], p["span_id"])

    def test_async_exception_propagates_unmasked(self) -> None:
        async def boom(_x):
            raise KeyError("boom")

        for wrapper in (
            lambda f: (lambda x: traced("t", f, x)),
            lambda f: wrap_agent("a", f),
        ):
            with tempfile.TemporaryDirectory() as tmp:
                res = Eval("err-py", data=[{"item_key": "e", "input": 1}], task=wrapper(boom),
                           local_cache_path=Path(tmp) / "last-run.json")
            r = res.results[0]
            self.assertEqual(r["status"], "error")
            self.assertIn("boom", r["error"])
            self.assertNotIn("different Context", r["error"])
            self.assertIn("boom", r["spans"][0]["error"])

    def test_sync_exception_resets_parent_span(self) -> None:
        from caveman_evals import _current_parent_span

        def bad(_x):
            raise ValueError("sync boom")

        for call in (lambda: traced("t", bad, 1), lambda: wrap_agent("a", bad)(1)):
            with self.assertRaises(ValueError):
                call()
            self.assertIsNone(_current_parent_span.get())


if __name__ == "__main__":
    unittest.main()
