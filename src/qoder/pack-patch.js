/**
 * 渠道包里 Qoder 的 WASM glue 在 2.8.9 起会把输入缓冲区回收掉，实测这个回收
 * 会让 `qodercontext_new` / `qodercontext_prepareInferRequest` 直接
 * `RuntimeError: unreachable`，表现为「本轮运行失败 unreachable」。
 *
 * 这里在每次 import pack 之前把那一行回收去掉：改动只有一行、可重复执行、
 * 渠道包更新覆盖后下次启动又会补上，所以不必再怕「更新渠道配置」。
 */

import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

const PACK_PATH = fileURLToPath(new URL('../../vendor/channel-pack/pack.js', import.meta.url))
const BROKEN = '      for (let i = 0; i < pointers.length; i++) freeString(pointers[i], lengths[i]);'
const FIXED = [
  '      // 2.8.9 的输入缓冲回收会让 WASM 在 qodercontext_* 调用里 abort；',
  '      // 每次几十字节、只在签名时发生，不回收。',
  '      void pointers;',
  '      void lengths;',
].join('\n')

export function patchChannelPackQoderWasm() {
  try {
    const text = fs.readFileSync(PACK_PATH, 'utf8')
    if (!text.includes(BROKEN)) return 'already-patched'
    fs.writeFileSync(PACK_PATH, text.replace(BROKEN, FIXED))
    return 'patched'
  } catch (error) {
    return `failed: ${String(error?.message ?? error)}`
  }
}
