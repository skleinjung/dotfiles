#!/usr/bin/env node
// SessionStart hook: after a compact or resume in /workspace/opus, give the Wishem lead agent its resume context.
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

let input = {}
try {
  input = JSON.parse(readFileSync(0, 'utf8') || '{}')
} catch {}
const cwd = input.cwd ?? process.cwd()
const sheet = join(homedir(), '.local/state/wishem/lead.md')
if (!cwd.startsWith('/workspace/opus') || !existsSync(sheet)) process.exit(0)

const memory = join(homedir(), '.claude/projects/-workspace-opus/memory/wishem-autonomous-architecture-run.md')
const checklist = existsSync(memory)
  ? (readFileSync(memory, 'utf8').split('## EVENT CHECKLIST')[1] ?? '').split('\n## ')[0]
  : ''

// The main checkout is not current; take the flow file and state.mjs from origin/main.
const dir = join(homedir(), '.local/state/wishem/main')
let note = ''
try {
  mkdirSync(dir, { recursive: true })
  const git = (...a) => execFileSync('git', ['-C', '/workspace/opus', ...a], { encoding: 'utf8', timeout: 6000 })
  try { git('fetch', '-q', 'origin', 'main') } catch { note = ' (fetch failed: the copy is of the last fetched origin/main)' }
  writeFileSync(join(dir, 'autonomous-flow.md'), git('show', 'origin/main:nodejs/wishem/docs/autonomous-flow.md'))
  mkdirSync(join(dir, 'flow'), { recursive: true })
  for (const path of git('ls-tree', '--name-only', 'origin/main', 'nodejs/wishem/docs/flow/').split('\n').filter(Boolean)) {
    writeFileSync(join(dir, 'flow', path.split('/').at(-1)), git('show', `origin/main:${path}`))
  }
  writeFileSync(join(dir, 'state.mjs'), git('show', 'origin/main:nodejs/wishem/docs/flow-scripts/state.mjs'))
} catch { note = ' (copy from origin/main failed: use git show origin/main:<path>)' }

// Record the compacts in compacts.csv, detached, so that a failure or a slow run does not touch the hook.
try {
  for (const name of ['compact-log.mjs', 'token-weights.mjs']) {
    writeFileSync(join(dir, name), execFileSync('git', ['-C', '/workspace/opus', 'show', `origin/main:nodejs/wishem/docs/flow-scripts/${name}`], { encoding: 'utf8', timeout: 6000 }))
  }
  spawn(process.execPath, [join(dir, 'compact-log.mjs'), 'record'], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref()
} catch {}

const text = `WISHEM LEAD AGENT RESUME (from the SessionStart hook; it applies when this session is the Wishem lead agent).
Before any other step:
1. Read ${dir}/autonomous-flow.md in full (copy of origin/main${note}; the main checkout is NOT current) ("How a session continues the work").
2. Run: node ${dir}/state.mjs
3. Read the ledger (.superpowers/sdd/tasks/progress.md and openspec/changes/<change>/ledger.md) of each change in work.
4. Trust the lead sheet below over the summary where they differ. Rewrite the sheet at each dispatch, agent return, merge, and owner rule.
Do not start an agent that the sheet lists as running; wait for its notification.

--- ${sheet} ---
${readFileSync(sheet, 'utf8')}
--- EVENT CHECKLIST ---${checklist}`

process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } }))
