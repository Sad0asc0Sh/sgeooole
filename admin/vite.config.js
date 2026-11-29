import { readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { cpus } from 'node:os'
import { dirname, join } from 'node:path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const localRequire = createRequire(import.meta.url)

const collectNamedModuleExports = (pkgName, subdir, resolveFromPkg) => {
  try {
    const baseRequire = resolveFromPkg
      ? createRequire(localRequire.resolve(`${resolveFromPkg}/package.json`))
      : localRequire
    const pkgDir = dirname(baseRequire.resolve(`${pkgName}/package.json`))
    const targetDir = subdir ? join(pkgDir, ...subdir.split('/')) : pkgDir
    const files = readdirSync(targetDir)
    return new Set(
      files
        .filter((file) => file.endsWith('.js') && !file.startsWith('_') && file !== 'index.js')
        .map((file) => file.replace(/\.js$/, '')),
    )
  } catch {
    return null
  }
}

/**
 * Rewrites barrel named imports (e.g. `@ant-design/icons`, `lodash-es`) to direct
 * per-module imports during production builds so Rollup does not load, parse, and
 * retain thousands of unused ASTs in memory.
 */
const directBarrelImportsPlugin = (targets) => {
  const configs = targets
    .map(({ pkgName, subdir, resolveFromPkg, fileFilter }) => {
      const validExports = collectNamedModuleExports(pkgName, subdir, resolveFromPkg)
      if (!validExports || validExports.size === 0) return null
      return {
        pkgName,
        subPath: subdir ? `${pkgName}/${subdir}` : pkgName,
        validExports,
        fileFilter,
      }
    })
    .filter(Boolean)

  return {
    name: 'direct-barrel-imports',
    apply: 'build',
    transform(code, id) {
      if (configs.length === 0) return null
      const normalizedId = id.replace(/\\/g, '/')
      const active = configs.filter((cfg) => cfg.fileFilter(normalizedId) && code.includes(cfg.pkgName))
      if (active.length === 0) return null

      let ast
      try {
        ast = this.parse(code)
      } catch {
        return null
      }

      const byPkg = new Map(active.map((cfg) => [cfg.pkgName, cfg]))
      const edits = []

      for (const node of ast.body) {
        if (node.type !== 'ImportDeclaration') continue
        const cfg = byPkg.get(node.source?.value)
        if (!cfg || !Array.isArray(node.specifiers) || node.specifiers.length === 0) continue

        const directLines = []
        const fallbackSpecs = []
        let rewrittenCount = 0
        let bailOut = false

        for (const spec of node.specifiers) {
          if (spec.type === 'ImportDefaultSpecifier') {
            directLines.push(`import ${spec.local.name} from '${cfg.pkgName}';`)
          } else if (spec.type === 'ImportSpecifier' && cfg.validExports.has(spec.imported.name)) {
            directLines.push(`import ${spec.local.name} from '${cfg.subPath}/${spec.imported.name}';`)
            rewrittenCount++
          } else if (spec.type === 'ImportSpecifier') {
            fallbackSpecs.push(
              spec.imported.name === spec.local.name
                ? spec.imported.name
                : `${spec.imported.name} as ${spec.local.name}`,
            )
          } else {
            bailOut = true
            break
          }
        }

        if (bailOut || rewrittenCount === 0) continue
        if (fallbackSpecs.length > 0) {
          directLines.push(`import { ${fallbackSpecs.join(', ')} } from '${cfg.pkgName}';`)
        }
        edits.push({ start: node.start, end: node.end, text: directLines.join('\n') })
      }

      if (edits.length === 0) return null

      let nextCode = code
      for (let i = edits.length - 1; i >= 0; i--) {
        nextCode = nextCode.slice(0, edits[i].start) + edits[i].text + nextCode.slice(edits[i].end)
      }
      return { code: nextCode, map: null }
    },
  }
}

/**
 * Rollup runs `renderChunk` for all chunks concurrently via `Promise.all`.
 * Bounding `vite:esbuild-transpile` prevents dozens of parallel esbuild transforms
 * from spiking memory and stalling small VPS builds on the largest chunks.
 */
const limitEsbuildRenderChunkPlugin = (maxConcurrent = 2) => {
  let active = 0
  const waitQueue = []
  const acquire = () =>
    active < maxConcurrent
      ? ((active += 1), Promise.resolve())
      : new Promise((resolve) => waitQueue.push(resolve))
  const release = () => {
    const next = waitQueue.shift()
    if (next) next()
    else active -= 1
  }

  return {
    name: 'limit-esbuild-render-chunk',
    apply: 'build',
    configResolved(config) {
      const esbuildTranspile = config.plugins.find((plugin) => plugin.name === 'vite:esbuild-transpile')
      if (!esbuildTranspile) return

      if (typeof esbuildTranspile.renderChunk === 'function') {
        esbuildTranspile.renderChunk = wrap(esbuildTranspile.renderChunk)
      } else if (typeof esbuildTranspile.renderChunk?.handler === 'function') {
        esbuildTranspile.renderChunk.handler = wrap(esbuildTranspile.renderChunk.handler)
      }

      function wrap(orig) {
        return async function (...args) {
          await acquire()
          try {
            return await orig.apply(this, args)
          } finally {
            release()
          }
        }
      }
    },
  }
}

const vendorChunks = [
  { name: 'vendor-react', packages: ['react', 'react-dom', 'react-router-dom', '@remix-run/router', 'scheduler'] },
  { name: 'vendor-icons', packages: ['@ant-design/icons', '@ant-design/icons-svg'] },
  {
    name: 'vendor-rc',
    packages: ['rc-', '@rc-component/', '@babel/runtime', '@ant-design/cssinjs', '@ant-design/colors', '@ant-design/fast-color'],
  },
  { name: 'vendor-antd', packages: ['antd', '@ant-design/react-slick'] },
  { name: 'vendor-charts', packages: ['@ant-design/charts', 'recharts', 'd3-'] },
  { name: 'vendor-editor', packages: ['quill', 'react-quilljs', 'parchment'] },
  { name: 'vendor-date', packages: ['dayjs', 'jalaliday', 'react-multi-date-picker', 'react-date-object'] },
  { name: 'vendor-state', packages: ['zustand', '@tanstack/react-query', 'axios'] },
]

const getVendorChunk = (id) => {
  if (!id.includes('node_modules')) return undefined

  const normalizedId = id.replace(/\\/g, '/')
  for (const { name, packages } of vendorChunks) {
    if (
      packages.some((pkg) =>
        pkg.endsWith('/') || pkg.endsWith('-')
          ? normalizedId.includes(`/node_modules/${pkg}`)
          : normalizedId.includes(`/node_modules/${pkg}/`),
      )
    ) {
      return name
    }
  }

  return undefined
}

const maxRenderChunkConcurrency = Math.min(Math.max(cpus().length, 1), 2)

const normalizeAllowedHost = (value) =>
  value
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '')

const DEFAULT_ALLOWED_HOSTS = ['admin.ekgkala.ir', 'ekgkala.ir', 'www.ekgkala.ir']
const extraAllowedHosts = (process.env.VITE_ALLOWED_HOSTS || process.env.ADMIN_ALLOWED_HOSTS || '')
  .split(',')
  .map(normalizeAllowedHost)
  .filter(Boolean)
const allowedHosts = [...new Set([...DEFAULT_ALLOWED_HOSTS, ...extraAllowedHosts])]

export default defineConfig(({ command }) => ({
  plugins: [
    react(),
    directBarrelImportsPlugin([
      {
        pkgName: '@ant-design/icons',
        subdir: 'es/icons',
        fileFilter: (id) => !id.includes('/node_modules/'),
      },
      {
        pkgName: 'lodash-es',
        subdir: '',
        resolveFromPkg: 'quill',
        fileFilter: (id) => id.includes('/node_modules/quill/'),
      },
    ]),
    limitEsbuildRenderChunkPlugin(maxRenderChunkConcurrency),
  ],
  esbuild: command === 'build' ? {
    // `build.sourcemap` is false, but Vite's esbuild renderChunk pass still defaults
    // to `sourcemap: true` unless disabled here (avoids ~9.5 MB of discarded JSON maps).
    sourcemap: false,
  } : undefined,
  server: {
    port: 3001,
    host: '0.0.0.0',
    allowedHosts,
  },
  preview: {
    port: 3001,
    host: '0.0.0.0',
    allowedHosts,
  },
  build: {
    // Avoid keeping gzip/brotli size calculations in memory on small VPS builds.
    reportCompressedSize: false,
    sourcemap: false,
    chunkSizeWarningLimit: 1400,
    rollupOptions: {
      output: {
        manualChunks: getVendorChunk,
      },
    },
  },
}))
