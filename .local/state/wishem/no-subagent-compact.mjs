// PreCompact hook: exit 2 blocks the auto-compact of a subagent.
import { readFileSync } from 'node:fs'

const input = JSON.parse(readFileSync(0, 'utf8'))
process.exit(input.agent_id === undefined ? 0 : 2)
