// Minimal ambient declarations for the modules Claude Code provides to a hooks module at run time.
// There is no npm package for them: the real declarations are written by the engine under
// .claude-plugin/types/ once the plugin has loaded in Claude Code. These stubs are deliberately loose
// (any-typed engine surface) so `tsc --noEmit` checks the AI-EOS code itself (its own types, imports,
// null-safety) without pretending to know the host API. Replace with the engine's declarations when
// they are available.
declare module 'claude-code' {
  /** The engine handle `$` passed to every handler. Loosely typed on purpose. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  export type EngineInterface = any
  export type Shaped<T> = { shape: string; value: T }
  export interface PluginState {}
  export type Atom<T> = { readonly key: { plugin: string; key: string }; readonly initial: T }
  export function atom<T>(key: { readonly plugin: string; readonly key: string }, initial: T, options?: { shape?: string }): Atom<T>
  export function read<T>($: EngineInterface, a: Atom<T>): Promise<T>
  export function update<T>($: EngineInterface, a: Atom<T>, fn: ((value: T) => T) | T): Promise<unknown>
  export type RenderInput<C extends string = string> = {
    plugin?: string
    component: C
    surface?: string
    requestId?: string
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    props: any
  }
  export type RenderElement = unknown
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  export type Handler = (...args: any[]) => any
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Hook = ($: EngineInterface, e: any, next: (e: any) => any) => any
  /** What on(...) returns: a registration that accepts a fallback handler via .catch(). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  export type Registration = { catch(handler: (...args: any[]) => any): Registration }
  export type On = {
    (event: string, handler: Hook): Registration
    (event: string, filter: Record<string, unknown>, handler: Hook): Registration
  }
  export type Register = (on: On) => void
}

declare module 'claude-code/testing' {
  import type { On, EngineInterface } from 'claude-code'
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  export const expect: (value: any) => any
  export function test(name: string, fn: ($: EngineInterface, on: On) => unknown | Promise<unknown>): void
}

// Host-provided JSX elements (Box, Text, ...) are plain intrinsic tags to this module.
declare namespace JSX {
  interface IntrinsicElements {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    [tag: string]: any
  }
}
