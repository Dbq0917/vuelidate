import { ref, reactive, nextTick, h } from 'vue-demi'
import { mount, flushPromises } from '../test-utils'
import useVuelidate from '../../../src'
import ResultsStorage, {
  RESULTS_CACHE_FORMAT_VERSION,
  fingerprintRules
} from '../../../src/storage'
import { setValidations } from '../../../src/core'
import withAsync from '@vuelidate/validators/src/utils/withAsync'

function createDeferred () {
  let resolvePromise
  let rejectPromise
  const promise = new Promise((resolve, reject) => {
    resolvePromise = resolve
    rejectPromise = reject
  })
  return { promise, resolve: resolvePromise, reject: rejectPromise }
}

function mountForm (rules, state, config) {
  const component = {
    name: 'CacheLifecycleForm',
    setup () {
      const v = useVuelidate(rules, state, config)
      return { v }
    },
    render () {
      return h('div')
    }
  }
  return mount(component)
}

function unmountWrapper (wrapper) {
  // @vue/test-utils v2 (Vue 3) uses `unmount`, v1 (Vue 2) uses `destroy`.
  return typeof wrapper.unmount === 'function' ? wrapper.unmount() : wrapper.destroy()
}

const strictEmail = (value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)

describe('results cache lifecycle', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  describe('storage entries carry version and validator fingerprint', () => {
    it('tags new entries with a format version and a fingerprint, and reuses exact matches', () => {
      const cache = new ResultsStorage()
      const validator = () => true
      const rules = { emailCheck: { $validator: validator } }
      const result = { $dirty: ref(false), $unwatch: jest.fn() }

      cache.set('email', rules, result)

      const entry = cache.storage.get('email')
      expect(entry.formatVersion).toBeGreaterThanOrEqual(2)
      expect(typeof entry.fingerprint).toBe('string')
      expect(entry.fingerprint).not.toBe('')
      expect(cache.get('email', rules)).toBe(result)
    })

    it('detects a swapped validator with the same path and rule key and salvages only $dirty', () => {
      const cache = new ResultsStorage()
      const oldValidator = () => true
      const newValidator = (value) => strictEmail(value)
      const oldRules = { emailCheck: { $validator: oldValidator } }
      const newRules = { emailCheck: { $validator: newValidator } }
      const dirty = ref(true)
      const oldUnwatch = jest.fn()
      const oldResult = { $dirty: dirty, $unwatch: oldUnwatch }

      cache.set('email', oldRules, oldResult)

      const partial = cache.get('email', newRules)
      expect(partial.$partial).toBe(true)
      expect(partial.$dirty.value).toBe(true)

      partial.$unwatch()
      expect(oldUnwatch).toHaveBeenCalledTimes(1)

      const rebuiltResult = { $dirty: ref(true), $unwatch: jest.fn() }
      cache.set('email', newRules, rebuiltResult)
      expect(cache.get('email', newRules)).toBe(rebuiltResult)
      expect(cache.get('email', oldRules).$partial).toBe(true)
    })

    it('fingerprints params and async mode as well as validator identity', () => {
      const cache = new ResultsStorage()
      const validator = () => true
      const syncRules = { emailCheck: { $validator: validator } }
      const asyncRules = { emailCheck: { $validator: validator, $async: true } }
      const withParamsRules = {
        emailCheck: { $validator: validator, $params: { min: ref(3) } }
      }

      cache.set('email', syncRules, { $dirty: ref(false) })
      expect(cache.get('email', syncRules)).not.toHaveProperty('$partial')
      expect(cache.get('email', asyncRules).$partial).toBe(true)
      expect(cache.get('email', withParamsRules).$partial).toBe(true)

      cache.set('email', withParamsRules, { $dirty: ref(false) })
      const changedParams = {
        emailCheck: { $validator: validator, $params: { min: ref(4) } }
      }
      expect(cache.get('email', changedParams).$partial).toBe(true)
    })

    it('accepts versioned entries written with the version/validatorFingerprint aliases', () => {
      const cache = new ResultsStorage()
      const validator = () => true
      const rules = { emailCheck: { $validator: validator } }
      const result = { $dirty: ref(false), $unwatch: jest.fn() }
      cache.storage.set('email', {
        version: RESULTS_CACHE_FORMAT_VERSION,
        validatorFingerprint: fingerprintRules(rules),
        rules,
        result
      })

      expect(cache.get('email', rules)).toBe(result)
    })
  })

  describe('legacy entries (format version 1)', () => {
    it('reads the old { rules, result } shape without throwing and keeps touched state', () => {
      const cache = new ResultsStorage()
      const legacyDirty = ref(true)
      const legacyUnwatch = jest.fn()
      cache.storage.set('email', {
        rules: { emailCheck: { $validator: () => true } },
        result: { $dirty: legacyDirty, $unwatch: legacyUnwatch }
      })

      const currentRules = { emailCheck: { $validator: strictEmail } }
      let partial
      expect(() => {
        partial = cache.get('email', currentRules)
      }).not.toThrow()

      expect(partial.$partial).toBe(true)
      expect(partial.$dirty.value).toBe(true)
      partial.$unwatch()
      expect(legacyUnwatch).toHaveBeenCalledTimes(1)

      const pristineCache = new ResultsStorage()
      pristineCache.storage.set('session', {
        rules: { sessionCheck: { $validator: () => true } },
        result: { $dirty: ref(false), $unwatch: jest.fn() }
      })
      const pristinePartial = pristineCache.get('session', {
        sessionCheck: { $validator: () => false }
      })
      expect(pristinePartial.$partial).toBe(true)
      expect(pristinePartial.$dirty.value).toBe(false)
    })

    it('flows a legacy entry through setValidations: dirty survives and the new validator runs', async () => {
      const cache = new ResultsStorage()
      const email = ref('not-an-email')
      const permissive = () => true

      const build = (validator) => setValidations({
        validations: { email: { emailCheck: { $validator: validator } } },
        state: { email },
        resultsCache: cache,
        globalConfig: {},
        instance: {}
      })

      const first = build(permissive)
      first.email.$touch()
      await nextTick()
      expect(first.email.$dirty).toBe(true)
      expect(first.email.emailCheck.$invalid).toBe(false)

      // Simulate an entry written by the previous cache format.
      const entry = cache.storage.get('email')
      cache.storage.set('email', { rules: entry.rules, result: entry.result })

      const rebuilt = build(strictEmail)
      await nextTick()

      expect(rebuilt.email.$dirty).toBe(true)
      expect(rebuilt.email.emailCheck.$invalid).toBe(true)
      expect(rebuilt.email.$error).toBe(true)

      email.value = 'user@example.com'
      await nextTick()
      expect(rebuilt.email.emailCheck.$invalid).toBe(false)
    })
  })

  describe('corrupt cache data', () => {
    it('never throws on malformed entries and stays usable afterwards', () => {
      const cache = new ResultsStorage()
      const goodRules = { emailCheck: { $validator: () => true } }
      const circularParams = {}
      circularParams.self = circularParams

      cache.storage.set('null-entry', null)
      cache.storage.set('undefined-entry', undefined)
      cache.storage.set('string-entry', 'garbage')
      cache.storage.set('empty-entry', {})
      cache.storage.set('missing-result', { formatVersion: 2, fingerprint: 'fp', rules: goodRules })
      cache.storage.set('unknown-version', {
        formatVersion: 99,
        fingerprint: 'fp',
        rules: goodRules,
        result: { $dirty: ref(false) }
      })
      cache.storage.set('bad-fingerprint-type', {
        formatVersion: 2,
        fingerprint: 12345,
        rules: goodRules,
        result: { $dirty: ref(true) }
      })
      cache.storage.set('bad-dirty-shape', {
        formatVersion: 2,
        fingerprint: 'different',
        rules: goodRules,
        result: { $dirty: 'touched' }
      })
      cache.storage.set('circular-params', {
        formatVersion: 2,
        fingerprint: 'x',
        rules: { emailCheck: { $validator: () => true, $params: circularParams } },
        result: { $dirty: ref(false) }
      })

      expect(() => {
        cache.storage.forEach((_entry, path) => cache.get(path, goodRules))
      }).not.toThrow()
      expect(() => cache.set(
        'circular-rules',
        { emailCheck: { $validator: () => true, $params: circularParams } },
        { $dirty: ref(false) }
      )).not.toThrow()
      expect(() => cache.dispose()).not.toThrow()

      const freshResult = { $dirty: ref(false), $unwatch: jest.fn() }
      cache.set('email', goodRules, freshResult)
      expect(cache.get('email', goodRules)).toBe(freshResult)
    })

    it('tolerates a corrupt entry when used through setValidations', async () => {
      const cache = new ResultsStorage()
      cache.storage.set('email', null)
      const email = ref('bad')

      const results = setValidations({
        validations: { email: { emailCheck: { $validator: strictEmail } } },
        state: { email },
        resultsCache: cache,
        globalConfig: {},
        instance: {}
      })
      await nextTick()

      results.email.$touch()
      await nextTick()
      expect(results.email.emailCheck.$invalid).toBe(true)
      expect(results.email.$error).toBe(true)
    })
  })

  describe('validator swap in a live form', () => {
    it('does not reuse the previous validator pass when the rule is swapped', async () => {
      const email = ref('not-an-email')
      const permissive = jest.fn(() => true)
      const strict = jest.fn(strictEmail)
      const rules = ref({ email: { emailCheck: { $validator: permissive } } })

      const wrapper = mountForm(rules, { email })
      await nextTick()

      wrapper.vm.v.email.$touch()
      await nextTick()
      expect(permissive).toHaveBeenCalled()
      expect(wrapper.vm.v.email.$invalid).toBe(false)
      expect(wrapper.vm.v.email.$error).toBe(false)

      // Return to the email step with a different validator on the same field/key.
      rules.value = { email: { emailCheck: { $validator: strict } } }
      await nextTick()

      expect(wrapper.vm.v.email.$dirty).toBe(true)
      expect(strict).toHaveBeenCalled()
      expect(wrapper.vm.v.email.$invalid).toBe(true)
      expect(wrapper.vm.v.email.$error).toBe(true)
      expect(wrapper.vm.v.$errors.map((error) => error.$validator)).toContain('emailCheck')

      email.value = 'user@example.com'
      await nextTick()
      expect(wrapper.vm.v.email.$invalid).toBe(false)
      expect(wrapper.vm.v.email.$error).toBe(false)

      unmountWrapper(wrapper)
    })

    it('detects an in-place validator replacement on a reactive rules object', async () => {
      const email = ref('not-an-email')
      const rules = reactive({ email: { emailCheck: { $validator: () => true } } })
      const wrapper = mountForm(rules, { email })
      await nextTick()

      wrapper.vm.v.email.$touch()
      await nextTick()
      expect(wrapper.vm.v.email.$invalid).toBe(false)

      rules.email.emailCheck.$validator = strictEmail
      await nextTick()

      expect(wrapper.vm.v.email.$dirty).toBe(true)
      expect(wrapper.vm.v.email.emailCheck.$invalid).toBe(true)

      unmountWrapper(wrapper)
    })

    it('rebuilds async results when the async validator is swapped', async () => {
      const email = ref('user@example.com')
      const oldRequest = createDeferred()
      const newRequest = createDeferred()
      const oldAsync = withAsync(jest.fn(() => oldRequest.promise))
      const newAsync = withAsync(jest.fn(() => newRequest.promise))
      const rules = ref({ email: { emailCheck: oldAsync } })

      const wrapper = mountForm(rules, { email })
      await nextTick()
      expect(wrapper.vm.v.email.emailCheck.$pending).toBe(true)

      // Swap the validator while the old request is still in flight.
      rules.value = { email: { emailCheck: newAsync } }
      await nextTick()
      expect(wrapper.vm.v.email.emailCheck.$pending).toBe(true)
      expect(wrapper.vm.v.email.emailCheck.$invalid).toBe(false)

      // The old validator's late response (an invalid result) must be discarded.
      oldRequest.resolve(false)
      await flushPromises()
      expect(wrapper.vm.v.email.emailCheck.$pending).toBe(true)
      expect(wrapper.vm.v.email.emailCheck.$invalid).toBe(false)

      // The new validator's own response drives the current field.
      newRequest.resolve(false)
      await flushPromises()
      expect(wrapper.vm.v.email.emailCheck.$invalid).toBe(true)
      expect(wrapper.vm.v.email.emailCheck.$pending).toBe(false)

      unmountWrapper(wrapper)
    })

    it('keeps the new validator result after a swap when the old request resolves valid late', async () => {
      const email = ref('not-an-email')
      const oldRequest = createDeferred()
      const newRequest = createDeferred()
      const oldAsync = withAsync(jest.fn(() => oldRequest.promise))
      const newAsync = withAsync(jest.fn(() => newRequest.promise))
      const rules = ref({ email: { emailCheck: oldAsync } })

      const wrapper = mountForm(rules, { email })
      await nextTick()

      rules.value = { email: { emailCheck: newAsync } }
      await nextTick()

      oldRequest.resolve(true)
      await flushPromises()
      expect(wrapper.vm.v.email.emailCheck.$invalid).toBe(false)

      newRequest.resolve(true)
      await flushPromises()
      expect(wrapper.vm.v.email.emailCheck.$invalid).toBe(false)

      unmountWrapper(wrapper)
    })
  })

  describe('late async responses', () => {
    it('ignores a response that arrives after the component unmounted', async () => {
      const email = ref('user@example.com')
      const request = createDeferred()
      const validator = jest.fn(() => request.promise)
      const rules = { email: { emailCheck: withAsync(validator) } }

      const wrapper = mountForm(rules, { email })
      await nextTick()

      const checkResult = wrapper.vm.v.email.emailCheck
      expect(validator).toHaveBeenCalledTimes(1)
      expect(checkResult.$pending).toBe(true)
      expect(checkResult.$invalid).toBe(false)

      unmountWrapper(wrapper)

      // The previous page's request comes back after the step is gone.
      expect(() => request.resolve(false)).not.toThrow()
      await flushPromises()

      // The detached validation result must not be rewritten by the late packet.
      expect(checkResult.$invalid).toBe(false)
      expect(checkResult.$response).toBeNull()
    })

    it('does not let a superseded in-flight run overwrite the latest result', async () => {
      const number = ref(1)
      const requests = []
      const validator = jest.fn(() => {
        const request = createDeferred()
        requests.push(request)
        return request.promise
      })
      const rules = { number: { asyncCheck: withAsync(validator) } }

      const wrapper = mountForm(rules, { number })
      await nextTick()
      expect(requests).toHaveLength(1)

      number.value = 2
      await nextTick()
      expect(requests).toHaveLength(2)

      // The older request resolves with an invalid result after the newer one passed.
      requests[1].resolve(true)
      await flushPromises()
      expect(wrapper.vm.v.number.asyncCheck.$invalid).toBe(false)

      requests[0].resolve(false)
      await flushPromises()
      expect(wrapper.vm.v.number.asyncCheck.$invalid).toBe(false)
      expect(wrapper.vm.v.number.asyncCheck.$pending).toBe(false)

      unmountWrapper(wrapper)
    })

    it('keeps the active step correct when an unmounted previous step replies late', async () => {
      const emailRequests = []
      const sessionRequests = []
      const captured = {}
      const createEmailRequest = () => {
        const request = createDeferred()
        emailRequests.push(request)
        return request.promise
      }
      const createSessionRequest = () => {
        const request = createDeferred()
        sessionRequests.push(request)
        return request.promise
      }

      const emailStep = {
        name: 'EmailStep',
        setup () {
          const email = ref('user@example.com')
          const v = useVuelidate(
            { email: { emailCheck: withAsync(jest.fn(createEmailRequest)) } },
            { email }
          )
          captured.emailStep = v
          return { v }
        },
        render () {
          return h('div')
        }
      }

      const sessionStep = {
        name: 'SessionStep',
        setup () {
          const session = ref('session-1')
          const v = useVuelidate(
            { session: { sessionCheck: withAsync(jest.fn(createSessionRequest)) } },
            { session }
          )
          captured.sessionStep = v
          return { v }
        },
        render () {
          return h('div')
        }
      }

      const step = ref(1)
      const wizard = {
        name: 'RegistrationWizard',
        setup () {
          return { step }
        },
        render () {
          return this.step === 1
            ? h(emailStep, { key: 'email-1' })
            : h(sessionStep, { key: 'session-1' })
        }
      }

      const wrapper = mount(wizard)
      await nextTick()

      const firstEmailCheck = captured.emailStep.value.email.emailCheck
      expect(emailRequests).toHaveLength(1)
      expect(firstEmailCheck.$pending).toBe(true)

      // Move to step 2: the email step component is unmounted.
      step.value = 2
      await nextTick()
      expect(sessionRequests).toHaveLength(1)
      const sessionCheck = captured.sessionStep.value.session.sessionCheck
      expect(sessionCheck.$pending).toBe(true)

      // The old email page's request comes back with an invalid result.
      emailRequests[0].resolve(false)
      await flushPromises()

      // The unmounted email result is not touched by the late packet...
      expect(firstEmailCheck.$invalid).toBe(false)
      expect(firstEmailCheck.$response).toBeNull()
      // ...and the active session step stays pending/clean.
      expect(sessionCheck.$invalid).toBe(false)

      // The current session request resolves and drives the active page.
      sessionRequests[0].resolve(false)
      await flushPromises()
      expect(sessionCheck.$invalid).toBe(true)
      expect(sessionCheck.$pending).toBe(false)

      // Going back to email mounts a fresh step with a fresh request.
      step.value = 1
      await nextTick()
      expect(emailRequests).toHaveLength(2)
      const freshEmailCheck = captured.emailStep.value.email.emailCheck
      const freshRequest = emailRequests[1]
      expect(freshEmailCheck).not.toBe(firstEmailCheck)

      freshRequest.resolve(true)
      await flushPromises()
      expect(freshEmailCheck.$invalid).toBe(false)

      unmountWrapper(wrapper)
    })
  })
})
