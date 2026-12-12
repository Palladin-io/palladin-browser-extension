// @palladin/crypto 0.19 loads its Rust core from the packaged .wasm; Node has no bundler URL.
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { init } from '@palladin/crypto'

await init(readFileSync(join(dirname(createRequire(import.meta.url).resolve('@palladin/crypto')), 'palladin_crypto_wasm_bg.wasm')))
