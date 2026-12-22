import type { WsRpcGroup } from "@t3tools/contracts";
import type { RpcGroup } from "effect/rpc";

type WsRpc = RpcGroup.Rpcs<typeof WsRpcGroup>;

/**
 * Types one feature's socket handlers. `ws.ts` spreads each group into its remaining handlers, where
 * a method no group serves is a type error.
 */
export const handlerGroup =
  <const Tag extends string>() =>
  <const Handlers extends RpcGroup.HandlersFrom<Extract<WsRpc, { readonly _tag: Tag }>>>(
    handlers: Handlers,
  ): Handlers =>
    handlers;
