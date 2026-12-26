import { describe, it, expect } from "vitest";
import { cleanAbstract } from "../src/modules/api/abstract-fetch";

describe("SEC-01 comparisons survive markup removal", () => {
  it("keeps p < 0.001, age < 65 and BMI > 30", () => {
    expect(cleanAbstract("p < 0.001, age < 65, BMI > 30 <jats:p>x</jats:p>")).toBe("p < 0.001, age < 65, BMI > 30 x");
  });
  it("keeps decoded text whose brackets look like a tag", () => {
    expect(cleanAbstract("P<or=0.05 and BMI > 3; p<0,05 vs. >10; a<b and c>d; n<p and q>r"))
      .toBe("P<or=0.05 and BMI > 3; p<0,05 vs. >10; a<b and c>d; n<p and q>r");
  });
  it("removes script with its content, event handlers and comments", () => {
    expect(cleanAbstract('A<script>alert(1)</script> <img src=x onerror=alert(1)>B<!-- c --> <a href="javascript:1">C</a>'))
      .toBe("A B C");
  });
  it("decodes entities after the tags, once", () => {
    expect(cleanAbstract("<jats:p>Age &lt; 65 &amp; p&#x2264;0.05 &amp;lt; &alpha;&beta; 5&plusmn;1 µg ≥2</jats:p>"))
      .toBe("Age < 65 & p≤0.05 &lt; αβ 5±1 µg ≥2");
  });
  it("keeps sections and headings on separate lines", () => {
    expect(cleanAbstract("<jats:title>Abstract</jats:title><jats:sec><jats:title>Background</jats:title><jats:p>Age &lt; 65.</jats:p></jats:sec><jats:sec><jats:title>Methods</jats:title><jats:p>We\n   did.</jats:p></jats:sec>"))
      .toBe("Background\nAge < 65.\nMethods\nWe did.");
    expect(cleanAbstract("<h4>Results</h4>Fine<sup>2</sup>.<br>Next")).toBe("Results\nFine2.\nNext");
  });
});

describe("M8 one pass", () => {
  it.each([
    ["&amp;amp;lt;", "&amp;lt;"],
    ["&amp;lt;b&amp;gt;", "&lt;b&gt;"],
    ["<jats:p>the tag &lt;b&gt;bold&lt;/b&gt; is text</jats:p>", "the tag <b>bold</b> is text"],
    ["&lt;i&gt;E. coli&lt;/i&gt; strain one", "<i>E. coli</i> strain one"],
    // The whole text escaped is markup sent as entities.
    ["&lt;p&gt;Background: &lt;b&gt;one&lt;/b&gt; two.&lt;/p&gt;", "Background: one two."],
    ["&lt;jats:p&gt;p &amp;lt; 0.05&lt;/jats:p&gt;", "p < 0.05"],
    ["<p nowrap>text</p>", "text"],
    ["<p nowrap>text", "text"],
    ["p<a and b>0.5", "p<a and b>0.5"],
  ])("%s", (raw, text) => expect(cleanAbstract(raw)).toBe(text));
  it.each([
    ["<center>t</center>", "t"],
    ["<ali:free_to_read/>x", "x"],
    ["<ali:free>y</ali:free>", "y"],
    ["a<wbr>b <made-up k=\"1\">c</made-up>", "ab c"],
  ])("removes the unknown tags in %s", (raw, text) => expect(cleanAbstract(raw)).toBe(text));
  it("keeps comparisons beside them", () => {
    expect(cleanAbstract("<center>n<5 and a<b and c>d, x <y</center>")).toBe("n<5 and a<b and c>d, x <y");
  });
});
