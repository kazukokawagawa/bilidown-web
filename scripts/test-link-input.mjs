import assert from "node:assert/strict";
import test from "node:test";
import { extractBilibiliTarget, extractDouyinUrl, extractTikTokUrl, extractYoutubeVideoId } from "../src/lib/link-input.ts";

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


test("extracts YouTube ids from common watch, short, and Shorts links", () => {
  assert.equal(extractYoutubeVideoId("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42"), "dQw4w9WgXcQ");
  assert.equal(extractYoutubeVideoId("分享：https://youtu.be/dQw4w9WgXcQ?si=abc"), "dQw4w9WgXcQ");
  assert.equal(extractYoutubeVideoId("https://m.youtube.com/shorts/dQw4w9WgXcQ"), "dQw4w9WgXcQ");
});

test("rejects lookalike, malformed, and credentialed YouTube URLs", () => {
  assert.equal(extractYoutubeVideoId("https://youtube.com.evil.example/watch?v=dQw4w9WgXcQ"), null);
  assert.equal(extractYoutubeVideoId("https://youtube.com/watch?v=short"), null);
  assert.equal(extractYoutubeVideoId("https://user@youtube.com/watch?v=dQw4w9WgXcQ"), null);
  assert.equal(extractYoutubeVideoId("javascript://youtube.com/watch?v=dQw4w9WgXcQ"), null);
});


test("extracts TikTok URLs from share text and normalizes scheme", () => {
  assert.equal(extractTikTokUrl("复制打开 https://vm.tiktok.com/ZMabc123/ 看视频"), "https://vm.tiktok.com/ZMabc123/");
  assert.equal(extractTikTokUrl("http://www.tiktok.com/@creator/video/1234567890123456789?lang=en#video"), "https://www.tiktok.com/@creator/video/1234567890123456789?lang=en");
});

test("rejects TikTok lookalike hosts and unsafe URL forms", () => {
  assert.equal(extractTikTokUrl("https://tiktok.com.evil.example/@user/video/123456789"), null);
  assert.equal(extractTikTokUrl("https://user@www.tiktok.com/@user/video/123456789"), null);
  assert.equal(extractTikTokUrl("https://www.tiktok.com:8443/@user/video/123456789"), null);
  assert.equal(extractTikTokUrl("https://www.tiktok.com/"), null);
});
