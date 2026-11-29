import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDelimited, delimiterFor, tablePage } from "../src/csv-view.ts";

test("CSV parsing honours quotes, escaped quotes and line endings", () => {
  assert.deepEqual(
    parseDelimited('model,MAE\r\n"Linear, multiple",5.38\n"Say ""hi""",7\n\n'),
    [
      ["model", "MAE"],
      ["Linear, multiple", "5.38"],
      ['Say "hi"', "7"],
    ],
  );
  assert.deepEqual(parseDelimited('a,"two\nlines"'), [["a", "two\nlines"]]);
});

test("delimiter: tab for .tsv, semicolon when the header uses it", () => {
  assert.equal(delimiterFor("x.tsv", "a\tb"), "\t");
  assert.equal(delimiterFor("x.csv", "a;b;c\n1;2;3"), ";");
  assert.equal(delimiterFor("x.csv", "a,b\n1,2"), ",");
});

test("the table page escapes every cell and allows no scripts", () => {
  const page = tablePage(
    "evil<b>.csv",
    'name,note\n<script>alert(1)</script>,"<img src=x onerror=alert(1)>"',
  );
  assert.ok(!page.includes("<script>alert"));
  assert.ok(!page.includes("<img"));
  assert.ok(page.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.match(page, /default-src 'none'/);
  assert.match(page, /<th>name<\/th><th>note<\/th>/);
  assert.match(page, /1 row · 2 columns/);
});
