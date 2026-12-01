#!/usr/bin/env node
/**
 * Build the DSH plugin-market index (format 1) for this bundle.
 *
 *   node build-index.mjs --repo https://github.com/<you>/dsh-zju-webvpn --commit <40-hex>
 *   node build-index.mjs                       # npm source, default registry
 *
 * Writes index.json plus icons/ next to this file. Host that directory on any
 * static host (GitHub raw, Pages, object storage) and add the index URL in
 * DSH: 插件 → 发现 → 添加索引源.
 */
import { createRequire } from 'node:module'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const pkgDir = resolve(here, '..')
const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'))

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback
}

const repo = arg('repo', 'https://github.com/cjq99419/dsh-zju-webvpn')
const commit = arg('commit', '')
const git = arg('source', commit ? 'git' : 'npm') === 'git'

const zh = JSON.parse(readFileSync(join(pkgDir, 'locale', 'zh.json'), 'utf8')).meta
const en = JSON.parse(readFileSync(join(pkgDir, 'locale', 'en.json'), 'utf8')).meta

const source = git
  ? { type: 'git', url: repo, commit, ...(arg('path', '') ? { path: arg('path') } : {}) }
  : { type: 'npm' }

const index = {
  format: 1,
  title: { zh: '浙大内网模型', en: 'ZJU intranet models' },
  description: {
    zh: '通过 ZJU WebVPN 把只在校园内网可达的 OpenAI 兼容模型接进 DSH。',
    en: 'Bridge WebVPN-only, OpenAI-compatible models into DSH.',
  },
  plugins: [
    {
      name: pkg.name,
      title: { zh: zh.title, en: en.title },
      description: { zh: zh.description, en: en.description },
      icon: 'icons/icon.png',
      ...(arg('author', '') ? { author: arg('author', '') } : {}),
      homepage: `${repo}#readme`,
      repository: { url: repo, directory: arg('path', '') || undefined },
      metadata: { keywords: pkg.keywords ?? [], labels: [] },
      versions: [
        {
          version: pkg.version,
          publishTimestamp: Math.floor(Date.now() / 1000),
          source,
          engines: { dsh: pkg.engines?.dsh ?? '>=0.2.2-0 <0.3.0' },
        },
      ],
    },
  ],
}

mkdirSync(join(here, 'icons'), { recursive: true })
copyFileSync(join(pkgDir, 'icon.png'), join(here, 'icons', 'icon.png'))
writeFileSync(join(here, 'index.json'), `${JSON.stringify(index, null, 2)}\n`)
console.log(`wrote ${join(here, 'index.json')} (${git ? `git ${commit.slice(0, 7)}` : 'npm'})`)

// Validate with the running DSH installation's own rule set.
const install = process.env.DSH_INSTALL_DIR
if (install) {
  try {
    const require = createRequire(join(install, 'noop.js'))
    const entry = require.resolve('@deepseek-ai/dsh-plugin-market-index')
    const { parseMarketIndex } = await import(pathToFileURL(entry).href)
    const parsed = parseMarketIndex(JSON.parse(readFileSync(join(here, 'index.json'), 'utf8')), `${repo}/raw/main/market/index.json`)
    console.log(`validated: ${parsed.plugins.length} plugin, ${parsed.plugins[0].versions.length} version`)
  } catch (error) {
    console.error(`validation FAILED: ${error.message}`)
    if (error.path) console.error(`  at ${error.path}`)
    process.exitCode = 1
  }
}
