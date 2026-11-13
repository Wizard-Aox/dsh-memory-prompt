/**
 * Memory prompt session plugin.
 *
 * Reads one Markdown file from disk and contributes its text as a scoped
 * system-prompt section, so the file's contents stay resident in the prompt
 * while remaining editable without restarting the session.
 *
 * Why a separate row instead of `dsh-persona`: persona owns exactly two fixed
 * slot names (`deployment:persona-prefix` / `-suffix`) and may only mount once
 * per scope. This row registers a slot of its own, so a preset can mount it,
 * drop it, or point it at a different file independently of its identity.
 *
 * Mount at the **profile plane**, not inside a preset. A section registered at
 * the profile root is inherited by every agent of every preset, and its text
 * callback still receives that agent on the assembly — so the file is resolved
 * per session and each workspace gets its own facts. Registering here keeps the
 * row out of every preset's plugin list instead of being copied into each one.
 *
 * This single instance therefore serves every session in the process, across
 * all presets and workspaces. All state must be keyed by workspace, never held
 * as one slot.
 *
 * @module memory-prompt
 */
import { existsSync, mkdirSync, readFileSync, watch, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 随包发布的 Markdown 文案目录。改文案改这里，不用碰代码。 */
const CONTENT_DIR = join(dirname(fileURLToPath(import.meta.url)), 'content')

/**
 * 读一段随包文案。
 *
 * 文案放文件而不是字符串里：改内容不用碰代码，也能在编辑器里直接预览。
 * 读不到时返回空串——空串在 seedIfMissing 里表示"不要创建"，是安全的降级。
 * @param {string} name - content 目录下的文件名。
 * @returns {string} 文件内容（去掉尾部空行）。
 */
function readContent(name) {
  try {
    return readFileSync(join(CONTENT_DIR, name), 'utf8').trimEnd()
  } catch {
    return ''
  }
}
/** Cordis plugin name used by loader diagnostics. */
const name = 'memory-prompt'

/** The services this row requires before it can resolve a workspace. */
const inject = ['systemPrompt', 'workingDirectory']

/**
 * Shipped defaults.
 *
 * These live in code rather than in `cordis.patch.yml` on purpose: the texts are
 * long, YAML block scalars are indentation-fragile, and they change far less
 * often than the config does. A deployment overrides any field through the row's
 * `config`; an empty string is a deliberate opt-out (see `seedIfMissing`).
 *
 * Both files live under `.dsh/skills/memory/` so a workspace keeps its whole
 * memory surface in one directory that belongs to the harness, and so the skill
 * bundle and the facts sit together.
 */
const DEFAULTS = {
  path: '.dsh/skills/memory/FACT.md',
  sectionName: 'memory:facts',
  order: 650,
  heading: '# 本工作区的项目事实（.dsh/skills/memory/FACT.md）',
  guideName: 'memory:guide',
  guideOrder: 640,
  skillPath: '.dsh/skills/memory/SKILL.md',
  watch: true,
  guide: readContent('guide.md'),
  template: readContent('FACT.md'),
  skillTemplate: readContent('SKILL.md'),
}

/**
 * Validate and normalize one raw loader config by hand.
 *
 * There is deliberately **no** exported `Config`: `resolveConfig` in
 * `@deepseek-ai/cordis` calls `runtime.Config['~standard'].validate(config)`
 * whenever `Config` is truthy, so a plain function there throws
 * "Cannot read properties of undefined (reading 'validate')" and aborts session
 * creation. A schema library is not an option either — a profile directory has
 * no `node_modules` — so validation happens here, inside apply().
 *
 * `path` is **workspace-relative** (e.g. `memory/FACT.md`) and resolves against
 * the session's working directory, so one preset can serve every workspace.
 *
 * @param raw - untrusted loader config.
 * @returns normalized config.
 * @throws when `path` is missing or a field has the wrong type.
 */
function normalizeConfig(raw) {
  const value = raw ?? {}
  const path = value.path ?? DEFAULTS.path
  if (typeof path !== 'string' || path.length === 0)
    throw new TypeError('memory-prompt: config.path must be a non-empty string')
  const sectionName = value.sectionName ?? DEFAULTS.sectionName
  if (typeof sectionName !== 'string' || sectionName.length === 0)
    throw new TypeError('memory-prompt: config.sectionName must be a non-empty string')
  const order = value.order ?? DEFAULTS.order
  if (typeof order !== 'number' || !Number.isFinite(order))
    throw new TypeError('memory-prompt: config.order must be a finite number')
  const heading = value.heading ?? DEFAULTS.heading
  if (typeof heading !== 'string')
    throw new TypeError('memory-prompt: config.heading must be a string')
  const template = value.template ?? DEFAULTS.template
  if (typeof template !== 'string')
    throw new TypeError('memory-prompt: config.template must be a string')

  // The usage guide is the plugin's own function description, so it ships
  // here rather than in the preset's persona: a persona describes who the
  // agent is, while this row owns how its files work.
  const guideName = value.guideName ?? DEFAULTS.guideName
  if (typeof guideName !== 'string' || guideName.length === 0)
    throw new TypeError('memory-prompt: config.guideName must be a non-empty string')
  const guideOrder = value.guideOrder ?? DEFAULTS.guideOrder
  if (typeof guideOrder !== 'number' || !Number.isFinite(guideOrder))
    throw new TypeError('memory-prompt: config.guideOrder must be a finite number')
  const guide = value.guide ?? DEFAULTS.guide
  if (typeof guide !== 'string')
    throw new TypeError('memory-prompt: config.guide must be a string')

  // Skill scaffolding: created beside the memory file so a fresh workspace is
  // immediately usable without the agent inventing a directory layout.
  const skillPath = value.skillPath ?? DEFAULTS.skillPath
  if (typeof skillPath !== 'string')
    throw new TypeError('memory-prompt: config.skillPath must be a string')
  const skillTemplate = value.skillTemplate ?? DEFAULTS.skillTemplate
  if (typeof skillTemplate !== 'string')
    throw new TypeError('memory-prompt: config.skillTemplate must be a string')

  return {
    path,
    sectionName,
    order,
    heading,
    template,
    guideName,
    guideOrder,
    guide,
    skillPath,
    skillTemplate,
    // Forced off, not configurable: the body is user/agent-edited Markdown, and
    // the registry interpolates strictly — one literal `{{name}}` in a FACT.md
    // would throw and take down the whole system prompt. Memory text is prose,
    // never a template.
    interpolate: false,
    watch: value.watch ?? true,
  }
}

/** Track one file's latest text without ever awaiting inside the section provider. */
class MemoryFile {
  /** Latest successfully read text; `''` until the first read lands. */
  text = ''
  /** Last read failure message, or `null` while healthy. */
  error = null
  /** Watch handle, present only while observing. */
  watcher = null
  /** Cached read so overlapping requests do not stack. */
  reading = null

  constructor(ctx, file, enabled) {
    this.ctx = ctx
    this.file = file
    // Seed synchronously: the first assemble may run before any async read
    // settles, and a resident memory section that renders empty once is worse
    // than a blocking read during mount.
    try {
      this.text = readFileSync(this.file, 'utf8')
    } catch (error) {
      this.error = String(error)
      ctx.logger.warn(`memory-prompt: cannot read ${this.file}: ${this.error}`)
    }
    if (!enabled) return
    try {
      this.watcher = watch(this.file, { persistent: false }, () => {
        void this.reload()
      })
      // A watcher failure must not take the session down: the cached text
      // simply stops updating, and the next manual read reports the cause.
      this.watcher.on('error', (error) => {
        ctx.logger.warn(`memory-prompt: watch failed for ${this.file}: ${String(error)}`)
      })
    } catch (error) {
      ctx.logger.warn(`memory-prompt: cannot watch ${this.file}: ${String(error)}`)
    }
  }

  /** Re-read the file and cache its text. Concurrent callers share one read. */
  async reload() {
    if (this.reading !== null) return this.reading
    this.reading = (async () => {
      try {
        this.text = await readFile(this.file, 'utf8')
        if (this.error !== null) {
          this.ctx.logger.info(`memory-prompt: recovered ${this.file}`)
          this.error = null
        }
      } catch (error) {
        // Keep the last good text: a temporarily unreadable file should not
        // silently erase the resident facts from the prompt.
        this.error = String(error)
        this.ctx.logger.warn(`memory-prompt: cannot read ${this.file}: ${this.error}`)
      } finally {
        this.reading = null
      }
      return this.text
    })()
    return this.reading
  }

  /** Rendered section body for the current cache. */
  body(heading) {
    const text = this.text.trim()
    if (text.length === 0) return ''
    return heading.length === 0 ? text : `${heading}\n\n${text}`
  }

  dispose() {
    const watcher = this.watcher
    this.watcher = null
    if (watcher !== null) watcher.close()
  }
}

/**
 * Read the session's working directory from the service.
 *
 * The service performs projection lookups that throw on a malformed session,
 * so this call is guarded rather than trusted to its caller.
 *
 * @param ctx - the agent scope context (supplies the workingDirectory service).
 * @param agent - the agent whose session directory to read.
 * @returns the absolute workspace path.
 * @throws when the service is absent, the session is missing, or no path exists.
 */
function resolveCwd(ctx, agent) {
  const workingDirectory = ctx.get('workingDirectory')
  if (workingDirectory === undefined)
    throw new Error('memory-prompt: the workingDirectory service is not mounted')
  const session = agent?.session
  if (session === undefined)
    throw new Error('memory-prompt: no agent session in this assembly')
  let cwd
  try {
    cwd = workingDirectory.get(session)
  } catch (error) {
    throw new Error(`memory-prompt: cannot read the session directory: ${String(error)}`)
  }
  if (typeof cwd !== 'string' || cwd.length === 0)
    throw new Error('memory-prompt: the session has no working directory')
  return cwd
}

/**
 * Resolve the memory file for one assembly's working directory.
 *
 * The persona is a portable identity carrier: the same preset mounts in any
 * workspace, so the memory file must follow the session, never a hard-coded
 * project path. `relativePath` is workspace-relative by design.
 *
 * The agent travels on the **assembly** context (`assembleContextFor()` builds
 * `{ agent, scope, signal }`), not on the plugin context — reading `ctx.agent`
 * here would always be undefined.
 *
 * @param ctx - the agent scope context (supplies the workingDirectory service).
 * @param agent - the agent whose session directory to use.
 * @param relativePath - workspace-relative file path, e.g. `memory/FACT.md`.
 * @returns the absolute memory file path.
 */
function resolveFile(ctx, agent, relativePath) {
  const cwd = resolveCwd(ctx, agent)
  return isAbsolute(relativePath) ? relativePath : resolve(cwd, relativePath)
}

/**
 * Seed a starter file when the workspace has none yet.
 *
 * A session in a fresh workspace must not fail or render an empty section:
 * writing a starter file gives the agent something to read and edit. An
 * existing file is never touched, and an empty template seeds nothing — that
 * keeps `template: ''` and `skillTemplate: ''` behaving the same way, so a
 * deployment can opt out of scaffolding entirely.
 *
 * @param ctx - agent scope context, for logging.
 * @param file - absolute target path.
 * @param template - starter Markdown written only when the file is absent.
 */
function seedIfMissing(ctx, file, template) {
  if (template.length === 0) return
  if (existsSync(file)) return
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, template, { encoding: 'utf8', flag: 'wx' })
    ctx.logger.info(`memory-prompt: created ${file}`)
  } catch (error) {
    // EEXIST means another agent won the race: that is success, not failure.
    if (error?.code === 'EEXIST') return
    ctx.logger.warn(`memory-prompt: cannot create ${file}: ${String(error)}`)
  }
}

/**
 * Register the workspace memory file as a scoped system-prompt section.
 * @param ctx - an agent scope context.
 * @param rawConfig - workspace-relative file location and section placement.
 */
function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)

  // One preset mounts ONCE per process and every session in that preset shares
  // this plugin instance, while each session may sit in a different workspace.
  // Cache per workspace, never per instance: a single `memory` slot would make
  // the second workspace render the first one's facts.
  const perWorkspace = new Map()
  // Failure reporting state. A one-shot flag silenced every later failure —
  // including genuinely different ones — so this keeps the last message and
  // only escalates when the reason changes. Repeats drop to debug so the hot
  // render path stays quiet without going fully dark.
  let lastFailure = null

  const entryFor = (agent, cwd) => {
    const existing = perWorkspace.get(cwd)
    if (existing !== undefined) return existing
    const file = resolveFile(ctx, agent, config.path)
    seedIfMissing(ctx, file, config.template)
    // Scaffold the workspace skill next to the memory file. The base is the
    // session's working directory, not the directory above `memory/`: with
    // `memory/FACT.md` those differ and the latter escapes the workspace.
    if (config.skillPath.length > 0 && config.skillTemplate.length > 0) {
      const skillFile = isAbsolute(config.skillPath)
        ? config.skillPath
        : resolve(cwd, config.skillPath)
      seedIfMissing(ctx, skillFile, config.skillTemplate)
    }
    const entry = { memory: new MemoryFile(ctx, file, config.watch) }
    perWorkspace.set(cwd, entry)
    return entry
  }

  const memoryFor = (agent) => {
    try {
      return entryFor(agent, resolveCwd(ctx, agent)).memory
    } catch (error) {
      // Degrade, never throw: a preset must stay mountable even when the
      // session has no directory yet.
      const message = String(error)
      if (message !== lastFailure) {
        // A new reason — always surface it. This is what the one-shot flag lost.
        lastFailure = message
        ctx.logger.warn(`memory-prompt: not active in this session: ${message}`)
      } else if (typeof ctx.logger.debug === 'function') {
        // Same reason again: the section renders on every assembly, so this
        // path can fire constantly. Keep it out of the warning stream.
        ctx.logger.debug(`memory-prompt: still not active: ${message}`)
      }
      return null
    }
  }

  // Function guide: this row owns how its files work, so the explanation is
  // injected here rather than living in the preset persona.
  if (config.guide.length > 0) {
    ctx.effect(
      () =>
        ctx.systemPrompt.section({
          name: config.guideName,
          order: config.guideOrder,
          text: config.guide,
          interpolate: false,
        }),
      'memory-prompt.guide()',
    )
  }

  ctx.effect(
    () =>
      ctx.systemPrompt.section({
        name: config.sectionName,
        order: config.order,
        text: (assembly) => memoryFor(assembly?.agent)?.body(config.heading) ?? '',
        interpolate: false,
      }),
    'memory-prompt.section()',
  )

  ctx.effect(() => () => {
    for (const entry of perWorkspace.values()) entry.memory.dispose()
    perWorkspace.clear()
  }, 'memory-prompt.watch')
}

// No `Config` export on purpose — see normalizeConfig() for the reason.
export { apply, inject, name }
