import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SecureStore from "expo-secure-store";

const MobileSecureStorageOperation = Schema.Literals(["read", "write", "delete"]);

export class MobileSecureStorageError extends Schema.TaggedError<MobileSecureStorageError>()(
  "MobileSecureStorageError",
  {
    operation: MobileSecureStorageOperation,
    key: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Mobile secure storage operation ${this.operation} failed for key ${this.key}.`;
  }
}

export class MobileSecureStorage extends Context.Service<
  MobileSecureStorage,
  {
    readonly getItem: (
      key: string,
      options?: SecureStore.SecureStoreOptions,
    ) => Effect.Effect<string | null, MobileSecureStorageError>;
    readonly setItem: (
      key: string,
      value: string,
      options?: SecureStore.SecureStoreOptions,
    ) => Effect.Effect<void, MobileSecureStorageError>;
    readonly removeItem: (
      key: string,
      options?: SecureStore.SecureStoreOptions,
    ) => Effect.Effect<void, MobileSecureStorageError>;
  }
>()("@t3tools/mobile/persistence/mobile-secure-storage/MobileSecureStorage") {}

export const secureStorage = MobileSecureStorage.of({
  getItem: Effect.fn("MobileSecureStorage.getItem")((key, options) =>
    Effect.tryPromise({
      try: () => SecureStore.getItemAsync(key, options),
      catch: (cause) => new MobileSecureStorageError({ operation: "read", key, cause }),
    }),
  ),
  setItem: Effect.fn("MobileSecureStorage.setItem")((key, value, options) =>
    Effect.tryPromise({
      try: () => SecureStore.setItemAsync(key, value, options),
      catch: (cause) => new MobileSecureStorageError({ operation: "write", key, cause }),
    }),
  ),
  removeItem: Effect.fn("MobileSecureStorage.removeItem")((key, options) =>
    Effect.tryPromise({
      try: () => SecureStore.deleteItemAsync(key, options),
      catch: (cause) => new MobileSecureStorageError({ operation: "delete", key, cause }),
    }),
  ),
});

export const layer = Layer.succeed(MobileSecureStorage, secureStorage);
