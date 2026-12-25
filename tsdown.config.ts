import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    'context/index': 'src/context/index.ts',
    'popout/index': 'src/popout/index.ts',
    'side-panel/index': 'src/side-panel/index.ts',
    'storage/index': 'src/storage/index.ts',
    'messaging/index': 'src/messaging/index.ts',
  },
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  fixedExtension: false,
  dts: {
    generator: 'tsrs',
  },
  clean: true,
})
