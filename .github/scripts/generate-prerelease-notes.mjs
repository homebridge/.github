// Generates the release notes for a beta or alpha GitHub pre-release:
// - the commits since the previous pre-release of the same base version, or else the previous
//   stable release
// - the CHANGELOG.md section for the base version, if its heading is `## vX.Y.Z (pending)` and
//   no released version is listed above it
// - an `npm install <package.json name>@<type>` line, and an optional link to a testing guide
//
// Usage:
//   node generate-prerelease-notes.mjs --version 1.2.3-beta.0 --type beta --output notes.md \
//     [--testing-url https://github.com/homebridge/<repo>/wiki/How-To-Test-Upcoming-Changes]
//
// Run it from the package's root, in a checkout with full git history and tags
// (actions/checkout with fetch-depth: 0). GITHUB_REPOSITORY (owner/name) must be set; GitHub
// Actions sets it. Only Node built-ins are used, so it needs no npm install.
//
// Used by .github/workflows/npm-release.yml. A package with its own release workflow uses it
// the same way, in the job that creates the GitHub pre-release:
//
//   - uses: actions/checkout@v7
//     with:
//       fetch-depth: 0
//   - name: Generate pre-release notes
//     env:
//       VERSION: ${{ needs.publish.outputs.npm_version }}
//       RELEASE_TYPE: ${{ needs.determine.outputs.release_type }}
//     run: |
//       wget -q https://raw.githubusercontent.com/homebridge/.github/latest/.github/scripts/generate-prerelease-notes.mjs -O .github/generate-prerelease-notes.mjs
//       node .github/generate-prerelease-notes.mjs --version "$VERSION" --type "$RELEASE_TYPE" --output "$RUNNER_TEMP/prerelease-notes.md"
//   - uses: viperproject/create-nightly-release@v2
//     with:
//       body_path: ${{ runner.temp }}/prerelease-notes.md
//       ...

import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import process from 'node:process'

function argument(name, { optional = false } = {}) {
  const index = process.argv.indexOf(`--${name}`)
  if (index === -1 || !process.argv[index + 1]) {
    if (optional) {
      return undefined
    }
    throw new Error(`Missing required --${name} argument`)
  }
  return process.argv[index + 1]
}

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8' }).trim()
}

function tags(pattern) {
  const output = git('tag', '--merged', 'HEAD', '--list', pattern, '--sort=-version:refname')
  return output
    ? output.split('\n')
    : []
}

function warn(message) {
  console.log(`::warning::${message}`)
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `> [!WARNING]\n> ${message}\n\n`)
  }
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const version = argument('version')
const releaseType = argument('type')
const outputPath = argument('output')
const testingUrl = argument('testing-url', { optional: true })
const repository = process.env.GITHUB_REPOSITORY
const serverUrl = process.env.GITHUB_SERVER_URL || 'https://github.com'

if (!repository) {
  throw new Error('GITHUB_REPOSITORY must be set to owner/name')
}

const prereleaseMarker = `-${releaseType}.`
const markerIndex = version.lastIndexOf(prereleaseMarker)

if (markerIndex === -1) {
  throw new Error(`Version ${version} is not a ${releaseType} prerelease`)
}

const baseVersion = version.slice(0, markerIndex)
const currentTag = `v${version}`
const expectedHeading = new RegExp(`^## v${escapeRegExp(baseVersion)} \\((?:pending|pending release)\\)\\s*$`, 'i')
const changelogLines = existsSync('CHANGELOG.md')
  ? readFileSync('CHANGELOG.md', 'utf8').split('\n')
  : []
// Any version heading, including release-please style `### [1.2.3](...)`
const versionHeading = /^#{2,3} \[?v?\d+\.\d+\.\d+/
const sectionStart = changelogLines.findIndex(line => expectedHeading.test(line))
const earlierVersion = sectionStart === -1
  ? undefined
  : changelogLines.slice(0, sectionStart).find(line => versionHeading.test(line))
let cumulativeNotes = ''

if (sectionStart !== -1 && !earlierVersion) {
  const nextSectionOffset = changelogLines.slice(sectionStart + 1).findIndex(line => line.startsWith('## ') || versionHeading.test(line))
  const sectionEnd = nextSectionOffset === -1
    ? changelogLines.length
    : sectionStart + 1 + nextSectionOffset
  cumulativeNotes = changelogLines.slice(sectionStart + 1, sectionEnd).join('\n')
    .replace(/^### .*\n(?:[ \t]*\n)*(?=### |$(?![\s\S]))/gm, '')
    .trim()
}

if (!cumulativeNotes) {
  warn(`No usable v${baseVersion} pending changelog section found, so these notes only list commits.`)
}

const previousPrerelease = tags(`v${baseVersion}-${releaseType}.*`).find(tag => tag !== currentTag)
const newestPrerelease = git('tag', '--list', `v${baseVersion}-${releaseType}.*`, '--sort=-version:refname')
  .split('\n')
  .find(tag => tag && tag !== currentTag)
const branchRewritten = newestPrerelease && newestPrerelease !== previousPrerelease
const previousStable = tags('v[0-9]*.[0-9]*.[0-9]*').find(tag => !tag.includes('-'))
const comparisonTag = previousPrerelease || previousStable
const range = comparisonTag
  ? `${comparisonTag}..HEAD`
  : 'HEAD'
const rawCommits = git('log', range, '--format=%h%x09%s')
const commitNotes = rawCommits
  ? rawCommits.split('\n').map((line) => {
      const [hash, ...subjectParts] = line.split('\t')
      return `- ${subjectParts.join('\t')} ([\`${hash}\`](${serverUrl}/${repository}/commit/${hash}))`
    }).join('\n')
  : '- No additional commits since the previous test release.'
const releaseLabel = releaseType === 'beta'
  ? 'beta'
  : 'alpha'
const comparisonHeading = comparisonTag
  ? `Changes since ${comparisonTag}`
  : 'Changes in this test release'
const comparisonLink = comparisonTag
  ? `\n\n[View the full comparison](${serverUrl}/${repository}/compare/${comparisonTag}...${currentTag})`
  : ''
const rewrittenNote = branchRewritten
  ? `> [!NOTE]\n> The branch was rewritten after ${newestPrerelease}, so this list covers everything since ${comparisonTag || 'the start of the repository'}, not only what is new.\n\n`
  : ''
const cumulativeSection = cumulativeNotes
  ? `\n\n## Everything included in the v${baseVersion} ${releaseLabel}\n\n${cumulativeNotes}`
  : ''
const packageName = existsSync('package.json')
  ? JSON.parse(readFileSync('package.json', 'utf8')).name
  : undefined

if (!packageName) {
  warn('No package name found in package.json, so the notes have no npm install line.')
}

const testingLines = [
  packageName && `\`\`\`bash\nnpm install ${packageName}@${releaseLabel}\n\`\`\``,
  testingUrl && `[How To Test Upcoming Changes](${testingUrl})`,
].filter(Boolean)
const testingSection = testingLines.length
  ? `\n\n## Testing\n\n${testingLines.join('\n\n')}`
  : ''

const notes = `
> [!WARNING]
> This ${releaseLabel} test release is not recommended for production systems.

## ${comparisonHeading}

${rewrittenNote}${commitNotes}${comparisonLink}${cumulativeSection}${testingSection}
`

writeFileSync(outputPath, notes)
console.log(`Generated ${outputPath} using ${comparisonTag || 'the complete history'}${cumulativeNotes
  ? ` and the v${baseVersion} pending changelog section`
  : ''}.`)
