import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { escapeHtml } from "../src/escape.js";
import { runScenario, SCENARIO_NAMES } from "../src/scenarios.js";

describe("scenarios and escaping", () => {
  it("passes every fictional offline scenario", () => {
    for (const name of SCENARIO_NAMES) {
      const result = runScenario(name);
      assert.equal(result.ok, true, name);
      assert.ok(result.timeline.length > 0, name);
    }
  });

  it("escapes HTML metacharacters", () => {
    assert.equal(
      escapeHtml(`<script>alert("x")</script>&'`),
      "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;",
    );
  });
});
