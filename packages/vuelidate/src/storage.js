import { isRef, ref } from 'vue-demi'
import { isFunction, unwrap } from './utils'

/**
 * Version of the cache entry format. Entries written by the original
 * implementation only stored `{ rules, result }` and are treated as legacy.
 */
export const RESULTS_CACHE_FORMAT_VERSION = 2

/**
 * Stable identity ids for validator functions, so the fingerprint can tell
 * two different validator implementations apart even when they share the
 * same rule key and `$params`.
 */
const validatorIdentities = new WeakMap()
let validatorIdentitySequence = 0

function getValidatorIdentity (validator) {
  if (!isFunction(validator)) return `non-function:${typeof validator}`
  let identity = validatorIdentities.get(validator)
  if (!identity) {
    validatorIdentitySequence += 1
    identity = `validator-${validatorIdentitySequence}`
    validatorIdentities.set(validator, identity)
  }
  return identity
}

/**
 * Builds a deterministic, circular-safe fingerprint of any value attached to
 * a rule (refs are unwrapped, functions are identified by reference).
 * @param {*} value
 * @param {WeakSet<object>} [seen]
 * @return {string}
 */
function fingerprintValue (value, seen = new WeakSet()) {
  const resolved = unwrap(value)

  if (resolved === null) return 'null'
  if (resolved === undefined) return 'undefined'

  const type = typeof resolved
  if (type === 'string' || type === 'number' || type === 'boolean' || type === 'bigint') {
    return `${type}:${String(resolved)}`
  }
  if (type === 'function') return `function:${getValidatorIdentity(resolved)}`
  if (type === 'symbol') return `symbol:${resolved.toString()}`

  if (Array.isArray(resolved)) {
    if (seen.has(resolved)) return 'circular'
    seen.add(resolved)
    const fingerprint = `array[${resolved.map(item => fingerprintValue(item, seen)).join(',')}]`
    seen.delete(resolved)
    return fingerprint
  }

  if (type === 'object') {
    if (seen.has(resolved)) return 'circular'
    seen.add(resolved)
    const keys = Object.keys(resolved).sort()
    const fingerprint = `object{${keys
      .map(key => `${key}=${fingerprintValue(resolved[key], seen)}`)
      .join(',')}}`
    seen.delete(resolved)
    return fingerprint
  }

  return type
}

/**
 * Fingerprints the normalized rules of one validation fragment.
 * The validator function identity is part of the fingerprint, so swapping a
 * validator for another one (even with the same key and params) invalidates
 * the cached result.
 * @param {Object<NormalizedValidator>} rules
 * @return {string}
 */
export function fingerprintRules (rules) {
  if (!rules || typeof rules !== 'object') return `rules:${fingerprintValue(rules)}`

  return Object.keys(rules)
    .sort()
    .map(ruleKey => {
      const rule = rules[ruleKey]
      if (!rule || typeof rule !== 'object') {
        return `${ruleKey}:raw:${fingerprintValue(rule)}`
      }

      const validatorIdentity = isFunction(rule.$validator)
        ? getValidatorIdentity(rule.$validator)
        : `invalid-validator:${fingerprintValue(rule.$validator)}`
      const asyncFlag = rule.$async ? 'async' : 'sync'
      const paramsFingerprint = rule.$params
        ? fingerprintValue(rule.$params)
        : 'no-params'
      const watchTargetsFingerprint = Array.isArray(rule.$watchTargets)
        ? rule.$watchTargets.map(target => fingerprintValue(target)).join('&')
        : 'no-watch-targets'

      return [ruleKey, validatorIdentity, asyncFlag, paramsFingerprint, watchTargetsFingerprint]
        .join('::')
    })
    .join('||')
}

function createPartialResult (result) {
  const storedDirty = result && result.$dirty
  const $dirty = isRef(storedDirty)
    ? storedDirty
    : ref(Boolean(storedDirty && typeof storedDirty === 'object' ? storedDirty.value : storedDirty))
  const $unwatch = result && isFunction(result.$unwatch) ? result.$unwatch : () => ({})

  return { $dirty, $partial: true, $unwatch }
}

export default class ResultsStorage {
  constructor () {
    this.storage = new Map()
  }

  /**
   * Stores a validation result and its rules by its path.
   * Entries are tagged with the cache format version and a fingerprint of
   * the rules, so reuse can verify that the validators are actually the same.
   * @param {String} path
   * @param {Object<NormalizedValidator>} rules
   * @param {ValidationResult} result
   */
  set (path, rules, result) {
    this.storage.set(path, {
      formatVersion: RESULTS_CACHE_FORMAT_VERSION,
      fingerprint: fingerprintRules(rules),
      rules,
      result
    })
  }

  /**
   * Returns the matched result when the entry format and validator
   * fingerprint match the current rules.
   *
   * Legacy entries (without a format version/fingerprint), corrupted entries
   * and fingerprint mismatches only contribute the touched (`$dirty`) state:
   * the caller keeps that and rebuilds every validator result.
   * @param {String} path
   * @param {Object<NormalizedValidator>} rules
   * @return {{$partial: boolean, $dirty: Ref<Boolean>, $unwatch: function}|ValidationResult|undefined}
   */
  get (path, rules) {
    const entry = this.storage.get(path)
    if (entry == null || typeof entry !== 'object') return undefined

    const { result } = entry
    // Accept the canonical field names as well as the shorter aliases used by
    // entries written by other cache revisions.
    const formatVersion = entry.formatVersion ?? entry.version
    const entryFingerprint = typeof entry.fingerprint === 'string'
      ? entry.fingerprint
      : entry.validatorFingerprint
    const hasCurrentFormat = formatVersion === RESULTS_CACHE_FORMAT_VERSION &&
      typeof entryFingerprint === 'string'
    const fingerprintMatches = hasCurrentFormat && entryFingerprint === fingerprintRules(rules)

    if (fingerprintMatches && result) return result

    return createPartialResult(result)
  }

  /**
   * Stops every cached validation fragment. Called when the owning component
   * unmounts, so in-flight async validators are marked stale and their late
   * responses can no longer write back into detached state.
   */
  dispose () {
    this.storage.forEach(entry => {
      const unwatch = entry && entry.result && entry.result.$unwatch
      if (isFunction(unwatch)) {
        try {
          unwatch()
        } catch (_) {
          // teardown must never break component unmount
        }
      }
    })
    this.storage.clear()
  }
}
