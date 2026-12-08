declare module '*.mjs' {
  export function dogSvg(index?: number, label?: string, character?: string): string
  export function isLoopbackUrl(value: string): boolean
  export function sameServiceOrigin(left: string, right: string): boolean
}
