import { execFileSync } from 'node:child_process'
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
// 不传 --exclude-standard，才能同时找到已忽略的规格与指针。历史归档由 Git 保存。
const files = execFileSync(
    'git',
    ['ls-files', '--others', '-z', '--', 'specs/', '.specify/feature.json', '.specify/agent-context.local.md'],
    {
        cwd: root,
        encoding: 'utf8',
    }
)
    .split('\0')
    .filter(Boolean)

if (!files.some(file => file.startsWith('specs/'))) {
    throw new Error('未找到可备份的本地规格。请确认当前工作区已有未跟踪的 specs 文件。')
}

const backups = join(homedir(), 'AI-Mind-Backups')
mkdirSync(backups, { recursive: true, mode: 0o700 })
const destination = mkdtempSync(join(backups, `specs-${new Date().toISOString().replaceAll(':', '-')}-`))
for (const file of files) {
    const source = join(root, file)
    if (!lstatSync(source).isFile()) throw new Error(`仅备份普通文件，请检查 ${file}`)
    const target = join(destination, file)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(source, target)
}
process.stdout.write(`已备份 ${files.length} 个本地文件到 ${destination}\n`)
