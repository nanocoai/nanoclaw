/**
 * Code that only a channel skill installs (WhatsApp, Signal, Telegram, Dial,
 * and the `groups` setup step, which ships on the `channels` branch).
 * Trunk does not have it, so the setup steps that load it cannot resolve
 * these imports here. The declarations type them loosely so the rest of each
 * file is still type-checked.
 *
 * Every name ends in `*` on purpose. TypeScript uses a wildcard declaration
 * only when the import resolves to nothing, so once a skill installs the real
 * code, its own types win over these. The cost: a wildcard also matches a
 * misspelled name that starts the same way (`pino-typo`), so keep this list
 * to the names the setup steps really import. CI's combined-channels job
 * runs this check with every skill installed, where the real types apply.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
declare module 'qrcode*';
declare module 'pino*';
declare module '@whiskeysockets/baileys*' {
  export const Browsers: any;
  export const DisconnectReason: any;
  export const fetchLatestWaWebVersion: (...args: any[]) => Promise<any>;
  export const makeCacheableSignalKeyStore: (...args: any[]) => any;
  export const useMultiFileAuthState: (...args: any[]) => Promise<any>;
  export const makeWASocket: (...args: any[]) => {
    ev: { on(event: string, listener: (update: any) => void): void };
    [member: string]: any;
  };
}
declare module '*/channels/dial-pairing.js';
declare module '*/groups.js' {
  export function run(args: string[]): Promise<void>;
}
declare module '*/channels/telegram-pairing.js' {
  export type PairingIntent = any;
  export const createPairing: (...args: any[]) => Promise<any>;
  export const waitForPairing: (
    code: string,
    options?: { onAttempt?: (attempt: any) => void; [option: string]: any },
  ) => Promise<any>;
}
