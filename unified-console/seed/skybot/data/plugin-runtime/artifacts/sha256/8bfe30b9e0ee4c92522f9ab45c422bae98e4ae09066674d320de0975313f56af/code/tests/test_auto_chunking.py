import unittest

from components.knowledge_engine.chunker import (
    chunk_text_sections,
    display_document_name,
)
from components.knowledge_engine.strategies.chunk import ChunkStrategy


PRODUCT_TEXT = (
    "一、全麦面包\n"
    "产品定位：国民刚需粗粮代餐吐司，店铺爆款早餐主食。\n"
    "保质期：常温30天\n"
    "二、黑麦面包\n"
    "核心卖点：添加优质黑麦粉，谷物膳食纤维含量更高。\n"
    "保质期：常温30天\n"
)

COMPANY_TEXT = (
    "一、公司基础信息\n"
    "企业名称：摸着良心不会痛公司\n"
    "二、公司核心优势\n"
    "1、工厂直供，极致性价比\n"
    "自有烘焙生产线，无中间商层层加价。\n"
    "2、用料扎实，主打健康粗粮\n"
    "主打粗粮、低甜、干净配方。\n"
    "三、通用说明\n"
    "1、本店所有面包点心均为工厂直发，物美价廉、无套路，日常囤货性价比极高；\n"
    "2、烘焙食品为短保生鲜类，收到货如有破损、漏袋、发霉等质量问题，拍照即可售后处理；\n"
)


class AutoSectionChunkingTests(unittest.TestCase):
    def test_splits_by_chinese_numbered_product_headings_with_prefix(self):
        chunks = chunk_text_sections(
            PRODUCT_TEXT, 512, 50, document_name="摸着良心不会痛商品介绍"
        )
        self.assertEqual([c.heading for c in chunks], ["全麦面包", "黑麦面包"])
        self.assertEqual([c.heading_path for c in chunks], ["全麦面包", "黑麦面包"])
        self.assertTrue(chunks[0].text.startswith("文档：摸着良心不会痛商品介绍\n标题：全麦面包\n"))
        self.assertIn("产品定位：国民刚需粗粮代餐吐司", chunks[0].text)
        self.assertNotIn("黑麦面包", chunks[0].text)
        self.assertIn("核心卖点：添加优质黑麦粉", chunks[1].text)

    def test_short_numbered_subheadings_split_but_long_list_items_stay_body(self):
        chunks = chunk_text_sections(COMPANY_TEXT, 512, 50, document_name="公司介绍")
        self.assertEqual(
            [(c.heading, c.heading_path) for c in chunks],
            [
                ("公司基础信息", "公司基础信息"),
                ("工厂直供，极致性价比", "公司核心优势 > 工厂直供，极致性价比"),
                ("用料扎实，主打健康粗粮", "公司核心优势 > 用料扎实，主打健康粗粮"),
                ("通用说明", "通用说明"),
            ],
        )
        generic = chunks[-1].text
        self.assertIn("1、本店所有面包点心均为工厂直发", generic)
        self.assertIn("2、烘焙食品为短保生鲜类", generic)

    def test_long_section_splits_inside_heading_and_keeps_prefix_on_every_chunk(self):
        body = "这是一段用于测试的较长正文内容。" * 30
        chunks = chunk_text_sections("一、长产品\n" + body, 160, 20, document_name="文档A")
        self.assertGreater(len(chunks), 1)
        prefix = "文档：文档A\n标题：长产品\n"
        for chunk in chunks:
            self.assertEqual(chunk.heading_path, "长产品")
            self.assertTrue(chunk.text.startswith(prefix))
            self.assertLessEqual(len(chunk.text), 160)

    def test_markdown_headings_build_paths_and_ignore_code_fences(self):
        text = (
            "# 退款政策\n"
            "购买后 7 天内可无理由退款。\n"
            "## 退款条件\n"
            "订单超过 30 天后只能申请部分退款。\n"
            "```\n"
            "# 代码块里的井号不是标题\n"
            "```\n"
        )
        chunks = chunk_text_sections(text, 512, 50, document_name="退款政策")
        self.assertEqual(
            [c.heading_path for c in chunks],
            ["退款政策", "退款政策 > 退款条件"],
        )
        self.assertIn("# 代码块里的井号不是标题", chunks[1].text)

    def test_plain_text_gets_document_prefix_and_no_heading(self):
        chunks = chunk_text_sections("第一段正文。\n第二段正文。", 512, 50, document_name="说明")
        self.assertEqual(len(chunks), 1)
        self.assertEqual(chunks[0].heading_path, "")
        self.assertTrue(chunks[0].text.startswith("文档：说明\n"))
        self.assertIn("第一段正文。", chunks[0].text)

    def test_display_document_name_strips_path_extension_and_hashed_names(self):
        self.assertEqual(display_document_name("a/b/产品介绍.docx"), "产品介绍")
        self.assertEqual(display_document_name(r"C:\uploads\公司介绍.md"), "公司介绍")
        self.assertEqual(
            display_document_name("v1/x/2f14189e34232fbae661ca43f862ca89/2ba30a4596e1fb90701bdd75da67fd0a97e754f11541021751e48b6581b470b0.docx"),
            "文档",
        )


class ChunkStrategyIntegrationTests(unittest.IsolatedAsyncioTestCase):
    async def test_chunk_strategy_emits_section_metadata_and_prefixed_text(self):
        strategy = ChunkStrategy()
        batches = [
            batch
            async for batch in strategy.build_chunks_and_metadata(
                PRODUCT_TEXT,
                "doc-1",
                "摸着良心不会痛商品介绍.docx",
                {"chunk_size": 512, "overlap": 50},
            )
        ]
        self.assertEqual(len(batches), 1)
        texts, ids, metadatas = batches[0]
        self.assertEqual(ids, ["doc-1_0", "doc-1_1"])
        self.assertEqual([m["heading"] for m in metadatas], ["全麦面包", "黑麦面包"])
        self.assertEqual([m["heading_path"] for m in metadatas], ["全麦面包", "黑麦面包"])
        self.assertTrue(texts[0].startswith("文档：摸着良心不会痛商品介绍\n标题：全麦面包\n"))
        self.assertEqual(metadatas[0]["text"], texts[0])
        self.assertEqual(metadatas[0]["document_name"], "摸着良心不会痛商品介绍.docx")
        self.assertEqual(metadatas[0]["chunk_index"], 0)
