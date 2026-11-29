/** @novnc/novnc v1.7 无官方类型声明，exports 映射把裸包名指向 core/rfb.js（ESM 默认导出） */
declare module '@novnc/novnc' {
  export default class RFB {
    constructor(target: HTMLElement, url: string, options?: {
      shared?: boolean
      credentials?: { password?: string }
      [k: string]: unknown
    })
    scaleViewport: boolean
    resizeSession: boolean
    background: string
    addEventListener(type: string, fn: (e: { detail?: unknown }) => void): void
    disconnect(): void
    sendCredentials(creds: { password: string }): void
    sendKey(keysym: number, code: string, down?: boolean): void
    focus(): void
    blur(): void
  }
}
