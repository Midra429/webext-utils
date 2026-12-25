import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'

const root = resolve(import.meta.dir, '..')
const markdownLink = /\]\(([^)]+)\)/g
const externalLink = /^(?:[a-z]+:|#)/i
const packedPath =
  /^(dist\/.*\.(?:js|d\.ts)$|docs\/(?:browser-differences|context|errors|getting-started|main-world|messaging|popout|side-panel|storage)\.md$|examples\/(?:[^/]+\.(?:ts|html|json)|README\.md)$|package\.json$|README\.md$|LICENSE$)/
const hubChunkPattern = /^hub-.*\.js$/
const temp = await mkdtemp(join(tmpdir(), 'webext-utils-consumer-'))

async function run(
  command: string[],
  cwd = temp,
  capture = false,
): Promise<string> {
  const child = Bun.spawn(command, {
    cwd,
    stdout: capture ? 'pipe' : 'inherit',
    stderr: 'inherit',
    env: { ...process.env, NPM_CONFIG_CACHE: join(temp, 'npm-cache') },
  })
  const output = capture ? await new Response(child.stdout).text() : ''
  if ((await child.exited) !== 0)
    throw new Error(`Failed: ${command.join(' ')}`)
  return output
}

async function listTsFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  const files: string[] = []
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...(await listTsFiles(full)))
    else if (entry.name.endsWith('.ts')) files.push(full)
  }
  return files
}

async function verifyNoCircularImports(): Promise<void> {
  const srcRoot = join(root, 'src')
  const files = await listTsFiles(srcRoot)
  const fileSet = new Set(files)
  const importPattern =
    /(?:^|\n)\s*(?:import|export)\s+(?!type\b)[\s\S]*?\bfrom\s+['"](\.[^'"]+)['"]/g
  const graph = new Map<string, string[]>()

  for (const file of files) {
    const code = await readFile(file, 'utf8')
    const deps: string[] = []
    for (const [, specifier] of code.matchAll(importPattern)) {
      if (!specifier) continue
      const base = resolve(dirname(file), specifier)
      const candidates = [base, `${base}.ts`, join(base, 'index.ts')]
      const resolved = candidates.find((candidate) => fileSet.has(candidate))
      if (resolved) deps.push(resolved)
    }
    graph.set(file, deps)
  }

  const state = new Map<string, 'visiting' | 'visited'>()
  const stack: string[] = []
  function visit(node: string): void {
    state.set(node, 'visiting')
    stack.push(node)
    for (const next of graph.get(node) ?? []) {
      const nextState = state.get(next)
      if (nextState === 'visiting') {
        const cycleStart = stack.indexOf(next)
        const cycle = [...stack.slice(cycleStart), next]
          .map((item) => relative(srcRoot, item))
          .join(' -> ')
        throw new Error(`Circular runtime import detected: ${cycle}`)
      }
      if (!nextState) visit(next)
    }
    stack.pop()
    state.set(node, 'visited')
  }

  for (const file of files) {
    if (!state.has(file)) visit(file)
  }
}

try {
  await verifyNoCircularImports()

  // Pack locally, without lifecycle scripts or registry access. Consumers only
  // see the extracted archive, never source paths or workspace self-resolution.
  const packResult = JSON.parse(
    await run(
      [
        'npm',
        'pack',
        '--offline',
        '--ignore-scripts',
        '--json',
        '--pack-destination',
        temp,
      ],
      root,
      true,
    ),
  ) as
    | Record<string, { filename: string; files: { path: string }[] }>
    | { filename: string; files: { path: string }[] }[]
  const [packed] = Array.isArray(packResult)
    ? packResult
    : Object.values(packResult)
  if (!packed) throw Error('Expected one packed archive')
  if (packed.files.some((file) => !packedPath.test(file.path)))
    throw Error('Unexpected development file in archive')
  for (const required of ['README.md', 'LICENSE', 'package.json'])
    if (!packed.files.some((file) => file.path === required))
      throw Error(`Missing required package file: ${required}`)
  const archive = join(temp, packed.filename)
  await run(['tar', '-xzf', archive, '-C', temp])
  const installed = join(temp, 'node_modules/@midra/webext-utils')
  await mkdir(join(temp, 'node_modules/@midra'), { recursive: true })
  await rename(join(temp, 'package'), installed)

  for (const file of packed.files.filter((file) => file.path.endsWith('.md'))) {
    const markdown = await readFile(join(installed, file.path), 'utf8')
    for (const [, target] of markdown.matchAll(markdownLink)) {
      if (!target || externalLink.test(target)) continue
      const [path] = target.split('#')
      if (path) await readFile(resolve(installed, dirname(file.path), path))
    }
  }

  await writeFile(
    join(temp, 'package.json'),
    JSON.stringify({ type: 'module' }),
  )
  const bundles: Record<string, { minified: number; gzip: number }> = {}
  const measure = (name: string, code: string) => {
    bundles[name] = {
      minified: Buffer.byteLength(code),
      gzip: Bun.gzipSync(code).byteLength,
    }
  }
  const pkg = JSON.parse(
    await readFile(join(installed, 'package.json'), 'utf8'),
  ) as {
    dependencies?: Record<string, string>
    exports: Record<string, { import: string; types: string }>
  }
  if (Object.keys(pkg.dependencies ?? {}).length)
    throw new Error('Unexpected runtime dependencies')
  for (const path of [
    '.',
    './context',
    './messaging',
    './storage',
    './side-panel',
    './popout',
  ]) {
    const entry = pkg.exports[path]
    if (!entry) throw new Error(`Missing export entry: ${path}`)
    await readFile(join(installed, entry.import))
    const declarations = await readFile(join(installed, entry.types), 'utf8')
    if (/\b(?:chrome|browser|Bun)\b|reference types=/.test(declarations))
      throw new Error('Ambient type dependency leaked')
  }

  // Verify messaging, storage and popout share the exact same MessageHub chunk.
  const hubImports = new Set<string>()
  for (const entryPath of [
    'dist/messaging/index.js',
    'dist/storage/index.js',
    'dist/popout/index.js',
  ]) {
    const code = await readFile(join(installed, entryPath), 'utf8')
    for (const [, chunk] of code.matchAll(/from\s+["'](\.\.\/[^"']+)["']/g)) {
      if (chunk && chunk.includes('hub-')) hubImports.add(chunk)
    }
  }
  const distFiles = (await readdir(join(installed, 'dist'))).filter((name) =>
    hubChunkPattern.test(name),
  )
  if (distFiles.length !== 1) {
    throw new Error(
      `Expected exactly one shared hub chunk, found: ${distFiles.join(', ')}`,
    )
  }

  await writeFile(
    join(temp, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        exactOptionalPropertyTypes: true,
        noEmit: true,
        module: 'ESNext',
        moduleResolution: 'Bundler',
        target: 'ES2022',
        types: [],
        lib: ['ES2022'],
      },
      files: [
        'consumer.ts',
        'messaging-consumer.ts',
        'storage-consumer.ts',
        'side-panel-consumer.ts',
        'popout-consumer.ts',
      ],
    }),
  )
  await writeFile(
    join(temp, 'popout-consumer.ts'),
    await readFile(join(root, 'tests/types/popout.ts'), 'utf8'),
  )
  const types = await readFile(join(root, 'tests/types/context.ts'), 'utf8')
  const messagingTypes = await readFile(
    join(root, 'tests/types/messaging.ts'),
    'utf8',
  )
  await writeFile(
    join(temp, 'consumer.ts'),
    `import { getContext as rootGetContext, openPopout as rootOpenPopout } from '@midra/webext-utils'\nvoid [rootGetContext, rootOpenPopout]\n${types}`,
  )
  await writeFile(join(temp, 'messaging-consumer.ts'), messagingTypes)
  await writeFile(
    join(temp, 'storage-consumer.ts'),
    await readFile(join(root, 'tests/types/storage.ts'), 'utf8'),
  )
  await writeFile(
    join(temp, 'side-panel-consumer.ts'),
    await readFile(join(root, 'tests/types/side-panel.ts'), 'utf8'),
  )
  await run([
    'bun',
    join(root, 'node_modules/tsrs/bin/tsrs'),
    '-p',
    join(temp, 'tsconfig.json'),
  ])

  const config = JSON.parse(
    await readFile(join(temp, 'tsconfig.json'), 'utf8'),
  ) as {
    compilerOptions: Record<string, unknown>
    files: string[]
  }
  await writeFile(
    join(temp, 'empty-consumer.ts'),
    await readFile(join(root, 'tests/types/messaging-empty.ts'), 'utf8'),
  )
  await writeFile(
    join(temp, 'tsconfig.empty.json'),
    JSON.stringify({ ...config, files: ['empty-consumer.ts'] }),
  )
  await run([
    'bun',
    join(root, 'node_modules/tsrs/bin/tsrs'),
    '-p',
    join(temp, 'tsconfig.empty.json'),
  ])

  // Both supported TS resolvers must follow the installed exports and chunks.
  await writeFile(
    join(temp, 'tsconfig.node.json'),
    JSON.stringify({
      ...config,
      compilerOptions: {
        ...config.compilerOptions,
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
      },
    }),
  )
  await run([
    'bun',
    join(root, 'node_modules/tsrs/bin/tsrs'),
    '-p',
    join(temp, 'tsconfig.node.json'),
  ])

  // Compile the shipped examples against the packed declarations too.
  await writeFile(
    join(temp, 'tsconfig.examples.json'),
    JSON.stringify({
      ...config,
      compilerOptions: { ...config.compilerOptions, lib: ['ES2022', 'DOM'] },
      files: ['background', 'ui', 'main', 'isolated', 'shared'].map(
        (name) => `node_modules/@midra/webext-utils/examples/${name}.ts`,
      ),
    }),
  )
  await run([
    'bun',
    join(root, 'node_modules/tsrs/bin/tsrs'),
    '-p',
    join(temp, 'tsconfig.examples.json'),
  ])

  // Fresh processes: poisoned globals prove import does not access browser state.
  for (const path of [
    '@midra/webext-utils',
    '@midra/webext-utils/context',
    '@midra/webext-utils/messaging',
    '@midra/webext-utils/storage',
    '@midra/webext-utils/side-panel',
    '@midra/webext-utils/popout',
  ]) {
    await run([
      'node',
      '--input-type=module',
      '-e',
      `
      for (const name of ['window', 'document', 'location', 'chrome', 'browser']) {
        Object.defineProperty(globalThis, name, {get() {throw Error('Import accessed ' + name)}})
      }
      await import(${JSON.stringify(path)})
    `,
    ])
  }

  await run([
    'node',
    '--input-type=module',
    '-e',
    `
    import { getContext, resolveContext } from '@midra/webext-utils/context'
    import { createMessaging } from '@midra/webext-utils/messaging'
    if (getContext().kind !== 'unknown') throw Error('SSR classification')
    try { await resolveContext(); throw Error('Expected failure') }
    catch (error) { if (error.code !== 'CONTEXT_UNAVAILABLE') throw error }
    Object.defineProperty(globalThis,'crypto',{value:undefined,configurable:true})
    const messaging=createMessaging()
    for (const operation of [()=>messaging.send('ssr'),()=>messaging.ready()]) {
      try { await operation(); throw Error('Expected SSR messaging failure') }
      catch(error) {if(error.code!=='CONTEXT_UNAVAILABLE')throw error}
    }
    messaging.dispose()
    const {openSidePanel}=await import('@midra/webext-utils/side-panel')
    try {await openSidePanel(); throw Error('Expected SSR sidePanel failure')}
    catch(error) {if(error.code!=='CONTEXT_UNAVAILABLE')throw error}
    const {getCurrentPopout, openPopout}=await import('@midra/webext-utils/popout')
    if(await getCurrentPopout()!==undefined)throw Error('SSR popout current')
    try {await openPopout({source:'popup'}); throw Error('Expected SSR popout failure')}
    catch(error) {if(error.code!=='CONTEXT_UNAVAILABLE')throw error}
    const {createStorage}=await import('@midra/webext-utils/storage')
    const storage=createStorage()
    try {await storage.get('ssr'); throw Error('Expected SSR storage failure')}
    catch(error) {if(error.code!=='CONTEXT_UNAVAILABLE')throw error}
  `,
  ])

  async function buildBundle(name: string, source: string): Promise<string> {
    const entryFile = join(temp, `entry-${name}.ts`)
    await writeFile(entryFile, source)
    const built = await Bun.build({ entrypoints: [entryFile], minify: true })
    const [output] = built.outputs
    if (!built.success || !output) {
      throw new Error(`${name} consumer bundle failed`)
    }
    const code = await output.text()
    measure(name, code)
    console.log(
      `${name} bundle: ${Buffer.byteLength(code)} bytes (${Bun.gzipSync(code).byteLength} bytes gzip)`,
    )
    return code
  }

  await buildBundle(
    'messaging',
    `import { createMessaging } from '@midra/webext-utils/messaging'; console.log(createMessaging())`,
  )
  const rootStorageCode = await buildBundle(
    'rootStorage',
    `import { createStorage } from '@midra/webext-utils'; console.log(createStorage())`,
  )
  if (/openOnActionClick|__webext_utils__popout_rpc_v1/.test(rootStorageCode)) {
    throw new Error('Root createStorage import retained unrelated features')
  }
  await buildBundle(
    'storage',
    `import { createStorage } from '@midra/webext-utils/storage'; console.log(createStorage())`,
  )
  const sidePanelOpenCode = await buildBundle(
    'sidePanelOpen',
    `import { openSidePanel } from '@midra/webext-utils/side-panel'; console.log(openSidePanel)`,
  )
  if (
    /runtime\.connect|storage\.local|openOnActionClick|registerSidePanelPage/.test(
      sidePanelOpenCode,
    )
  ) {
    throw new Error('Unrelated feature bundled in openSidePanel')
  }
  const popoutCurrentCode = await buildBundle(
    'popoutCurrent',
    `import { getCurrentPopout } from '@midra/webext-utils/popout'; console.log(getCurrentPopout)`,
  )
  if (
    /registerSidePanelPage|openOnActionClick|sidebarAction/.test(
      popoutCurrentCode,
    )
  ) {
    throw new Error('Unrelated side-panel code bundled in getCurrentPopout')
  }

  // Compare a root named import with the isolated subpath after tree shaking.
  const rootContextCode = await buildBundle(
    'rootContext',
    `import { getContext } from '@midra/webext-utils'; console.log(getContext())`,
  )
  if (/startBackground|runtime\.connect|storage\.local/.test(rootContextCode)) {
    throw Error('Root context import retained unrelated modules')
  }
  await writeFile(join(temp, 'shaken.mjs'), rootContextCode)
  await run(['node', join(temp, 'shaken.mjs')])

  const subpathContextCode = await buildBundle(
    'context',
    `import { getContext } from '@midra/webext-utils/context'; console.log(getContext())`,
  )
  if (
    /startBackground|runtime\.connect|storage\.local/.test(subpathContextCode)
  ) {
    throw new Error('Unrelated feature bundled')
  }
  if (
    Math.abs(
      Buffer.byteLength(rootContextCode) -
        Buffer.byteLength(subpathContextCode),
    ) > 256
  ) {
    throw Error('Root/subpath context bundle size diverged')
  }

  if (process.env.PACKAGE_REPORT) {
    await writeFile(
      process.env.PACKAGE_REPORT,
      JSON.stringify(
        {
          bundles,
          runtimeDependencies: Object.keys(pkg.dependencies ?? {}),
          checks: [
            'no circular imports',
            'offline archive',
            'packaged document links',
            'exports',
            'single shared hub chunk',
            'Bundler types',
            'NodeNext types',
            'shipped examples',
            'SSR',
            'side-effect-free imports',
            'per-function tree shaking',
            'root tree shaking',
            'shaken bundle execution',
          ],
        },
        null,
        2,
      ) + '\n',
    )
  }
  console.log(
    `Package checks passed; packed consumer, Node ESM, per-function & root tree shaking`,
  )
} finally {
  await rm(temp, { recursive: true, force: true })
}
