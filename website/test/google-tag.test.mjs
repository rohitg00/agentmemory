import assert from "node:assert/strict";
import { test } from "node:test";
import { googleTag } from "../lib/google-tag.mjs";

const BOOTSTRAP = "window.dataLayer = window.dataLayer || [];function gtag(){dataLayer.push(arguments);}gtag('js', new Date());";

test("a container ID loads gtm.js with the bootstrap alone", () => {
  assert.deepEqual(googleTag(" GTM-AB12CD3 "), {
    src: "https://www.googletagmanager.com/gtm.js?id=GTM-AB12CD3",
    init: BOOTSTRAP,
  });
});

test("a Google tag or measurement ID loads gtag/js and is configured by ID", () => {
  for (const id of ["G-1234567890", "GT-AB12CD3"]) {
    assert.deepEqual(googleTag(id), {
      src: `https://www.googletagmanager.com/gtag/js?id=${id}`,
      init: `${BOOTSTRAP}gtag('config', '${id}');`,
    });
  }
});

test("no value means no tag", () => {
  for (const value of [undefined, "", "   "]) assert.equal(googleTag(value), undefined);
});

test("a value that is not a tag ID stops the build", () => {
  for (const value of ["gtm-ab12cd3", "GTM-", "UA-12345-1", "GTM-AB&l=x", "G-AB');alert(1);//", 'GTM-AB"><script>']) {
    assert.throws(() => googleTag(value), /NEXT_PUBLIC_GOOGLE_TAG_ID/, value);
  }
});

test("on Vercel the tag loads in production only", () => {
  assert.ok(googleTag("GTM-AB12CD3", "production"));
  for (const env of ["preview", "development"]) assert.equal(googleTag("GTM-AB12CD3", env), undefined, env);
});
