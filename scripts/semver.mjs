// Semver parsing and precedence for the version-tracking scripts.
const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-([\da-z.-]+))?$/i

export function parse(version) {
  const match = typeof version === 'string' ? VERSION.exec(version) : null
  if (!match) return undefined
  return { core: match.slice(1, 4).map(Number), pre: match[4]?.split('.') ?? [] }
}

// Semver precedence: a release outranks its prereleases; numeric identifiers
// compare as numbers and rank below alphanumeric ones.
export function compare(a, b) {
  for (let i = 0; i < 3; i += 1) if (a.core[i] !== b.core[i]) return a.core[i] - b.core[i]
  if (!a.pre.length || !b.pre.length) return b.pre.length - a.pre.length
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i += 1) {
    const [x, y] = [a.pre[i], b.pre[i]]
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1
    if (x === y) continue
    const [nx, ny] = [/^\d+$/.test(x), /^\d+$/.test(y)]
    if (nx && ny) return Number(x) - Number(y)
    if (nx !== ny) return nx ? -1 : 1
    return x < y ? -1 : 1
  }
  return 0
}
