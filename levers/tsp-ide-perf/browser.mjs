import { globSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { chromium } from "../../apps/web/node_modules/playwright/index.mjs";
import { fixture, large, report } from "./common.mjs";
const { build } = await import(
  resolve(globSync("node_modules/.pnpm/esbuild@*/node_modules/esbuild/lib/main.js")[0])
);
const bundle = await build({
  stdin: {
    contents: `
    import {createRoot} from "react-dom/client";
    import {flushSync} from "react-dom";
    import {DEFAULT_THEMES,preloadHighlighter} from "@pierre/diffs";
    import {Editor} from "@pierre/diffs/edit";
    import {EditProvider, File} from "@pierre/diffs/react";
    import "@t3tools/client-runtime/tsp-highlighting";
    import {CodeCompletionList} from "./src/components/code/CodeCompletionList";
    const anchor={getBoundingClientRect:()=>new DOMRect(20,20,0,20)};
    const root=createRoot(document.getElementById("root"));
    const render=node=>flushSync(()=>root.render(node));
    const matches=Array.from({length:200},(_,index)=>({index,item:{label:"record"+index,kind:"variable",detail:"record"},matched:[0]}));
    window.list=(n,selected=0)=>render(n?<CodeCompletionList matches={matches.map(m=>({...m,matched:[0,1,2].slice(0,n)}))} selected={selected} anchor={anchor} surface={document.body} onHover={()=>{}} onClose={()=>{}} onPick={()=>{}} />:null);
    window.mount=async contents=>{
      render(null);
      await preloadHighlighter({themes:Object.values(DEFAULT_THEMES),langs:["tsp"],preferredHighlighter:"highlights"});
      const createEditor=(...args)=>window.editor=new Editor(...args);
      window.calls=0;
      const provider={predict(request){
        window.calls++;
        const before=request.excerptText.slice(0,request.cursorOffsetInExcerpt).split("\\n");
        const start={line:request.excerptStartLine+before.length-1,character:before.at(-1).length};
        return {edits:[{range:{start,end:start},newText:"abc"}],newCursor:{...start,character:start.character+3}};
      }};
      render(<EditProvider createEditor={createEditor}><File file={{name:"records.tsp",contents}} edit editorOptions={{editPrediction:{provider,debounceMs:120},__debug:true}} /></EditProvider>);
      const start={line:0,character:0};
      editor.setSelections([{start,end:start,direction:"none"}]);
      window.shadow=document.querySelector("diffs-container").shadowRoot;
      shadow.querySelector("[data-content]").focus();
    };`,
    resolveDir: resolve("apps/web"),
    loader: "tsx",
  },
  write: false,
  bundle: true,
  jsx: "automatic",
  format: "iife",
  define: { "process.env.NODE_ENV": '"production"' },
  alias: { "~": resolve("apps/web/src") },
  plugins: [
    {
      name: "isolate",
      setup(b) {
        const replacements = {
          "~/lib/utils": "export const cn=(...args)=>args.join(' ')",
          "gt-react": "export const useGT=()=>x=>x",
          "~/components/ChatMarkdown": "export default ()=>null",
          "../../CommandPalette.logic": "export const ITEM_ICON_CLASS='size-4'",
        };
        b.onResolve({ filter: /.*/ }, ({ path }) =>
          Object.hasOwn(replacements, path) ? { path, namespace: "isolated" } : undefined,
        );
        b.onLoad({ filter: /.*/, namespace: "isolated" }, ({ path }) => ({
          contents: replacements[path],
        }));
      },
    },
  ],
});
const browser = await chromium.launch({ timeout: 120000 });
const page = await browser.newPage();
page.setDefaultTimeout(120000);
page.on("pageerror", (error) => console.log("page error", error.message));
await page.setContent(
  '<style>[role=listbox]{overflow:auto}svg{width:16px;height:16px}</style><div id="root"></div>',
);
await page.addScriptTag({ content: bundle.outputFiles[0].text });
const session = await page.context().newCDPSession(page);
const events = [];
try {
  session.on("Tracing.dataCollected", ({ value }) => events.push(...value));
  await session.send("Tracing.start", {
    categories: "devtools.timeline,blink.user_timing",
    options: "recordAsMuchAsPossible",
  });
  const result = await page.evaluate(() => {
    const mount = [],
      filter = [];
    for (let i = 0; i < 23; i++) {
      list(0);
      const start = performance.now();
      list(1);
      const box = document.querySelector("[role=listbox]");
      if (!box?.offsetHeight) throw Error("list missing");
      const middle = performance.now();
      list(2);
      if (!box.querySelector("strong")?.textContent.startsWith("re")) throw Error("filter missing");
      void box.offsetHeight;
      if (i >= 3) {
        mount.push(middle - start);
        filter.push(performance.now() - middle);
      }
    }
    const count = document.querySelectorAll("[role=option]").length;
    list(1, 199);
    const row = document.querySelector("[aria-selected=true]");
    if (!row?.textContent.includes("record199")) throw Error("selection missing");
    return { mount, filter, count };
  });
  console.log("mounted rows", result.count);
  report("list + layout", result.mount);
  report("refilter + layout", result.filter);
  for (const contents of [fixture, large]) {
    await page.evaluate((text) => mount(text), contents);
    await page.keyboard.type("let x = ");
    console.log(
      "editor",
      contents.split("\n").length,
      await page.evaluate(() => [
        editor.getText().slice(0, 12),
        shadow.querySelectorAll("[data-line] span").length,
        shadow.querySelector("[data-line]")?.outerHTML.slice(0, 200),
      ]),
    );
    const times = await page.evaluate(async () => {
      const durations = [];
      for (const key of "recordslettersrecordsletters") {
        await new Promise(requestAnimationFrame);
        const before = editor.getText();
        const start = performance.now();
        shadow
          .querySelector("[data-content]")
          .dispatchEvent(
            new InputEvent("beforeinput", {
              inputType: "insertText",
              data: key,
              bubbles: true,
              cancelable: true,
              composed: true,
            }),
          );
        if (editor.getText() === before) throw Error("editor ignored input");
        void shadow.querySelector("[data-line]").offsetHeight;
        durations.push(performance.now() - start);
      }
      return durations;
    });
    report("key to editor DOM + layout", times);
    console.log(
      "ghost",
      await page.evaluate(async () => {
        await new Promise((r) => setTimeout(r, 400));
        return [...shadow.querySelectorAll("*")]
          .flatMap((e) => e.getAttributeNames().filter((k) => k.includes("prediction")))
          .slice(0, 5);
      }),
    );
    for (let i = 0; i < 3; i++) {
      const prior = await page.evaluate(() => [editor.getText().length, calls]);
      await page.keyboard.press("Tab");
      console.log(
        "Tab length and requests",
        await page.evaluate(([length, n]) => [editor.getText().length - length, calls - n], prior),
      );
      await page.waitForFunction((n) => calls > n, prior[1], { timeout: 10000 });
    }
  }
} finally {
  const complete = new Promise((r) => session.once("Tracing.tracingComplete", r));
  await session.send("Tracing.end");
  await complete;
  writeFileSync(".t3/perf/trace.json", JSON.stringify({ traceEvents: events }));
  console.log("layout events", events.filter((e) => e.name === "Layout").length);
  await browser.close();
}
