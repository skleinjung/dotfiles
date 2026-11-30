#!/usr/bin/env node
// Runs a list of mutations, one at a time, and proves that the tree is restored after each one.
// Usage: node mutants.mjs <init|run|verify|report> [options]. See SKILL.md, "Runner".
import { spawnSync } from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const EXIT = { ok: 0, usage: 2, dirty: 3, lock: 4, baseline: 5 }
const LOCK_CONFLICT = 97
const DEFAULT_EXCLUDE = String.raw`(\.(test|spec)\.[cm]?[jt]sx?$)|(^|/)(node_modules|dist|coverage|\.turbo)(/|$)`

const fail = (code, message) => {
  console.error(`mutants: ${message}`)
  process.exit(code)
}

/**
 * Runs git with no optional lock. The runner never writes the index, so a different git process
 * in the same working tree, such as `git status`, cannot make a restore fail.
 */
const git = (args, input) => {
  const result = spawnSync('git', args, {
    input,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    maxBuffer: 256 * 1024 * 1024,
  })
  if (result.status !== 0) {
    fail(EXIT.usage, `git ${args.join(' ')} failed: ${String(result.stderr).trim()}`)
  }
  return result.stdout
}

const gitRoot = () => {
  const result = spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' })
  if (result.status !== 0) {
    fail(EXIT.usage, 'the runner needs a git working tree.')
  }
  return result.stdout.trim()
}

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    dir: { type: 'string' },
    file: { type: 'string', multiple: true },
    protect: { type: 'string', multiple: true },
    exclude: { type: 'string' },
    test: { type: 'string' },
    valid: { type: 'string' },
    mutants: { type: 'string' },
    from: { type: 'string' },
    to: { type: 'string' },
    only: { type: 'string', multiple: true },
    redo: { type: 'boolean' },
    restore: { type: 'boolean' },
    'budget-seconds': { type: 'string' },
    'test-timeout': { type: 'string' },
    'lock-file': { type: 'string' },
    'lock-wait': { type: 'string' },
  },
})

const command = positionals[0]
const root = gitRoot()
const dir = resolve(options.dir ?? join(root, '.superpowers', 'break-test'))
const statePath = join(dir, 'state.json')
const resultsPath = join(dir, 'results.jsonl')
const currentPath = join(dir, 'current.json')
const pidPath = join(dir, 'run.pid')

const readState = () => {
  if (!existsSync(statePath)) {
    fail(EXIT.usage, `no state in ${dir}. Run "init" first.`)
  }
  return JSON.parse(readFileSync(statePath, 'utf8'))
}

/** Each file below the protected roots that the exclude pattern does not match, with its git blob ID. */
const protectedHashes = (state) => {
  const exclude = new RegExp(state.exclude)
  const names = []
  const walk = (path) => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const full = join(path, entry.name)
      const name = relative(root, full)
      if (exclude.test(name)) {
        continue
      }
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile()) {
        names.push(name)
      }
    }
  }
  for (const protectedRoot of state.protect) {
    walk(resolve(root, protectedRoot))
  }
  // A file that git ignores, such as a coverage report that a test run writes, is not protected.
  const ignoredRun = spawnSync('git', ['-C', root, 'check-ignore', '--stdin'], { encoding: 'utf8', input: names.join('\n') })
  const ignored = new Set((ignoredRun.stdout ?? '').split('\n').filter((line) => line !== ''))
  const kept = names.filter((name) => !ignored.has(name)).sort()
  if (kept.length === 0) {
    return {}
  }
  const ids = String(git(['-C', root, 'hash-object', '--stdin-paths'], kept.join('\n'))).trim().split('\n')
  return Object.fromEntries(kept.map((name, index) => [name, ids[index]]))
}

/** One ID for the state of all the protected files: the git blob ID of the list of their names and blob IDs. */
const treeState = (hashes) =>
  String(
    git(
      ['hash-object', '--stdin'],
      Object.keys(hashes)
        .sort()
        .map((name) => `${hashes[name]} ${name}\n`)
        .join(''),
    ),
  ).trim()

/** The files whose content differs from the state at "init", and the files that were added or removed. */
const differences = (state) => {
  const now = protectedHashes(state)
  const names = new Set([...Object.keys(now), ...Object.keys(state.hashes)])
  return [...names].filter((name) => now[name] !== state.hashes[name]).sort()
}

/** Writes the blob that `init` stored in the object database of git over the file. It does not use the index. */
const restoreFile = (state, file) => {
  const target = resolve(root, file)
  const temporary = `${target}.break-test-restore`
  writeFileSync(temporary, git(['-C', root, 'cat-file', 'blob', state.hashes[file]]))
  renameSync(temporary, target)
}

/** Restores the file of a mutation that a stopped run left in place. */
const recover = (state) => {
  if (existsSync(currentPath)) {
    const { id, file } = JSON.parse(readFileSync(currentPath, 'utf8'))
    restoreFile(state, file)
    rmSync(currentPath)
    console.error(`mutants: a stopped run left ${id} in ${file}. The file is restored.`)
  }
}

const isAlive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const takeRunLock = () => {
  if (existsSync(pidPath)) {
    const pid = Number(readFileSync(pidPath, 'utf8'))
    if (pid !== process.pid && isAlive(pid)) {
      fail(EXIT.lock, `a run with the process ID ${pid} uses ${dir}. One run at a time in a working tree.`)
    }
  }
  writeFileSync(pidPath, String(process.pid))
}

const releaseRunLock = () => {
  rmSync(pidPath, { force: true })
}

/** Runs a shell command, with the shared lock when the state has one. */
const runShell = (state, text, timeoutSeconds) => {
  const inner = ['timeout', '--kill-after=5', String(timeoutSeconds), 'sh', '-c', text]
  const argv =
    state.lockFile === undefined ?
      inner
    : ['flock', '-w', String(state.lockWait), '-E', String(LOCK_CONFLICT), state.lockFile, ...inner]
  const result = spawnSync(argv[0], argv.slice(1), { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  return { status: result.status ?? 1, output: `${result.stdout ?? ''}${result.stderr ?? ''}` }
}

const tail = (text, lines) => text.trimEnd().split('\n').slice(-lines).join('\n')

const init = () => {
  const files = options.file ?? []
  if (files.length === 0 || options.test === undefined) {
    fail(EXIT.usage, 'init needs --file <path> (one or more) and --test "<command>".')
  }
  if (existsSync(currentPath) && existsSync(statePath)) {
    recover(readState())
  }
  const state = {
    files,
    protect: options.protect ?? [...new Set(files.map((file) => dirname(file)))],
    exclude: options.exclude ?? DEFAULT_EXCLUDE,
    test: options.test,
    valid: options.valid,
    testTimeout: Number(options['test-timeout'] ?? 120),
    lockFile: options['lock-file'],
    lockWait: Number(options['lock-wait'] ?? 1200),
    hashes: {},
  }
  mkdirSync(dir, { recursive: true })
  for (const file of files) {
    if (!existsSync(resolve(root, file))) {
      fail(EXIT.usage, `no such file: ${file}`)
    }
  }
  state.hashes = protectedHashes(state)
  for (const file of files) {
    if (state.hashes[file] === undefined) {
      fail(EXIT.usage, `${file} is not below a protected root, or the exclude pattern matches it.`)
    }
    // Stores the content of the file as a blob, so that a restore reads it from the object database.
    git(['-C', root, 'hash-object', '-w', '--', file])
  }
  state.treeState = treeState(state.hashes)

  const started = Date.now()
  const baseline = runShell(state, state.test, state.testTimeout)
  if (baseline.status === LOCK_CONFLICT) {
    fail(EXIT.lock, 'the wait for the shared lock ended. Report this with the output of "lslocks".')
  }
  if (baseline.status !== 0) {
    console.error(tail(baseline.output, 30))
    fail(EXIT.baseline, `the tests fail with no mutation (exit code ${baseline.status}). Correct that first.`)
  }
  state.baselineSeconds = Math.round((Date.now() - started) / 100) / 10
  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`)
  writeFileSync(resultsPath, '')
  console.log(
    `mutants: ready in ${dir}. ${files.length} file(s) to mutate, ${Object.keys(state.hashes).length} protected file(s), ` +
      `tests pass in ${state.baselineSeconds} s. Tree state ${state.treeState}.`,
  )
}

const readResults = () =>
  existsSync(resultsPath) ?
    readFileSync(resultsPath, 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line))
  : []

const FINAL = new Set(['KILLED', 'SURVIVED', 'TIMEOUT'])

/** Returns the new text, or a reason that the mutation cannot be applied. */
const applyMutation = (before, mutation) => {
  const count = before.split(mutation.find).length - 1
  if (count === 0) {
    return { reason: 'the text to find is not in the file' }
  }
  if (count > 1 && mutation.occurrence === undefined) {
    return { reason: `the text to find is in the file ${count} times. Make it longer, or give "occurrence".` }
  }
  const wanted = mutation.occurrence ?? 1
  let index = -1
  for (let n = 0; n < wanted; n += 1) {
    index = before.indexOf(mutation.find, index + 1)
    if (index === -1) {
      return { reason: `the file has no occurrence ${wanted}` }
    }
  }
  const after = before.slice(0, index) + mutation.replace + before.slice(index + mutation.find.length)
  return after === before ? { reason: 'the replacement is equal to the text' } : { after }
}

const run = () => {
  const state = readState()
  if (options.mutants === undefined) {
    fail(EXIT.usage, 'run needs --mutants <file.json>.')
  }
  const all = JSON.parse(readFileSync(resolve(options.mutants), 'utf8'))
  const ids = new Set()
  for (const mutation of all) {
    if (typeof mutation.id !== 'string' || ids.has(mutation.id)) {
      fail(EXIT.usage, `each mutation needs an "id" that no other mutation has: ${JSON.stringify(mutation.id)}`)
    }
    ids.add(mutation.id)
    if (!state.files.includes(mutation.file)) {
      fail(EXIT.usage, `${mutation.id}: ${mutation.file} is not a file of "init". Run "init" again with each file.`)
    }
  }

  takeRunLock()
  recover(state)
  const dirty = differences(state)
  if (dirty.length > 0) {
    releaseRunLock()
    fail(
      EXIT.dirty,
      `protected files differ from the state at "init": ${dirty.join(', ')}. ` +
        'Run "verify --restore" for a mutated file, or "init" again after an intended change.',
    )
  }

  const done = new Set(
    readResults()
      .filter((result) => FINAL.has(result.result))
      .map((result) => result.id),
  )
  const from = Number(options.from ?? 0)
  const to = Number(options.to ?? all.length)
  const only = options.only === undefined ? undefined : new Set(options.only)
  const selected = all
    .slice(from, to)
    .filter((mutation) => (only === undefined || only.has(mutation.id)) && (options.redo === true || !done.has(mutation.id)))
  const budget = Number(options['budget-seconds'] ?? 120) * 1000
  const started = Date.now()

  let active
  const stop = () => {
    if (active !== undefined) {
      restoreFile(state, active)
      rmSync(currentPath, { force: true })
    }
    releaseRunLock()
    process.exit(130)
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)

  let ran = 0
  let next
  for (const mutation of selected) {
    if (ran > 0 && Date.now() - started + state.testTimeout * 1000 > budget) {
      next = all.indexOf(mutation)
      break
    }
    const target = resolve(root, mutation.file)
    const applied = applyMutation(readFileSync(target, 'utf8'), mutation)
    const record = (result, extra = {}) => {
      appendFileSync(resultsPath, `${JSON.stringify({ id: mutation.id, file: mutation.file, note: mutation.note, result, ...extra })}\n`)
      console.log(`${mutation.id}\t${result}\t${mutation.file}\t${mutation.note ?? ''}`)
    }
    if (applied.after === undefined) {
      record('NOT APPLIED', { reason: applied.reason })
      continue
    }

    writeFileSync(currentPath, JSON.stringify({ id: mutation.id, file: mutation.file }))
    active = mutation.file
    writeFileSync(target, applied.after)

    let outcome
    const valid = state.valid === undefined ? { status: 0, output: '' } : runShell(state, state.valid, state.testTimeout)
    if (valid.status === LOCK_CONFLICT) {
      outcome = { result: 'LOCK' }
    } else if (valid.status !== 0) {
      outcome = { result: 'NOT VALID', output: tail(valid.output, 15) }
    } else {
      const test = runShell(state, state.test, state.testTimeout)
      outcome =
        test.status === LOCK_CONFLICT ? { result: 'LOCK' }
        : test.status === 0 ? { result: 'SURVIVED' }
        : test.status === 124 || test.status === 137 ? { result: 'TIMEOUT', output: tail(test.output, 15), full: test.output }
        : { result: 'KILLED', output: tail(test.output, 40), full: test.output }
    }

    if (outcome.full !== undefined) {
      mkdirSync(join(dir, 'output'), { recursive: true })
      writeFileSync(join(dir, 'output', `${mutation.id}.log`), outcome.full)
    }
    restoreFile(state, mutation.file)
    active = undefined
    rmSync(currentPath)
    const left = differences(state)
    if (left.length > 0) {
      releaseRunLock()
      fail(EXIT.dirty, `after ${mutation.id}, protected files differ from the state at "init": ${left.join(', ')}. The run stops.`)
    }
    if (outcome.result === 'LOCK') {
      releaseRunLock()
      fail(EXIT.lock, `the wait for the shared lock ended at ${mutation.id}. Report this with the output of "lslocks".`)
    }
    record(outcome.result, outcome.output === undefined ? {} : { output: outcome.output })
    ran += 1
  }

  releaseRunLock()
  const seconds = Math.round((Date.now() - started) / 1000)
  console.log(`mutants: ${ran} mutation(s) in ${seconds} s. Tree state ${treeState(protectedHashes(state))}, equal to the state at "init".`)
  if (next !== undefined) {
    console.log(`mutants: the time budget ended. Continue with: --from ${next}`)
  }
}

const verify = () => {
  const state = readState()
  recover(state)
  let dirty = differences(state)
  if (dirty.length > 0 && options.restore === true) {
    for (const file of dirty.filter((name) => state.files.includes(name))) {
      restoreFile(state, file)
      console.log(`mutants: restored ${file}`)
    }
    dirty = differences(state)
  }
  if (dirty.length > 0) {
    fail(EXIT.dirty, `protected files differ from the state at "init": ${dirty.join(', ')}`)
  }
  console.log(`mutants: ${Object.keys(state.hashes).length} protected file(s) are equal to the state at "init". Tree state ${state.treeState}.`)
}

const report = () => {
  const state = readState()
  const latest = new Map()
  for (const result of readResults()) {
    latest.set(result.id, result)
  }
  const perFile = new Map()
  for (const result of latest.values()) {
    const row = perFile.get(result.file) ?? { KILLED: 0, SURVIVED: 0, TIMEOUT: 0, 'NOT APPLIED': 0, 'NOT VALID': 0 }
    row[result.result] += 1
    perFile.set(result.file, row)
  }
  for (const file of state.files) {
    const row = perFile.get(file) ?? { KILLED: 0, SURVIVED: 0, TIMEOUT: 0, 'NOT APPLIED': 0, 'NOT VALID': 0 }
    const tried = row.KILLED + row.SURVIVED + row.TIMEOUT
    const rate = tried === 0 ? 'n/a' : `${Math.round((row.KILLED / tried) * 1000) / 10}%`
    console.log(
      `${file}: tried ${tried}, killed ${row.KILLED}, survived ${row.SURVIVED}, timeout ${row.TIMEOUT}, ` +
        `not applied ${row['NOT APPLIED']}, not valid ${row['NOT VALID']}, killed rate ${rate}`,
    )
  }
  for (const result of latest.values()) {
    if (result.result !== 'KILLED') {
      console.log(`${result.id}\t${result.result}\t${result.file}\t${result.note ?? ''}${result.reason ? `\t${result.reason}` : ''}`)
    }
  }
}

const commands = { init, run, verify, report }
if (!Object.hasOwn(commands, command ?? '')) {
  fail(EXIT.usage, 'usage: mutants.mjs <init|run|verify|report> [options]')
}
commands[command]()
