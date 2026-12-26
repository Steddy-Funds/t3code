import {
  COMPOSER_FILL_METHOD,
  SIZE_CHANGED_METHOD,
  readHtmlRenderComposerFill,
} from "@t3tools/shared/htmlRender";
import * as Predicate from "effect/Predicate";

export function composerPanelRelayDocument(src: string, secret: string) {
  const scriptValue = (value: string) => JSON.stringify(value).replaceAll("<", "\\u003c");
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
<style>html,body,iframe{margin:0;border:0;display:block;width:100%;height:100%;overflow:hidden}</style></head>
<body><script>(function(){
const frame=document.createElement("iframe"),secret=${scriptValue(secret)};
let ready=false,loaded=false,live=true,theme=null;
function send(message){window.ReactNativeWebView.postMessage(JSON.stringify({secret,message}))}
function fail(){if(live){live=false;send(null)}}
window.t3PostTheme=function(m){theme=m;if(loaded&&live)frame.contentWindow&&frame.contentWindow.postMessage(m,"*")};
frame.addEventListener("load",()=>{
  if(loaded){fail();return}
  loaded=true;
  if(theme)frame.contentWindow&&frame.contentWindow.postMessage(theme,"*");
  if(!ready)setTimeout(()=>{if(!ready)fail()},1500);
});
window.addEventListener("message",e=>{
  if(!live||e.source!==frame.contentWindow||e.data?.jsonrpc!=="2.0")return;
  if(e.data.method===${scriptValue(SIZE_CHANGED_METHOD)}){ready=true;return}
  if(e.data.method!==${scriptValue(COMPOSER_FILL_METHOD)}||document.activeElement!==frame||!navigator.userActivation?.isActive)return;
  if(typeof e.data.params?.text==="string")send({jsonrpc:"2.0",method:e.data.method,params:{text:e.data.params.text}});
});
frame.setAttribute("sandbox","allow-scripts");
frame.setAttribute("referrerpolicy","no-referrer");
frame.src=${scriptValue(src)};
document.body.append(frame);
})();</script></body></html>`;
}

export function readComposerPanelRelay(data: string, secret: string): string | null | undefined {
  let envelope: unknown;
  try {
    envelope = JSON.parse(data);
  } catch {
    return undefined;
  }
  if (!Predicate.isObject(envelope) || envelope.secret !== secret) return undefined;
  return envelope.message === null ? null : readHtmlRenderComposerFill(envelope.message);
}

export function canLoadComposerPanel(url: string, src: string) {
  return url === "about:blank" || url.split("#", 1)[0] === src.split("#", 1)[0];
}
