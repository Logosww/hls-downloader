/* tslint:disable */
/* eslint-disable */
export function inspect_portable_browser(archive: Uint8Array): string;
export function start(): void;
export function parse_media_playlist_browser(text: string, url: string): string;
export function query_capability_browser(request: string): string;
export function probe_browser(request: string, read: Function, resolve: Function, abort: Function): Promise<string>;
export class BrowserRecording {
  free(): void;
  run(): Promise<string>;
  command(command: string): Promise<string>;
  constructor(request: string, read: Function, write: Function, resolve: Function, abort: Function, control: Function, store?: Function | null, archive?: Uint8Array | null);
}

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
  readonly memory: WebAssembly.Memory;
  readonly inspect_portable_browser: (a: number, b: number) => [number, number];
  readonly start: () => void;
  readonly __wbg_browserrecording_free: (a: number, b: number) => void;
  readonly browserrecording_command: (a: number, b: number, c: number) => any;
  readonly browserrecording_new: (a: number, b: number, c: any, d: any, e: any, f: any, g: any, h: number, i: number, j: number) => [number, number, number];
  readonly browserrecording_run: (a: number) => any;
  readonly parse_media_playlist_browser: (a: number, b: number, c: number, d: number) => [number, number];
  readonly probe_browser: (a: number, b: number, c: any, d: any, e: any) => any;
  readonly query_capability_browser: (a: number, b: number) => [number, number];
  readonly __wbindgen_exn_store: (a: number) => void;
  readonly __externref_table_alloc: () => number;
  readonly __wbindgen_export_2: WebAssembly.Table;
  readonly __wbindgen_free: (a: number, b: number, c: number) => void;
  readonly __wbindgen_malloc: (a: number, b: number) => number;
  readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
  readonly __wbindgen_export_6: WebAssembly.Table;
  readonly __externref_table_dealloc: (a: number) => void;
  readonly closure263_externref_shim: (a: number, b: number, c: any) => void;
  readonly closure404_externref_shim: (a: number, b: number, c: any, d: any) => void;
  readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;
/**
* Instantiates the given `module`, which can either be bytes or
* a precompiled `WebAssembly.Module`.
*
* @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
*
* @returns {InitOutput}
*/
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
* If `module_or_path` is {RequestInfo} or {URL}, makes a request and
* for everything else, calls `WebAssembly.instantiate` directly.
*
* @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
*
* @returns {Promise<InitOutput>}
*/
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
