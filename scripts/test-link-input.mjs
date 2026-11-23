import assert from "node:assert/strict";
import test from "node:test";
import { extractBilibiliTarget, extractDouyinUrl } from "../src/lib/link-input.ts";

test("keeps existing Bilibili target extraction", () => {
  assert.equal(extractBilibiliTarget("BV1GJ411x7h7"), "BV1GJ411x7h7");
});

test("extracts a Douyin short link from share text", () => {
  assert.equal(
    extractDouyinUrl("朋友分享了一个视频 https://v.douyin.com/AbC123/ 复制此链接，打开抖音"),
    "https://v.douyin.com/AbC123/",
  );
});

test("normalizes an approved Douyin video URL and drops its fragment", () => {
  assert.equal(
    extractDouyinUrl("http://www.douyin.com/video/123456?from=share#player"),
    "https://www.douyin.com/video/123456?from=share",
  );
});

test("accepts the iesdouyin share host", () => {
  assert.equal(
    extractDouyinUrl("https://www.iesdouyin.com/share/video/123456"),
    "https://www.iesdouyin.com/share/video/123456",
  );
});

test("rejects non-Douyin and lookalike hosts", () => {
  assert.equal(extractDouyinUrl("https://example.com/video/123"), null);
  assert.equal(extractDouyinUrl("https://v.douyin.com.evil.example/abc"), null);
  assert.equal(extractDouyinUrl("https://douyin.com.example/abc"), null);
  assert.equal(extractDouyinUrl("https://www.douyin.com/"), null);
});

test("rejects credentials, custom ports, and non-web protocols", () => {
  assert.equal(extractDouyinUrl("https://user@v.douyin.com/abc"), null);
  assert.equal(extractDouyinUrl("https://v.douyin.com:8443/abc"), null);
  assert.equal(extractDouyinUrl("javascript://douyin.com/video/123"), null);
});
