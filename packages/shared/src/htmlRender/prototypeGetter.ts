export const prototypeGetter =
  <Target, Value>(type: { readonly prototype: Target }, name: string) =>
  (target: Target): Value =>
    Object.getOwnPropertyDescriptor(type.prototype, name)!.get!.call(target);
