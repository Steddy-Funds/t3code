import * as Schema from "effect/Schema";

export const GatewayKeyName = Schema.Literals(["own", "user", "spare"]);
export type GatewayKeyName = typeof GatewayKeyName.Type;
