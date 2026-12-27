declare module "@t3tools/mobile-openpgp" {
  export interface MobileOpenPgpCrypto {
    getRandomValues(array: Uint8Array): Uint8Array;
    readonly subtle: {
      digest(
        algorithm: string | { readonly name: string },
        data: BufferSource,
      ): Promise<ArrayBuffer>;
      generateKey(): Promise<never>;
      importKey(): Promise<never>;
    };
  }

  export function createMobileOpenPgp(crypto: MobileOpenPgpCrypto): typeof import("openpgp");
}
