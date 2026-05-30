import { test } from "node:test";
import assert from "node:assert/strict";
import { scanForSecrets, assertNoSecrets } from "../dist/safety.js";

test("detects high-confidence credential formats", () => {
  const cases = [
    ["AWS access key id", "deploy with AKIAIOSFODNN7EXAMPLE today"],
    ["GitHub token", "token ghp_" + "a".repeat(36)],
    ["Google API key", "key=AIza" + "B".repeat(35)],
    ["Slack token", "xoxb-123456789012-abcdefghijkl"],
    ["Stripe secret key", "sk_live_" + "a".repeat(24)],
    ["OpenAI/Anthropic-style key", "sk-ant-" + "a".repeat(24)],
    ["PEM private key block", "-----BEGIN RSA PRIVATE KEY-----"],
    ["inline secret assignment", "password = \"hunter2hunter2\""],
  ];
  for (const [name, text] of cases) {
    const r = scanForSecrets(text);
    assert.equal(r.clean, false, `expected ${name} to be flagged in: ${text}`);
    assert.ok(r.categories.includes(name), `expected category ${name}, got ${r.categories}`);
  }
});

test("passes clean prose and ordinary code", () => {
  const clean = [
    "Compare managed Postgres providers for a multi-region SaaS, with sources.",
    "const timeout = 280; // seconds",
    "Mention the password field on the settings screen.", // no quoted value -> no match
  ];
  for (const text of clean) {
    assert.equal(scanForSecrets(text).clean, true, `false positive on: ${text}`);
  }
});

test("assertNoSecrets throws on secrets, naming categories not values", () => {
  const secret = "AKIAIOSFODNN7EXAMPLE";
  assert.throws(
    () => assertNoSecrets(`use ${secret}`, false),
    (err) => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.includes("AWS access key id"), "names the category");
      assert.ok(!err.message.includes(secret), "must NOT echo the secret value");
      return true;
    },
  );
});

test("assertNoSecrets is bypassed when allow=true", () => {
  assert.doesNotThrow(() => assertNoSecrets("AKIAIOSFODNN7EXAMPLE", true));
});

test("assertNoSecrets is a no-op for clean text", () => {
  assert.doesNotThrow(() => assertNoSecrets("a normal research question", false));
});
