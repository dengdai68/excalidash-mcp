import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";
import { browserLaunchOptions } from "../src/browser.js";
import {
  closeConverter,
  convertElements,
  convertMermaid,
  converterDiagnostics,
  measureStrings,
} from "../src/converter.js";
import { MERMAID_CONFIG } from "../src/mermaid.js";
import { parseDSL } from "../src/elements.js";

test("dragging a scene shape moves its bound arrow", async (t) => {
  if (process.getuid?.() === 0 && process.env.EXCALIDASH_DISABLE_BROWSER_SANDBOX !== "1") {
    t.skip("Chromium's sandbox intentionally refuses to run as root");
    return;
  }

  let browser;
  try {
    const elements = await convertElements(parseDSL(`
      rect first 200,200 150x80 fill=blue
      diamond second 500,200 150x80
      arrow both 0,0 -> 0,0 from=first to=second
      arrow one 275,280 -> 390,355 from=first
      arrow free 230,405 -> 350,425
    `));
    const byId = new Map(elements.map((element) => [element.id, element]));
    assert.equal(byId.get("both").startBinding?.elementId, "first");
    assert.equal(byId.get("both").endBinding?.elementId, "second");
    assert.equal(byId.get("one").startBinding?.elementId, "first");
    assert.equal(byId.get("one").endBinding, null);
    assert.equal(byId.get("free").startBinding, null);
    assert.equal(byId.get("free").endBinding, null);
    assert.deepEqual(byId.get("first").boundElements, [
      { id: "both", type: "arrow" },
      { id: "one", type: "arrow" },
    ]);
    assert.deepEqual(byId.get("second").boundElements, [{ id: "both", type: "arrow" }]);

    const { outputFiles: [editor] } = await build({
      stdin: {
        resolveDir: import.meta.dirname,
        contents: `
          import { createElement } from "react";
          import { createRoot } from "react-dom/client";
          import { Excalidraw } from "@excalidraw/excalidraw";
          createRoot(document.querySelector("#editor")).render(createElement(Excalidraw, {
            initialData: { elements: window.elements },
            excalidrawAPI: (api) => { window.editorApi = api; },
          }));
        `,
      },
      bundle: true,
      format: "iife",
      write: false,
      define: { "process.env.NODE_ENV": '"production"' },
    });
    browser = await chromium.launch(browserLaunchOptions());
    const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
    await page.route(/^https?:\/\//, (route) => route.abort());
    await page.setContent('<div id="editor" style="position:fixed;inset:0"></div>');
    const editorModule = import.meta.resolve("@excalidraw/excalidraw");
    await page.addStyleTag({ path: fileURLToPath(new URL("./index.css", editorModule)) });
    await page.evaluate((scene) => { window.elements = scene; }, elements);
    await page.addScriptTag({ content: editor.text });
    await page.waitForFunction(() => window.editorApi?.getSceneElements().some((el) => el.id === "both"));

    const readScene = () => page.evaluate(() => {
      const [shape, arrow] = ["first", "both"].map((id) =>
        window.editorApi.getSceneElements().find((el) => el.id === id));
      const { scrollX, scrollY, offsetLeft, offsetTop, zoom } = window.editorApi.getAppState();
      return {
        shape,
        arrow,
        x: (shape.x + shape.width / 2 + scrollX) * zoom.value + offsetLeft,
        y: (shape.y + shape.height / 2 + scrollY) * zoom.value + offsetTop,
      };
    });
    const before = await readScene();
    await page.mouse.move(before.x, before.y);
    await page.mouse.down();
    await page.mouse.move(before.x + 50, before.y + 30, { steps: 8 });
    await page.mouse.up();

    const after = await readScene();
    assert.ok(after.shape.x > before.shape.x);
    assert.notDeepEqual([after.arrow.x, after.arrow.y], [before.arrow.x, before.arrow.y]);
    assert.equal(after.arrow.startBinding?.elementId, "first");
    assert.equal(after.arrow.endBinding?.elementId, "second");
  } finally {
    await browser?.close();
    await closeConverter();
  }
});

test("the bundled converter works offline and measures with warmed Excalifont", async (t) => {
  if (process.getuid?.() === 0 && process.env.EXCALIDASH_DISABLE_BROWSER_SANDBOX !== "1") {
    t.skip("Chromium's sandbox intentionally refuses to run as root");
    return;
  }

  try {
    // Anchored on values measured against the library's own text measurement
    // before the bundle existed: "Beschriftungstext" at 20px is 183 and
    // "Kundenanfragen" is 153. Against the browser's substitute face the first
    // comes out at 141, so a wrong number here means the warm-up did not take
    // and every label would be sized about 30% too small.
    const widths = await measureStrings(
      ["Beschriftungstext", "Kundenanfragen"],
      20,
      "Excalifont",
    );
    const diagnostics = await converterDiagnostics();

    assert.deepEqual(widths.map((w) => Math.round(w)), [183, 153]);
    assert.equal(diagnostics.excalifontReady, true);
    assert.ok(diagnostics.fonts.length >= 200, "the warm-up registered Excalidraw's font faces");
    assert.deepEqual(diagnostics.blockedNetworkRequests, []);
  } catch (error) {
    // Skipping here is invisible in a summary line, so the workflow runs this
    // on a non-root runner where sandboxing does work and treats a skip as a
    // failure. Locally, a machine without user namespaces would otherwise fail
    // every run for a reason that has nothing to do with the code.
    if (/Operation not permitted|sandbox_host_linux|setsockopt: Operation not permitted|sandboxing failed/i.test(error.message)) {
      t.skip("this machine cannot start a sandboxed Chromium; the CI job covers it");
      return;
    }
    throw error;
  } finally {
    await closeConverter();
  }
});

test("the bundled official converter returns editable Mermaid elements offline", async (t) => {
  if (process.getuid?.() === 0 && process.env.EXCALIDASH_DISABLE_BROWSER_SANDBOX !== "1") {
    t.skip("Chromium's sandbox intentionally refuses to run as root");
    return;
  }

  try {
    const { elements, files } = await convertMermaid(
      "flowchart LR\n A[Client] -->|HTTPS| B[API]\n A --> B",
      MERMAID_CONFIG,
    );
    assert.ok(elements.length >= 6);
    assert.equal(Object.keys(files || {}).length, 0);
    assert.equal(elements.some((element) => element.type === "image"), false);
    assert.equal(new Set(elements.map((element) => element.id)).size, elements.length);
    const diagnostics = await converterDiagnostics();
    assert.deepEqual(diagnostics.blockedNetworkRequests, []);
  } catch (error) {
    if (/Operation not permitted|sandbox_host_linux|setsockopt: Operation not permitted|sandboxing failed/i.test(error.message)) {
      t.skip("this machine cannot start a sandboxed Chromium; the CI job covers it");
      return;
    }
    throw error;
  } finally {
    await closeConverter();
  }
});
