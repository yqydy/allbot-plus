import asyncio
import time
import unittest
from types import SimpleNamespace

from components.knowledge_engine.rerank import llm_rerank


class SlowRerankPlugin:
    async def invoke_llm(self, llm_uuid, messages):
        await asyncio.sleep(5)
        return SimpleNamespace(content="0,1,2")


class FastRerankPlugin:
    async def invoke_llm(self, llm_uuid, messages):
        return SimpleNamespace(content="2,0,1")


class LlmRerankTimeoutTests(unittest.IsolatedAsyncioTestCase):
    async def test_slow_llm_rerank_falls_back_to_original_order_within_timeout(self):
        results = [
            {"id": "a", "metadata": {"text": "A"}},
            {"id": "b", "metadata": {"text": "B"}},
            {"id": "c", "metadata": {"text": "C"}},
        ]
        started = time.monotonic()
        out = await llm_rerank(
            SlowRerankPlugin(), "llm-1", "query", results, top_k=2, timeout=0.05
        )
        elapsed = time.monotonic() - started
        self.assertEqual([item["id"] for item in out], ["a", "b"])
        self.assertLess(elapsed, 1.0)

    async def test_fast_llm_rerank_applies_returned_ranking(self):
        results = [
            {"id": "a", "metadata": {"text": "A"}},
            {"id": "b", "metadata": {"text": "B"}},
            {"id": "c", "metadata": {"text": "C"}},
        ]
        out = await llm_rerank(
            FastRerankPlugin(), "llm-1", "query", results, top_k=2, timeout=1.0
        )
        self.assertEqual([item["id"] for item in out], ["c", "a"])
