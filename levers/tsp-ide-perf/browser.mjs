import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { chromium } from "../../apps/web/node_modules/playwright/index.mjs";
import { fixture, large, report } from "./common.mjs";
const { build } = await import(
  NodePath.resolve(
    NodeFS.globSync("node_modules/.pnpm/esbuild@*/node_modules/esbuild/lib/main.js")[0],
  )
);
const bundle = await build({
  stdin: {
    contents: `
    import {createRoot} from "react-dom/client";
    import {flushSync} from "react-dom";
    import {DEFAULT_THEMES,preloadHighlighter} from "@pierre/diffs";
    import {Editor} from "@pierre/diffs/edit";
    import {EditProvider, File, Virtualizer} from "@pierre/diffs/react";
    import "@t3tools/client-runtime/tsp-highlighting";
    import {CodeCompletionList} from "./src/components/code/CodeCompletionList";
    const anchor={getBoundingClientRect:()=>new DOMRect(20,20,0,20)};
    const root=createRoot(document.getElementById("root"));
    const render=node=>flushSync(()=>root.render(node));
    const matches=Array.from({length:200},(_,index)=>({index,item:{label:"record"+index,kind:"variable",detail:"record"},matched:[0]}));
    window.list=(n,selected=0,count=200)=>render(n?<CodeCompletionList matches={matches.slice(0,count).map(m=>({...m,matched:[0,1,2].slice(0,n)}))} selected={selected} anchor={anchor} detail={null} onHover={index=>window.hovered=index} onClose={()=>{}} onPick={index=>window.picked=index} />:null);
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
      render(<EditProvider createEditor={createEditor}>
        <Virtualizer style={{height:600,overflow:"auto"}} config={{overscrollSize:600,intersectionObserverMargin:1200}}>
          <File file={{name:"records.tsp",contents}} edit
            options={{disableFileHeader:true,preferredHighlighter:"highlights"}}
            onEditChange={()=>{window.change={at:performance.now(),calls}}}
            editorOptions={{editPrediction:{provider,debounceMs:120}}} />
        </Virtualizer>
      </EditProvider>);
      for(let n=0;n<120&&!document.querySelector("diffs-container")?.shadowRoot?.querySelector("[data-content]");n++)await new Promise(requestAnimationFrame);
      const start={line:0,character:0};
      editor.setSelections([{start,end:start,direction:"none"}]);
      window.shadow=document.querySelector("diffs-container").shadowRoot;
      shadow.querySelector("[data-content]").focus();
    };`,
    resolveDir: NodePath.resolve("apps/web"),
    loader: "tsx",
  },
  write: false,
  bundle: true,
  jsx: "automatic",
  format: "iife",
  define: { "process.env.NODE_ENV": '"production"' },
  alias: { "~": NodePath.resolve("apps/web/src") },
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
  '<style>[role=listbox]{overflow:auto;padding:2px 0;box-sizing:border-box;overflow-anchor:none}svg{width:16px;height:16px}</style><div id="root"></div>',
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
      if (i >= 3) performance.mark("start list");
      const start = performance.now();
      list(1);
      const box = document.querySelector("[role=listbox]");
      if (!box?.offsetHeight) throw Error("list missing");
      if (i >= 3) performance.mark("start refilter");
      const middle = performance.now();
      list(2);
      if (!box.querySelector("strong")?.textContent.startsWith("re")) throw Error("filter missing");
      void box.offsetHeight;
      if (i >= 3) {
        performance.mark("end refilter");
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
  await page.evaluate(() => {
    const box = document.querySelector("[role=listbox]");
    const row = box.querySelector('[data-index="199"]');
    if (row.getBoundingClientRect().bottom > box.getBoundingClientRect().bottom + 1)
      throw Error("selected row outside list");
    box.scrollTop = 90 * 22;
  });
  await page.waitForFunction(() => document.querySelector('[data-index="93"]'));
  const option = page.locator('[data-index="93"]');
  await option.hover();
  await option.click();
  await page.evaluate(() => {
    if (window.hovered !== 93 || window.picked !== 93) throw Error("incorrect pointer index");
    list(3, 0, 3);
    const box = document.querySelector("[role=listbox]");
    if (box.scrollTop || box.querySelectorAll("[role=option]").length !== 3)
      throw Error("list did not shrink");
    list(1, 0);
    if (!box.querySelector('[data-index="0"]')) throw Error("missing first row");
  });
  console.log("last selection, scroll, hover, pick, shrink and expand passed");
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
        performance.mark("start key");
        const start = performance.now();
        shadow.querySelector("[data-content]").dispatchEvent(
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
        performance.mark("end key");
      }
      return durations;
    });
    report("key to editor DOM + layout", times);
    const tabs = [];
    for (let i = 0; i < 3; i++) {
      await page.waitForFunction(() => shadow.querySelector("[data-edit-prediction]"));
      const tab = await page.evaluate(() => {
        const length = editor.getText().length;
        const count = calls;
        const start = performance.now();
        shadow.querySelector("[data-content]").dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Tab",
            code: "Tab",
            bubbles: true,
            cancelable: true,
            composed: true,
          }),
        );
        if (editor.getText().length !== length + 3 || change.calls !== count)
          throw Error("Tab did not apply locally");
        return change.at - start;
      });
      tabs.push(tab);
    }
    report("Tab to onEditChange, 0 requests before change", tabs);
  }
} finally {
  const complete = new Promise((r) => session.once("Tracing.tracingComplete", r));
  await session.send("Tracing.end");
  await complete;
  NodeFS.writeFileSync(".t3/perf/trace.json", JSON.stringify({ traceEvents: events }));
  const marks = (name) => events.filter((e) => e.name === name && e.tts).map((e) => e.tts);
  function cpu(label, start, end, offset = 0, count = 20) {
    const a = marks(start),
      b = marks(end);
    if (a.length && a.length === b.length)
      report(
        label,
        a.map((x, i) => (b[i] - x) / 1000).slice(offset, offset + count),
        "ms renderer thread CPU",
      );
  }
  cpu("list + layout", "start list", "start refilter");
  cpu("refilter + layout", "start refilter", "end refilter");
  cpu("key + layout small", "start key", "end key", 0, 28);
  cpu("key + layout 5k", "start key", "end key", 28, 28);
  console.log("layout events", events.filter((e) => e.name === "Layout").length);
  await browser.close();
}
